import type { CoreEvent, RunFile } from '@purpleflow/core';
import { attentionIntent } from '@purpleflow/server-transport';

export type WebAttentionPermission = NotificationPermission | 'unavailable';
export interface WebAttentionState {
  sound: boolean;
  notify: boolean;
  permission: WebAttentionPermission;
}

export interface WebAttentionDeps {
  getRun(runId: string): Promise<RunFile | null>;
  localStorage: Storage;
  sessionStorage: Storage;
  Notification: typeof Notification;
  AudioContext: typeof AudioContext;
  window: Window;
  document: Document;
}

export interface WebAttention {
  publish(event: CoreEvent): void;
  getState(): WebAttentionState;
  onChange(fn: (state: WebAttentionState) => void): () => void;
  setSettings(patch: { sound?: boolean; notify?: boolean }, saveServer: () => Promise<void>): Promise<void>;
  refresh(): void;
  onChime(fn: (context?: AudioContext) => void): () => void;
  onGo(fn: (runId: string) => void): () => void;
  testNotification(): Promise<void>;
  dispose(): void;
}

type Candidate = {
  key: string;
  runId: string;
  title: string;
  text: string;
  finishedAt?: string;
};

type Preferences = { sound: boolean; notify: boolean };
type StoredPreferences = Preferences & { version: 1 };

const PREFS_KEY = 'purpleflow:web-attention:v1';
const HANDLED_KEY = 'purpleflow:web-attention-handled:v1';
const HANDLED_LIMIT = 100;
const DEFAULT_PREFS: Preferences = { sound: false, notify: false };
const TEST_TITLE = 'notify:test';
const TEST_BODY = 'notify:test';

function readPermission(api: typeof Notification | undefined): WebAttentionPermission {
  if (!api) return 'unavailable';
  try {
    return api.permission;
  } catch {
    return 'unavailable';
  }
}

function waitText(run: RunFile): string {
  if (run.next === 'gate0') return 'Нужно уточнить задачу';
  if (run.next === 'gate1') return 'Нужно утвердить план';
  if (run.next === 'gate2') return 'Нужно принять результат';
  return 'Нужно решить, как продолжить прогон';
}

function candidateKey(run: RunFile, finished: boolean): string | null {
  if (finished) return run.status === 'finished' && run.finishedAt ? `finished:${run.id}:${run.finishedAt}` : null;
  return attentionIntent(run)?.key ?? null;
}

