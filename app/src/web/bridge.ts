import type { CoreApi, CoreCommand, CoreEvent } from '@purpleflow/core';
import { COMMAND_KINDS, CORE_CALLS, TRANSPORT_CALLS, type CallKind, type HostCall } from '@purpleflow/server-transport';
import { parse, stringify } from 'devalue';
import { coreMethodNames, type AccountResult, type PublicSettings, type PurpleFlowBridge } from '../shared/ipc';
import { createWebAttention, type WebAttentionDeps } from './attention';

interface WebLocation {
  pathname: string;
  search: string;
  reload(): void;
  assign(url: string): void;
}

export interface WebBridgeLifecycle {
  isOnline(): boolean;
  onOnline(fn: () => void): () => void;
  onPageHide(fn: () => void): () => void;
}

export interface WebBridgeDeps {
  fetch: typeof fetch;
  EventSource: typeof EventSource;
  location: WebLocation;
  setTimeout: typeof window.setTimeout;
  lifecycle?: WebBridgeLifecycle;
  attention?: Partial<WebAttentionDeps>;
}

type CoreReply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

type ServerSettings = Pick<
  PublicSettings,
  | 'toolPaths'
  | 'models'
  | 'efforts'
  | 'agents'
  | 'enabledAgents'
  | 'agentTimeoutMin'
  | 'testTimeoutMin'
  | 'maxParallel'
  | 'claudeAuth'
  | 'userConfig'
> & {
  proxy: { baseUrl: string; codexBaseUrl?: string; hasKey: boolean; enabled?: boolean };
};

function publicSettings(settings: ServerSettings, local: { sound: boolean; notify: boolean }): PublicSettings {
  return {
    ...settings,
    proxy: {
      baseUrl: settings.proxy.baseUrl,
      codexBaseUrl: settings.proxy.codexBaseUrl ?? '',
      hasKey: settings.proxy.hasKey,
      enabled: settings.proxy.enabled ?? settings.proxy.hasKey,
    },
    onboarded: true,
    authPrompted: true,
    accountEnabled: false,
    diagnostics: false,
    windowGlass: false,
    notify: local.notify,
    sound: local.sound,
    unreadable: false,
    account: null,
  };
}

const coreEventNames: Record<CoreEvent['type'], true> = {
  'stage.started': true,
  'agent.output': true,
  'tests.result': true,
  'review.result': true,
  'gate.waiting': true,
  'stage.failed': true,
  'run.finished': true,
  'visual.frame': true,
  'preview.state': true,
  'run.updated': true,
  'manager.updated': true,
  'run.deleted': true,
  'chat.updated': true,
  'chat.deleted': true,
};

class ServiceError extends Error {
  constructor(readonly status: number) {
    super(`Служба ответила ${status}`);
  }
}