export function createWebAttention(deps: Partial<WebAttentionDeps> & Pick<WebAttentionDeps, 'getRun'>): WebAttention {
  const host = deps.window ?? (typeof window === 'undefined' ? undefined : window);
  const doc = deps.document ?? (typeof document === 'undefined' ? undefined : document);
  const NotificationAPI = deps.Notification ?? (typeof Notification === 'undefined' ? undefined : Notification);
  const AudioContextAPI = deps.AudioContext ?? (typeof AudioContext === 'undefined' ? undefined : AudioContext);
  const localStorage = deps.localStorage ?? safeStorage('localStorage');
  const sessionStorage = deps.sessionStorage ?? safeStorage('sessionStorage');
  const runs = new Map<string, RunFile>();
  const pending = new Map<string, Promise<void>>();
  const changes = new Set<(state: WebAttentionState) => void>();
  const soundWaiters = new Set<() => void>();
  const chimers = new Set<(context?: AudioContext) => void>();
  const goes = new Set<(runId: string) => void>();
  const notifications = new Set<Notification>();
  const choiceVersions = { sound: 0, notify: 0 };
  let fallbackPrefs = DEFAULT_PREFS;
  let preferencesMemoryOnly = false;
  let fallbackHandled: string[] = [];
  const handled = new Set<string>(readHandled());
  let preferences = readPreferences();
  let permission = readPermission(NotificationAPI);
  let lastState = '';
  let active = true;
  let disposed = false;
  let listening = false;
  let audioContext: AudioContext | undefined;
  let audioActivation: Promise<boolean> | undefined;
  let permissionRequest = 0;

  function safeStorage(kind: 'localStorage' | 'sessionStorage'): Storage | undefined {
    try {
      return host?.[kind];
    } catch {
      return undefined;
    }
  }

  function readPreferences(): Preferences {
    if (preferencesMemoryOnly) return { ...fallbackPrefs };
    try {
      const raw = localStorage?.getItem(PREFS_KEY);
      if (raw) {
        const value = JSON.parse(raw) as Partial<StoredPreferences>;
        if (value.version === 1 && typeof value.sound === 'boolean' && typeof value.notify === 'boolean') {
          fallbackPrefs = { sound: value.sound, notify: value.notify };
        } else {
          fallbackPrefs = DEFAULT_PREFS;
        }
      } else {
        fallbackPrefs = DEFAULT_PREFS;
      }
    } catch {
      // Хранилище может быть запрещено настройками браузера.
    }
    return { ...fallbackPrefs };
  }

  function writePreferences(patch: Partial<Preferences>): void {
    const latest = readPreferences();
    const soundWasEnabled = preferences.sound;
    preferences = { ...latest, ...patch };
    fallbackPrefs = preferences;
    try {
      if (!localStorage) {
        preferencesMemoryOnly = true;
      } else {
        localStorage.setItem(PREFS_KEY, JSON.stringify({ version: 1, ...preferences } satisfies StoredPreferences));
        preferencesMemoryOnly = false;
      }
    } catch {
      preferencesMemoryOnly = true;
      // Значение остаётся в памяти этой вкладки.
    }
    if (soundWasEnabled && !preferences.sound) {
      for (const wake of soundWaiters) wake();
    }
    emitChange();
  }

  function readHandled(): string[] {
    try {
      const raw = sessionStorage?.getItem(HANDLED_KEY);
      if (!raw) return [];
      const value = JSON.parse(raw) as { version?: number; keys?: unknown };
      if (value.version === 1 && Array.isArray(value.keys)) {
        return value.keys.filter((key): key is string => typeof key === 'string').slice(-HANDLED_LIMIT);
      }
    } catch {
      return fallbackHandled;
    }
    return [];
  }

  function wasHandled(key: string): boolean {
    return handled.has(key);
  }

  function markHandled(key: string): void {
    handled.delete(key);
    handled.add(key);
    while (handled.size > HANDLED_LIMIT) handled.delete(handled.values().next().value!);
    const keys = [...handled];
    fallbackHandled = keys;
    try {
      sessionStorage?.setItem(HANDLED_KEY, JSON.stringify({ version: 1, keys }));
    } catch {
      // Журнал остаётся в памяти этой вкладки.
    }
  }

  function getState(): WebAttentionState {
    return {
      sound: preferences.sound,
      notify: preferences.notify && permission === 'granted',
      permission,
    };
  }

  function emitChange(): void {
    const state = getState();
    const serialized = JSON.stringify(state);
    if (serialized === lastState) return;
    lastState = serialized;
    for (const fn of changes) fn(state);
  }

  function updatePermission(next: WebAttentionPermission): void {
    permission = next;
    if (next !== 'granted' && preferences.notify) writePreferences({ notify: false });
    else emitChange();
  }

  function refresh(): void {
    if (disposed) return;
    const soundWasEnabled = preferences.sound;
    preferences = readPreferences();
    if (soundWasEnabled && !preferences.sound) {
      for (const wake of soundWaiters) wake();
    }
    updatePermission(readPermission(NotificationAPI));
    emitChange();
  }

  function requestPermission(): Promise<WebAttentionPermission> {
    const requestId = ++permissionRequest;
    if (!NotificationAPI) {
      updatePermission('unavailable');
      return Promise.resolve('unavailable');
    }
    let request: Promise<NotificationPermission>;
    try {
      request = NotificationAPI.requestPermission();
    } catch {
      updatePermission('unavailable');
      return Promise.resolve('unavailable');
    }
    return Promise.resolve(request).then(
      (result) => {
        if (!disposed && requestId === permissionRequest) updatePermission(result);
        return result;
      },
      () => {
        if (!disposed && requestId === permissionRequest) updatePermission('unavailable');
        return 'unavailable' as const;
      },
    );
  }

  async function activateAudio(selected = preferences.sound): Promise<boolean> {
    if (!active || disposed || !selected || !AudioContextAPI) return false;
    if (audioActivation) return audioActivation;
    const activation = (async () => {
      try {
        if (!audioContext || audioContext.state === 'closed') audioContext = new AudioContextAPI();
        if (audioContext.state === 'suspended') await audioContext.resume();
        return active && !disposed && audioContext.state === 'running';
      } catch {
        return false;
      }
    })();
    const tracked = activation.finally(() => {
      if (audioActivation === tracked) audioActivation = undefined;
    });
    audioActivation = tracked;
    return tracked;
  }

  async function waitForAudioActivation(): Promise<void> {
    while (preferences.sound && audioActivation) {
      const activation = audioActivation;
      let wake!: () => void;
      const soundDisabled = new Promise<void>((resolve) => {
        wake = resolve;
        soundWaiters.add(wake);
      });
      await Promise.race([activation, soundDisabled]);
      soundWaiters.delete(wake);
    }
  }

  function chime(): void {
    if (!active || disposed || !preferences.sound || !audioContext || audioContext.state !== 'running') return;
    for (const fn of chimers) fn(audioContext);
  }

  function showNotification(candidate: Candidate, force: boolean): void {
    if (!active || disposed || !preferences.notify || !NotificationAPI) return;
    updatePermission(readPermission(NotificationAPI));
    if (!getState().notify) return;
    if (!force && !doc?.hidden && doc?.hasFocus()) return;
    try {
      const notification = new NotificationAPI(candidate.title, {
        body: candidate.text,
        silent: true,
      });
      notifications.add(notification);
      notification.onclose = () => notifications.delete(notification);
      notification.onclick = () => {
        if (disposed) return;
        try {
          host?.focus();
        } catch {
          // Переход к прогону работает и без программного фокуса окна.
        }
        notification.close();
        notifications.delete(notification);
        if (candidate.runId) for (const fn of goes) fn(candidate.runId);
      };
    } catch {
      updatePermission('unavailable');
      writePreferences({ notify: false });
    }
  }

  function currentKey(runId: string, finished: boolean): string | null {
    const run = runs.get(runId);
    return run ? candidateKey(run, finished) : null;
  }

  async function deliver(candidate: Candidate): Promise<void> {
    try {
      const finished = candidate.finishedAt !== undefined;
      if (wasHandled(candidate.key) || currentKey(candidate.runId, finished) !== candidate.key) return;
      const fresh = await deps.getRun(candidate.runId);
      if (!fresh || disposed || !active || wasHandled(candidate.key)) return;
      if (candidateKey(fresh, finished) !== candidate.key || currentKey(candidate.runId, finished) !== candidate.key) return;
      const state = getState();
      if (!state.sound && !state.notify) return;
      markHandled(candidate.key);
      if (state.sound && audioActivation) await waitForAudioActivation();
      if (!active || disposed || currentKey(candidate.runId, finished) !== candidate.key) return;
      chime();
      showNotification(candidate, false);
    } catch {
      // Событие можно проверить повторно при следующей доставке.
    } finally {
      pending.delete(candidate.key);
    }
  }

  function schedule(candidate: Candidate): void {
    if (!active || disposed || wasHandled(candidate.key) || pending.has(candidate.key)) return;
    if (!preferences.sound && !getState().notify) return;
    const task = Promise.resolve().then(() => deliver(candidate));
    pending.set(candidate.key, task);
    void task;
  }

  function publish(event: CoreEvent): void {
    if (!active || disposed) return;
    if (event.type === 'run.deleted') {
      runs.delete(event.runId);
      return;
    }
    if (event.type === 'run.updated') {
      runs.set(event.run.id, event.run);
      const intent = attentionIntent(event.run);
      if (intent) {
        schedule({
          key: intent.key,
          runId: event.run.id,
          title: event.run.title,
          text: intent.kind === 'wait' ? waitText(event.run) : event.run.message || 'Прогон остановился с ошибкой',
        });
      }
      return;
    }
    if (event.type !== 'run.finished' || event.status !== 'finished' || event.reason !== 'done') return;
    const run = runs.get(event.runId);
    if (!run || run.status !== 'finished' || !run.finishedAt) return;
    schedule({
      key: `finished:${run.id}:${run.finishedAt}`,
      runId: run.id,
      title: run.title,
      text: 'Прогон готов',
      finishedAt: run.finishedAt,
    });
  }

  async function setSettings(patch: { sound?: boolean; notify?: boolean }, saveServer: () => Promise<void>): Promise<void> {
    const versions = { ...choiceVersions };
    if (patch.sound !== undefined) {
      versions.sound = ++choiceVersions.sound;
      if (patch.sound) void activateAudio(true);
    }
    if (patch.notify !== undefined) versions.notify = ++choiceVersions.notify;
    const requested = patch.notify === true ? requestPermission() : undefined;
    if (patch.sound === true || (patch.sound === undefined && preferences.sound)) void activateAudio(true);
    const allowed = await requested;
    await saveServer();
    if (disposed) return;
    const next: Partial<Preferences> = {};
    if (patch.sound !== undefined && versions.sound === choiceVersions.sound) next.sound = patch.sound;
    if (patch.notify !== undefined && versions.notify === choiceVersions.notify) {
      next.notify = patch.notify && allowed === 'granted';
    }
    if (Object.keys(next).length > 0) writePreferences(next);
    if (next.sound) void activateAudio(true);
  }

  async function testNotification(): Promise<void> {
    const activation = preferences.sound ? activateAudio() : undefined;
    if (getState().notify) {
      showNotification({ key: 'test', runId: '', title: TEST_TITLE, text: TEST_BODY }, true);
    }
    if (activation) {
      await activation;
      chime();
    }
  }

  const onGesture = () => {
    if (active && preferences.sound) void activateAudio();
  };
  const onFocus = () => refresh();
  const onStorage = (event: Event) => {
    const key = (event as StorageEvent).key;
    if (key === null || key === PREFS_KEY) preferencesMemoryOnly = false;
    if (key === null || key === PREFS_KEY || key === undefined) refresh();
  };
  const onPageHide = (event: Event) => {
    active = false;
    audioActivation = undefined;
    const context = audioContext;
    audioContext = undefined;
    if (context) void context.close().catch(() => {});
    for (const notification of notifications) notification.close();
    notifications.clear();
    if (!(event as PageTransitionEvent).persisted) dispose();
  };
  const onPageShow = (event: Event) => {
    if (!(event as PageTransitionEvent).persisted || disposed) return;
    active = true;
    attach();
    refresh();
  };

  function attach(): void {
    if (listening || !host) return;
    listening = true;
    host.addEventListener('pointerdown', onGesture);
    host.addEventListener('keydown', onGesture);
    host.addEventListener('focus', onFocus);
    host.addEventListener('storage', onStorage);
    host.addEventListener('pagehide', onPageHide);
    host.addEventListener('pageshow', onPageShow);
    doc?.addEventListener('visibilitychange', onFocus);
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    active = false;
    permissionRequest++;
    if (host && listening) {
      host.removeEventListener('pointerdown', onGesture);
      host.removeEventListener('keydown', onGesture);
      host.removeEventListener('focus', onFocus);
      host.removeEventListener('storage', onStorage);
      host.removeEventListener('pagehide', onPageHide);
      host.removeEventListener('pageshow', onPageShow);
      doc?.removeEventListener('visibilitychange', onFocus);
    }
    listening = false;
    for (const notification of notifications) notification.close();
    notifications.clear();
    const context = audioContext;
    audioContext = undefined;
    if (context) void context.close().catch(() => {});
    changes.clear();
    chimers.clear();
    goes.clear();
    runs.clear();
    pending.clear();
  }

  if (preferences.notify && permission !== 'granted') writePreferences({ notify: false });
  attach();

  return {
    publish,
    getState,
    onChange(fn) {
      changes.add(fn);
      return () => changes.delete(fn);
    },
    setSettings,
    refresh,
    onChime(fn) {
      chimers.add(fn);
      return () => chimers.delete(fn);
    },
    onGo(fn) {
      goes.add(fn);
      return () => goes.delete(fn);
    },
    testNotification,
    dispose,
  };
}