export function createWebBridge(deps: Partial<WebBridgeDeps> = {}): PurpleFlowBridge {
  const webFetch = deps.fetch ?? window.fetch.bind(window);
  const EventSourceConstructor = deps.EventSource ?? window.EventSource;
  const location = deps.location ?? window.location;
  const schedule = deps.setTimeout ?? window.setTimeout.bind(window);
  const lifecycle = deps.lifecycle ?? {
    isOnline: () => navigator.onLine,
    onOnline(fn: () => void) {
      window.addEventListener('online', fn);
      return () => window.removeEventListener('online', fn);
    },
    onPageHide(fn: () => void) {
      window.addEventListener('pagehide', fn);
      return () => window.removeEventListener('pagehide', fn);
    },
  };
  let reloading = false;
  let reloadPending = false;
  let checkingSession = false;
  let activeWrites = 0;
  let source: EventSource | undefined;
  const subscribers = new Set<(event: CoreEvent) => void>();
  const writeControllers = new Set<AbortController>();

  const login = () => `/login?returnTo=${encodeURIComponent(location.pathname + location.search)}`;

  async function request(url: string, init: RequestInit = {}): Promise<Response> {
    const response = await webFetch(url, { ...init, credentials: 'same-origin' });
    if (response.status === 401) {
      reloadPending = false;
      for (const controller of writeControllers) {
        if (controller.signal !== init.signal) controller.abort();
      }
      location.assign(login());
      throw new ServiceError(401);
    }
    return response;
  }

  function reload(): void {
    if (reloading) return;
    if (activeWrites > 0) {
      reloadPending = true;
      return;
    }
    reloadPending = false;
    reloading = true;
    location.reload();
  }

  async function checkSession(): Promise<void> {
    try {
      const response = await request('/api/settings', { method: 'GET' });
      if (response.status === 200) {
        checkingSession = false;
        reload();
      } else if (response.status >= 500 && response.status <= 599) {
        schedule(() => void checkSession(), 2000);
      } else {
        checkingSession = false;
      }
    } catch (error) {
      if (error instanceof ServiceError && error.status === 401) {
        checkingSession = false;
        return;
      }
      schedule(() => void checkSession(), 2000);
    }
  }

  function eventSource(): EventSource {
    if (source) return source;
    source = new EventSourceConstructor('/api/events');
    const publish = (event: CoreEvent) => {
      attention.publish(event);
      for (const subscriber of subscribers) subscriber(event);
    };
    source.addEventListener('message', (event) => {
      publish(parse((event as MessageEvent).data) as CoreEvent);
    });
    for (const type of Object.keys(coreEventNames) as CoreEvent['type'][]) {
      source.addEventListener(type, (event) => {
        publish(JSON.parse((event as MessageEvent).data) as CoreEvent);
      });
    }
    source.addEventListener('reset', reload);
    source.addEventListener('error', () => {
      if (source?.readyState !== 2 || checkingSession || reloading || reloadPending) return;
      checkingSession = true;
      void checkSession();
    });
    return source;
  }

  function callKind(method: HostCall | 'runSnapshot', args: unknown[]): CallKind {
    if (method === 'dispatch') {
      const type = (args[0] as CoreCommand | undefined)?.type;
      return type && Object.hasOwn(COMMAND_KINDS, type) ? COMMAND_KINDS[type] : 'write';
    }
    if (Object.hasOwn(TRANSPORT_CALLS, method)) return TRANSPORT_CALLS[method as keyof typeof TRANSPORT_CALLS].kind;
    return CORE_CALLS[method as keyof CoreApi].kind;
  }

  function isAbortError(error: unknown): boolean {
    return (error as { name?: unknown } | null)?.name === 'AbortError';
  }

  async function waitForOnline(controller: AbortController): Promise<void> {
    if (lifecycle.isOnline()) return;
    await new Promise<void>((resolve, reject) => {
      let offOnline = () => {};
      const onAbort = () => {
        offOnline();
        reject(controller.signal.reason);
      };
      offOnline = lifecycle.onOnline(() => {
        controller.signal.removeEventListener('abort', onAbort);
        offOnline();
        resolve();
      });
      controller.signal.addEventListener('abort', onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
      else if (lifecycle.isOnline()) {
        controller.signal.removeEventListener('abort', onAbort);
        offOnline();
        resolve();
      }
    });
  }

  async function callCore<T>(method: HostCall | 'runSnapshot', args: unknown[], expectedWaitId?: string): Promise<T> {
    const kind = callKind(method, args);
    const body = stringify({
      args,
      ...(expectedWaitId === undefined ? {} : { expectedWaitId }),
      ...(kind === 'write' ? { requestId: crypto.randomUUID() } : {}),
    });
    const url = `/api/core/${method}`;
    const controller = kind === 'write' ? new AbortController() : undefined;
    let offPageHide: (() => void) | undefined;
    if (controller) {
      activeWrites++;
      writeControllers.add(controller);
      offPageHide = lifecycle.onPageHide(() => controller.abort());
    }
    try {
      for (let attempt = 1; ; attempt++) {
        let response: Response;
        try {
          response = await request(url, {
            method: 'POST',
            body,
            ...(controller ? { signal: controller.signal } : {}),
          });
        } catch (error) {
          if (controller?.signal.aborted) throw controller.signal.reason;
          if (!controller || attempt === 2 || error instanceof ServiceError || isAbortError(error)) throw error;
          await waitForOnline(controller);
          continue;
        }

        let text: string;
        try {
          text = await response.text();
        } catch (error) {
          if (controller?.signal.aborted) throw controller.signal.reason;
          if (!response.ok) throw new ServiceError(response.status);
          if (isAbortError(error)) throw error;
          if (controller && response.ok) {
            if (attempt === 2) throw error;
            await waitForOnline(controller);
            continue;
          }
          throw new ServiceError(response.status);
        }

        let reply: CoreReply;
        try {
          reply = parse(text) as CoreReply;
        } catch {
          throw new ServiceError(response.status);
        }
        if (reply?.ok === true && 'result' in reply) return reply.result as T;
        if (reply?.ok === false && typeof reply.error?.message === 'string') {
          const error = new Error(reply.error.message) as Error & { code?: string };
          error.code = reply.error.code;
          throw error;
        }
        throw new ServiceError(response.status);
      }
    } finally {
      if (controller) {
        offPageHide?.();
        writeControllers.delete(controller);
        activeWrites--;
        if (activeWrites === 0 && reloadPending) reload();
      }
    }
  }

  const core = Object.fromEntries(
    coreMethodNames.map((method) => [method, async (...args: unknown[]) => callCore(method, args)]),
  ) as unknown as CoreApi;
  const attention = createWebAttention({ ...deps.attention, getRun: (runId) => core.getRun(runId) });
  let settingsSnapshot: ServerSettings | undefined;

  async function readSettings(): Promise<PublicSettings> {
    const response = await request('/api/settings', { method: 'GET' });
    let settings: ServerSettings;
    try {
      settings = JSON.parse(await response.text()) as ServerSettings;
    } catch {
      throw new ServiceError(response.status);
    }
    if (!settings || typeof settings !== 'object' || !settings.proxy || typeof settings.proxy !== 'object') {
      throw new ServiceError(response.status);
    }
    settingsSnapshot = settings;
    attention.refresh();
    return publicSettings(settings, attention.getState());
  }

  function currentSettings(): PublicSettings {
    if (!settingsSnapshot) throw new Error('Настройки службы ещё не загружены');
    return publicSettings(settingsSnapshot, attention.getState());
  }

  const unavailable = (phase: number) => async (): Promise<never> => {
    throw new Error(`Недоступно в браузере до Ф${phase}`);
  };
  const unavailableAccount = (phase: number) => async (): Promise<AccountResult<never>> => ({
    ok: false,
    error: `Недоступно в браузере до Ф${phase}`,
  });
  const unavailableSubscription = () => () => {};

  return {
    web: true,
    reportsErrors: false,
    core,
    webRun: {
      async readSnapshot(runId) {
        for (let attempt = 1; ; attempt++) {
          try {
            return await callCore('runSnapshot', [runId]);
          } catch (error) {
            if (attempt === 3 || (error as Error & { code?: string }).code !== 'snapshot-changed') throw error;
          }
        }
      },
      decide(command, { expectedWaitId }) {
        return callCore('dispatch', [command], expectedWaitId);
      },
    },
    onEvent(fn) {
      eventSource();
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    account: {
      login: unavailableAccount(11),
      register: unavailableAccount(11),
      restore: unavailableAccount(11),
      logout: unavailable(11),
      profile: unavailableAccount(11),
      keys: unavailableAccount(11),
      createKey: unavailableAccount(11),
      useKey: unavailableAccount(11),
      autoKey: unavailableAccount(11),
      overview: unavailableAccount(11),
      usage: unavailableAccount(11),
      initialBalance: unavailableAccount(11),
      requestEmailCode: unavailableAccount(11),
      confirmEmailCode: unavailableAccount(11),
      claimInitialBalance: unavailableAccount(11),
      trialModels: unavailableAccount(11),
    },
    settings: {
      get: readSettings,
      async set(patch) {
        const { sound, notify, ...serverPatch } = patch;
        await attention.setSettings(
          {
            ...(sound === undefined ? {} : { sound }),
            ...(notify === undefined ? {} : { notify }),
          },
          async () => {
            if (Object.keys(serverPatch).length > 0) {
              settingsSnapshot = await callCore<ServerSettings>('settingsSet', [serverPatch]);
            } else if (!settingsSnapshot) {
              await readSettings();
            }
          },
        );
        return currentSettings();
      },
      encryptionAvailable: () => callCore<boolean>('settingsEncryptionAvailable', []),
      onRecovered: unavailableSubscription,
    },
    proxyModels: async () => null,
    pickFolder: unavailable(9),
    pickFile: unavailable(9),
    openPath: unavailable(9),
    pathForFile: () => '',
    dictation: {
      status: async () => ({ engine: false, models: [] }),
      download: unavailable(11),
      cancel: unavailable(11),
      remove: unavailable(11),
      mic: unavailable(11),
      transcribe: unavailable(11),
      onProgress: unavailableSubscription,
    },
    previewEmulate: unavailable(12),
    appCache: { size: unavailable(11), clear: unavailable(11) },
    webAttention: {
      getState: attention.getState,
      onChange: attention.onChange,
    },
    onChime: attention.onChime,
    onGo: attention.onGo,
    testNotification: attention.testNotification,
    setupStep: () => {},
    update: {
      state: async () => ({ kind: 'idle' }),
      onState: unavailableSubscription,
      onReveal: unavailableSubscription,
      check: unavailable(10),
      download: unavailable(10),
      install: unavailable(10),
    },
    reportBug: unavailable(11),
    whatsNew: {
      releases: async () => ({ releases: [] }),
      versions: async () => ({ current: '', seen: '' }),
      seen: async () => {},
    },
    platform: 'web',
    material: 'none',
    onMaterial: unavailableSubscription,
  } satisfies PurpleFlowBridge;
}
