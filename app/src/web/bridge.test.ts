import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { parse, stringify } from 'devalue';
import type { CoreEvent, RunFile } from '@purpleflow/core';
import type { WebAttentionDeps } from './attention';
import { createWebBridge, type WebBridgeDeps } from './bridge';
import { WEB_BRIDGE_PLAN } from './plan';

type FetchHandler = (url: string, init?: RequestInit) => Promise<Response>;
type Listener = (event: MessageEvent) => void;

class FakeEventSource {
  static instances: FakeEventSource[] = [];

  readonly url: string;
  readyState = 0;
  private listeners = new Map<string, Set<Listener>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  emit(type: string, data = ''): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data } as MessageEvent);
  }
}

beforeEach(() => {
  FakeEventSource.instances = [];
});

function devalueResponse(value: unknown, status = 200): Response {
  return new Response(stringify(value), { status });
}

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status });
}

function fixture(handler: FetchHandler = async () => devalueResponse({ ok: true, result: null }), attention?: Partial<WebAttentionDeps>) {
  const requests: { url: string; init?: RequestInit }[] = [];
  const assigned: string[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const onlineListeners = new Set<() => void>();
  const pageHideListeners = new Set<() => void>();
  let online = true;
  let onlineDuringSubscription = false;
  let reloads = 0;
  const deps: WebBridgeDeps = {
    fetch: async (input, init) => {
      const url = String(input);
      requests.push({ url, init });
      return handler(url, init);
    },
    EventSource: FakeEventSource as unknown as WebBridgeDeps['EventSource'],
    location: {
      pathname: '/runs/r1',
      search: '?tab=code',
      reload: () => {
        reloads++;
      },
      assign: (url) => assigned.push(url),
    },
    setTimeout: ((fn: () => void, ms: number) => {
      timers.push({ fn, ms });
      return timers.length;
    }) as WebBridgeDeps['setTimeout'],
    lifecycle: {
      isOnline: () => online,
      onOnline(fn) {
        onlineListeners.add(fn);
        if (onlineDuringSubscription) {
          online = true;
          onlineDuringSubscription = false;
        }
        return () => onlineListeners.delete(fn);
      },
      onPageHide(fn) {
        pageHideListeners.add(fn);
        return () => pageHideListeners.delete(fn);
      },
    },
  };
  return {
    bridge: createWebBridge({ ...deps, ...(attention ? { attention } : {}) }),
    requests,
    assigned,
    timers,
    setOnline(value: boolean) {
      online = value;
      if (value) for (const listener of [...onlineListeners]) listener();
    },
    transitionOnlineDuringSubscription() {
      onlineDuringSubscription = true;
    },
    pageHide() {
      for (const listener of [...pageHideListeners]) listener();
    },
    get lifecycleListeners() {
      return { online: onlineListeners.size, pageHide: pageHideListeners.size };
    },
    get reloads() {
      return reloads;
    },
  };
}

function memberPaths(value: unknown, prefix = ''): string[] {
  if (!value || typeof value !== 'object') return prefix ? [prefix] : [];
  const paths: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (path === 'core') continue;
    if (child && typeof child === 'object') paths.push(...memberPaths(child, path));
    else paths.push(path);
  }
  return paths.sort();
}

async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

test('веб-мост и WEB_BRIDGE_PLAN содержат одинаковые полные пути без масок', () => {
  const { bridge } = fixture();
  assert.deepEqual(memberPaths(bridge), Object.keys(WEB_BRIDGE_PLAN).sort());
  assert.equal(
    Object.keys(WEB_BRIDGE_PLAN).some((path) => path.includes('*')),
    false,
  );
});

test('webRun.readSnapshot повторяет изменившийся снимок и сдаётся после трёх попыток', async () => {
  const conflict = () => devalueResponse({ ok: false, error: { code: 'snapshot-changed', message: 'Снимок изменился' } }, 409);
  const snapshot = { run: { id: 'r1', waitId: 'w1' }, docs: null, diff: null };
  const recovered = fixture(async () => conflict());
  const responses = [conflict(), conflict(), devalueResponse({ ok: true, result: snapshot })];
  const eventual = fixture(async () => responses.shift()!);

  await assert.rejects(recovered.bridge.webRun!.readSnapshot('r1'), (error: unknown) => {
    assert.equal((error as Error & { code?: string }).code, 'snapshot-changed');
    return true;
  });
  assert.equal(recovered.requests.length, 3);
  assert.deepEqual(await eventual.bridge.webRun!.readSnapshot('r1'), snapshot);
  assert.equal(eventual.requests.length, 3);
  assert.equal(eventual.requests[0].url, '/api/core/runSnapshot');
  assert.equal(eventual.requests[0].init?.body, stringify({ args: ['r1'] }));
});

test('webRun.decide отправляет ожидаемую версию и идентификатор, оба пути отмечены серверными', async () => {
  const { bridge, requests } = fixture(async () => devalueResponse({ ok: true, result: { runId: 'r1' } }));
  const command = { type: 'gate.approve', runId: 'r1' } as const;
  assert.deepEqual(await bridge.webRun!.decide(command, { expectedWaitId: 'w1' }), { runId: 'r1' });
  assert.equal(requests[0].url, '/api/core/dispatch');
  const body = parse(String(requests[0].init?.body)) as { args: unknown[]; expectedWaitId: string; requestId: string };
  assert.deepEqual(body.args, [command]);
  assert.equal(body.expectedWaitId, 'w1');
  assert.match(body.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(WEB_BRIDGE_PLAN['webRun.readSnapshot'].kind, 'server');
  assert.equal(WEB_BRIDGE_PLAN['webRun.decide'].kind, 'server');
});

test('core.getRun отправляет devalue-конверт без requestId и возвращает результат службы', async () => {
  const { bridge, requests } = fixture(async () => devalueResponse({ ok: true, result: { id: 'r1' } }));
  assert.deepEqual(await bridge.core.getRun('r1'), { id: 'r1' });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/core/getRun');
  assert.equal(requests[0].init?.method, 'POST');
  assert.equal(requests[0].init?.credentials, 'same-origin');
  assert.equal(requests[0].init?.body, stringify({ args: ['r1'] }));
});

test('ошибка службы сохраняет сообщение и code, ответ без devalue сообщает статус', async () => {
  const responses = [
    devalueResponse({ ok: false, error: { message: 'Нет доступа', code: 'forbidden' } }),
    new Response('Не найдено', { status: 404 }),
  ];
  const { bridge } = fixture(async () => responses.shift()!);
  await assert.rejects(bridge.core.getRun('r1'), (error: unknown) => {
    assert.equal(error instanceof Error && error.message, 'Нет доступа');
    assert.equal((error as Error & { code?: string }).code, 'forbidden');
    return true;
  });
  await assert.rejects(bridge.core.getRun('r1'), /Служба ответила 404/);
});

test('ответ 401 ведёт на вход с возвратом на текущий адрес', async () => {
  const { bridge, assigned } = fixture(async () => new Response('Войдите', { status: 401 }));
  await assert.rejects(bridge.core.getRun('r1'), /Служба ответила 401/);
  assert.deepEqual(assigned, [`/login?returnTo=${encodeURIComponent('/runs/r1?tab=code')}`]);
});

test('core.sendChat сохраняет байты вложений и создаёт requestId на каждое обращение', async () => {
  const { bridge, requests } = fixture(async () => devalueResponse({ ok: true, result: undefined }));
  const files = [{ name: 'a.png', data: new Uint8Array([1, 2]) }];
  await bridge.core.sendChat('c1', 't', files);
  await bridge.core.sendChat('c1', 't', files);
  const bodies = requests.map(
    ({ init }) => parse(String(init?.body)) as { args: Parameters<typeof bridge.core.sendChat>; requestId: string },
  );
  assert.deepEqual(bodies[0].args, ['c1', 't', files]);
  assert.deepEqual(bodies[0].args[2]?.[0].data, new Uint8Array([1, 2]));
  assert.match(bodies[0].requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(bodies[1].requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(bodies[0].requestId, bodies[1].requestId);
});

test('webRun.decide повторяет прежние URL, конверт и expectedWaitId после смены показанной версии', async () => {
  let attempt = 0;
  let shownWaitId = 'w1';
  const stand = fixture(async () => {
    attempt++;
    if (attempt === 1) throw new TypeError('Сеть недоступна');
    return devalueResponse({ ok: true, result: { runId: 'r1' } });
  });
  const command = { type: 'gate.approve', runId: 'r1' } as const;
  const pending = stand.bridge.webRun!.decide(command, { expectedWaitId: shownWaitId });
  shownWaitId = 'w2';

  assert.deepEqual(await pending, { runId: 'r1' });
  assert.equal(shownWaitId, 'w2');
  assert.equal(stand.requests.length, 2);
  assert.equal(stand.requests[0].url, '/api/core/dispatch');
  assert.equal(stand.requests[1].url, stand.requests[0].url);
  assert.equal(stand.requests[1].init?.body, stand.requests[0].init?.body);
  const body = parse(String(stand.requests[1].init?.body)) as { expectedWaitId: string; requestId: string };
  assert.equal(body.expectedWaitId, 'w1');
  assert.match(body.requestId, /^[0-9a-f-]{36}$/);
});

test('параллельные изменения сохраняют независимые вложения, undefined, UUID и бюджеты', async () => {
  const attempts = new Map<string, number>();
  const stand = fixture(async (_url, init) => {
    const body = parse(String(init?.body)) as { requestId: string };
    const attempt = (attempts.get(body.requestId) ?? 0) + 1;
    attempts.set(body.requestId, attempt);
    if (attempt === 1) throw new TypeError('Сеть недоступна');
    return devalueResponse({ ok: true, result: undefined });
  });
  const files = [{ name: 'a.png', data: new Uint8Array([1, 2]) }];

  await Promise.all([stand.bridge.core.sendChat('c1', 'первый', files), stand.bridge.core.sendChat('c2', 'второй', undefined)]);

  assert.equal(stand.requests.length, 4);
  const bodies = stand.requests.map(({ init }) => String(init?.body));
  assert.equal(bodies[0], bodies[2]);
  assert.equal(bodies[1], bodies[3]);
  const first = parse(bodies[0]) as { args: Parameters<typeof stand.bridge.core.sendChat>; requestId: string };
  const second = parse(bodies[1]) as { args: Parameters<typeof stand.bridge.core.sendChat>; requestId: string };
  assert.deepEqual(first.args[2]?.[0].data, new Uint8Array([1, 2]));
  assert.deepEqual(second.args, ['c2', 'второй', undefined]);
  assert.notEqual(first.requestId, second.requestId);
  assert.deepEqual([...attempts.values()], [2, 2]);
  assert.deepEqual(stand.lifecycleListeners, { online: 0, pageHide: 0 });
});

test('офлайн ждёт первый online, повторные сигналы не создают третью отправку', async () => {
  let attempt = 0;
  const stand = fixture(async () => {
    attempt++;
    if (attempt === 1) {
      stand.setOnline(false);
      throw new TypeError('Сеть недоступна');
    }
    return devalueResponse({ ok: true, result: undefined });
  });
  const pending = stand.bridge.core.sendChat('c1', 't');
  await settle();
  assert.equal(stand.requests.length, 1);
  assert.deepEqual(stand.lifecycleListeners, { online: 1, pageHide: 1 });

  stand.setOnline(true);
  stand.setOnline(true);
  await pending;
  assert.equal(stand.requests.length, 2);
  assert.deepEqual(stand.lifecycleListeners, { online: 0, pageHide: 0 });
});

test('переход в online между проверкой и подпиской сразу будит повтор', async () => {
  let attempt = 0;
  const stand = fixture(async () => {
    attempt++;
    if (attempt === 1) throw new TypeError('Сеть недоступна');
    return devalueResponse({ ok: true, result: undefined });
  });
  stand.setOnline(false);
  stand.transitionOnlineDuringSubscription();

  await stand.bridge.core.sendChat('c1', 't');
  assert.equal(stand.requests.length, 2);
});

test('pagehide отменяет ожидание online и не отправляет повтор', async () => {
  const stand = fixture(async () => {
    stand.setOnline(false);
    throw new TypeError('Сеть недоступна');
  });
  const pending = stand.bridge.core.sendChat('c1', 't');
  await settle();
  const rejection = assert.rejects(pending, (error: unknown) => (error as Error).name === 'AbortError');

  stand.pageHide();
  await rejection;
  stand.setOnline(true);
  await settle();
  assert.equal(stand.requests.length, 1);
  assert.deepEqual(stand.lifecycleListeners, { online: 0, pageHide: 0 });
});

test('pagehide отменяет активный fetch через AbortSignal', async () => {
  const stand = fixture(
    async (_url, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      }),
  );
  const pending = stand.bridge.core.sendChat('c1', 't');
  const rejection = assert.rejects(pending, (error: unknown) => (error as Error).name === 'AbortError');
  const signal = stand.requests[0].init?.signal;
  assert.equal(signal?.aborted, false);

  stand.pageHide();
  await rejection;
  assert.equal(signal?.aborted, true);
  assert.equal(stand.requests.length, 1);
  assert.deepEqual(stand.lifecycleListeners, { online: 0, pageHide: 0 });
});

test('второй сетевой отказ и AbortError завершают вызов без лишних отправок', async () => {
  const failed = fixture(async () => {
    throw new TypeError('Сеть недоступна');
  });
  await assert.rejects(failed.bridge.core.sendChat('c1', 't'), /Сеть недоступна/);
  assert.equal(failed.requests.length, 2);

  const aborted = fixture(async () => {
    throw new DOMException('Отменено', 'AbortError');
  });
  await assert.rejects(aborted.bridge.core.sendChat('c1', 't'), (error: unknown) => (error as Error).name === 'AbortError');
  assert.equal(aborted.requests.length, 1);
});

function brokenBodyResponse(status: number, error: unknown = new TypeError('Обрыв тела')): Response {
  const response = new Response(null, { status });
  response.text = async () => {
    throw error;
  };
  return response;
}

test('обрыв тела 200 повторяется, а обрыв тела HTTP-отказа сохраняет статус', async () => {
  const responses = [brokenBodyResponse(200), devalueResponse({ ok: true, result: undefined })];
  const recovered = fixture(async () => responses.shift()!);
  await recovered.bridge.core.sendChat('c1', 't');
  assert.equal(recovered.requests.length, 2);

  const failed = fixture(async () => brokenBodyResponse(503));
  await assert.rejects(failed.bridge.core.sendChat('c1', 't'), /Служба ответила 503/);
  assert.equal(failed.requests.length, 1);

  const aborted = fixture(async () => brokenBodyResponse(503, new DOMException('Отменено', 'AbortError')));
  await assert.rejects(aborted.bridge.core.sendChat('c1', 't'), /Служба ответила 503/);
  assert.equal(aborted.requests.length, 1);
});

test('полностью прочитанный повреждённый ответ и сетевой отказ чтения не повторяются', async () => {
  const malformed = fixture(async () => new Response('{повреждено'));
  await assert.rejects(malformed.bridge.core.sendChat('c1', 't'), /Служба ответила 200/);
  assert.equal(malformed.requests.length, 1);

  const read = fixture(async () => {
    throw new TypeError('Сеть недоступна');
  });
  await assert.rejects(read.bridge.core.getRun('r1'), /Сеть недоступна/);
  assert.equal(read.requests.length, 1);
});

test('типизированные 409 после повтора сохраняют code и сообщение', async () => {
  for (const code of ['outcome-unknown', 'request-conflict', 'wait-conflict']) {
    let attempt = 0;
    const stand = fixture(async () => {
      attempt++;
      if (attempt === 1) throw new TypeError('Сеть недоступна');
      return devalueResponse({ ok: false, error: { code, message: `Отказ ${code}` } }, 409);
    });
    const command = { type: 'gate.approve', runId: 'r1' } as const;
    await assert.rejects(stand.bridge.webRun!.decide(command, { expectedWaitId: 'w1' }), (error: unknown) => {
      assert.equal((error as Error).message, `Отказ ${code}`);
      assert.equal((error as Error & { code?: string }).code, code);
      return true;
    });
    assert.equal(stand.requests.length, 2);
  }
});

test('401 сразу ведёт на вход и отменяет ожидающее online изменение', async () => {
  const stand = fixture(async (_url, init) => {
    const body = parse(String(init?.body)) as { args: unknown[] };
    if (body.args[0] === 'waiting') {
      stand.setOnline(false);
      throw new TypeError('Сеть недоступна');
    }
    return new Response('Войдите', { status: 401 });
  });
  const waiting = stand.bridge.core.sendChat('waiting', 't');
  await settle();
  const waitingRejection = assert.rejects(waiting, (error: unknown) => (error as Error).name === 'AbortError');

  await assert.rejects(stand.bridge.core.sendChat('login', 't'), /Служба ответила 401/);
  await waitingRejection;
  assert.deepEqual(stand.assigned, [`/login?returnTo=${encodeURIComponent('/runs/r1?tab=code')}`]);
  stand.setOnline(true);
  await settle();
  assert.equal(stand.requests.length, 2);
  assert.deepEqual(stand.lifecycleListeners, { online: 0, pageHide: 0 });
});

test('reset ждёт успешный повтор изменения и перезагружает один раз', async () => {
  let attempt = 0;
  let finishRetry!: (response: Response) => void;
  const stand = fixture(async () => {
    attempt++;
    if (attempt === 1) throw new TypeError('Сеть недоступна');
    return new Promise<Response>((resolve) => {
      finishRetry = resolve;
    });
  });
  stand.bridge.onEvent(() => {});
  const pending = stand.bridge.core.sendChat('c1', 't');
  const source = FakeEventSource.instances[0];
  source.emit('reset');
  source.emit('reset');
  await settle();
  assert.equal(stand.requests.length, 2);
  assert.equal(stand.reloads, 0);

  finishRetry(devalueResponse({ ok: true, result: undefined }));
  await pending;
  assert.equal(stand.reloads, 1);
  source.emit('reset');
  assert.equal(stand.reloads, 1);
});

test('проверка сессии откладывает reload до завершения активного изменения', async () => {
  let attempt = 0;
  let finishRetry!: (response: Response) => void;
  const stand = fixture(async (url) => {
    if (url === '/api/settings') return jsonResponse({});
    attempt++;
    if (attempt === 1) throw new TypeError('Сеть недоступна');
    return new Promise<Response>((resolve) => {
      finishRetry = resolve;
    });
  });
  stand.bridge.onEvent(() => {});
  const pending = stand.bridge.core.sendChat('c1', 't');
  const source = FakeEventSource.instances[0];
  source.readyState = 2;
  source.emit('error');
  await settle();
  assert.equal(stand.requests.length, 3);
  assert.equal(stand.reloads, 0);

  finishRetry(devalueResponse({ ok: true, result: undefined }));
  await pending;
  await settle();
  assert.equal(stand.reloads, 1);
});

test('два подписчика делят один поток, reset перезагружает один раз, отписка прекращает доставку', () => {
  const stand = fixture();
  const { bridge } = stand;
  const first: CoreEvent[] = [];
  const second: CoreEvent[] = [];
  const offFirst = bridge.onEvent((event) => first.push(event));
  bridge.onEvent((event) => second.push(event));
  assert.equal(FakeEventSource.instances.length, 1);
  assert.equal(FakeEventSource.instances[0].url, '/api/events');
  const event: CoreEvent = { type: 'run.deleted', runId: 'r1' };
  const source = FakeEventSource.instances[0];
  source.emit('message', stringify(event));
  assert.deepEqual(first, [event]);
  assert.deepEqual(second, [event]);
  source.emit('reset', '{}');
  source.emit('reset', '{}');
  assert.equal(stand.reloads, 1);
  offFirst();
  source.emit('message', stringify(event));
  assert.equal(first.length, 1);
  assert.equal(second.length, 2);
});

test('именованные SSE службы доставляются подписчикам', () => {
  const { bridge } = fixture();
  const events: CoreEvent[] = [];
  bridge.onEvent((event) => events.push(event));
  const event: CoreEvent = { type: 'run.deleted', runId: 'r1' };
  FakeEventSource.instances[0].emit('run.deleted', JSON.stringify(event));
  assert.deepEqual(events, [event]);
});

test('недоступные вызовы завершаются ошибкой, результатом AccountResult или отпиской', async () => {
  const { bridge } = fixture();
  const picking = bridge.pickFolder();
  await assert.rejects(picking, /Недоступно в браузере до Ф9/);
  let chimed = false;
  const off = bridge.onChime(() => {
    chimed = true;
  });
  assert.equal(typeof off, 'function');
  off();
  assert.equal(chimed, false);
  assert.deepEqual(await bridge.account.keys(), { ok: false, error: 'Недоступно в браузере до Ф11' });
  assert.doesNotThrow(() => bridge.setupStep('settings'));
});

test('безопасные значения браузерного моста соответствуют таблице', async () => {
  const { bridge } = fixture();
  assert.equal(bridge.web, true);
  assert.equal(bridge.platform, 'web');
  assert.equal(bridge.material, 'none');
  assert.equal(bridge.reportsErrors, false);
  assert.equal(bridge.pathForFile(new File([], 'a.txt')), '');
  assert.deepEqual(await bridge.update.state(), { kind: 'idle' });
  assert.equal(await bridge.proxyModels(), null);
  assert.deepEqual(await bridge.dictation.status(), { engine: false, models: [] });
  assert.deepEqual(await bridge.whatsNew.versions(), { current: '', seen: '' });
  assert.deepEqual(await bridge.whatsNew.releases(), { releases: [] });
  assert.equal(await bridge.whatsNew.seen(), undefined);
});

test('settings.get дополняет настройки службы браузерными полями', async () => {
  const server = {
    toolPaths: { claude: '/bin/claude' },
    models: { claude: 'opus' },
    efforts: { claude: 'high' },
    agents: { plan: 'claude' },
    enabledAgents: ['claude'],
    agentTimeoutMin: 10,
    testTimeoutMin: 20,
    maxParallel: 2,
    claudeAuth: 'env',
    userConfig: true,
    proxy: { baseUrl: 'https://proxy.example', hasKey: true },
  };
  const { bridge, requests } = fixture(async () => jsonResponse(server));
  assert.deepEqual(await bridge.settings.get(), {
    ...server,
    proxy: { baseUrl: 'https://proxy.example', codexBaseUrl: '', hasKey: true, enabled: true },
    onboarded: true,
    authPrompted: true,
    accountEnabled: false,
    diagnostics: false,
    windowGlass: false,
    notify: false,
    sound: false,
    unreadable: false,
    account: null,
  });
  assert.equal(requests[0].url, '/api/settings');
  assert.equal(requests[0].init?.method, 'GET');
  assert.equal(requests[0].init?.credentials, 'same-origin');
});

test('settings.set и encryptionAvailable используют реестр и общую проекцию настроек', async () => {
  const server = {
    toolPaths: {},
    models: { planner: 'opus', executor: 'sonnet', reviewer: '' },
    efforts: {},
    agents: { planner: 'claude', executor: 'claude', reviewer: 'codex' },
    enabledAgents: ['claude', 'codex'],
    agentTimeoutMin: 10,
    testTimeoutMin: 20,
    maxParallel: 4,
    claudeAuth: 'env',
    userConfig: false,
    proxy: { baseUrl: 'https://proxy.example', codexBaseUrl: 'https://codex.example', hasKey: true, enabled: false },
    unreadable: true,
  };
  const { bridge, requests } = fixture(async (url) => {
    if (url === '/api/settings') return jsonResponse(server);
    if (url === '/api/core/settingsEncryptionAvailable') return devalueResponse({ ok: true, result: false });
    return devalueResponse({ ok: true, result: server });
  });

  const read = await bridge.settings.get();
  assert.equal(read.proxy.enabled, false);
  assert.equal(read.proxy.hasKey, true);
  assert.equal(read.proxy.codexBaseUrl, 'https://codex.example');
  assert.equal(read.unreadable, false);
  const saved = await bridge.settings.set({ maxParallel: 4, userConfig: false });
  assert.deepEqual(saved, read);
  assert.equal(await bridge.settings.encryptionAvailable(), false);

  assert.equal(requests[1].url, '/api/core/settingsSet');
  const body = parse(String(requests[1].init?.body)) as { args: unknown[]; requestId: string; expectedWaitId?: string };
  assert.deepEqual(body.args, [{ maxParallel: 4, userConfig: false }]);
  assert.match(body.requestId, /^[0-9a-f-]{36}$/);
  assert.equal('expectedWaitId' in body, false);
  assert.equal(requests[2].url, '/api/core/settingsEncryptionAvailable');
  assert.deepEqual(parse(String(requests[2].init?.body)), { args: [] });
  assert.equal(WEB_BRIDGE_PLAN['settings.set'].kind, 'server');
  assert.equal(WEB_BRIDGE_PLAN['settings.encryptionAvailable'].kind, 'server');
});

test('settings.set повторяет прежние байты и UUID после обрыва ответа', async () => {
  const server = {
    toolPaths: {},
    models: { planner: '', executor: '', reviewer: '' },
    efforts: {},
    agents: { planner: 'claude', executor: 'claude', reviewer: 'claude' },
    enabledAgents: ['claude'],
    agentTimeoutMin: 10,
    testTimeoutMin: 20,
    maxParallel: 5,
    claudeAuth: 'env',
    userConfig: true,
    proxy: { baseUrl: '', codexBaseUrl: '', hasKey: false, enabled: false },
    unreadable: false,
  };
  const responses = [brokenBodyResponse(200), devalueResponse({ ok: true, result: server })];
  const { bridge, requests } = fixture(async () => responses.shift()!);
  const result = await bridge.settings.set({ maxParallel: 5 });
  assert.equal(result.maxParallel, 5);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].init?.body, requests[1].init?.body);
  assert.equal(parse(String(requests[0].init?.body)).requestId, parse(String(requests[1].init?.body)).requestId);
});

test('401 на settings.get ведёт на вход', async () => {
  const { bridge, assigned } = fixture(async () => new Response('Войдите', { status: 401 }));
  await assert.rejects(bridge.settings.get(), /Служба ответила 401/);
  assert.deepEqual(assigned, [`/login?returnTo=${encodeURIComponent('/runs/r1?tab=code')}`]);
});

test('закрытый поток запускает одну проверку сессии и 401 ведёт на вход', async () => {
  const { bridge, requests, assigned } = fixture(async () => new Response('Войдите', { status: 401 }));
  bridge.onEvent(() => {});
  const source = FakeEventSource.instances[0];
  source.readyState = 2;
  source.emit('error');
  source.emit('error');
  await settle();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, '/api/settings');
  assert.equal(requests[0].init?.method, 'GET');
  assert.deepEqual(assigned, [`/login?returnTo=${encodeURIComponent('/runs/r1?tab=code')}`]);
});

test('после 503 проверка повторяется через две секунды, 200 перезагружает без нового потока', async () => {
  const statuses = [503, 200];
  const stand = fixture(async () => jsonResponse({}, statuses.shift()));
  const { bridge, requests, timers } = stand;
  bridge.onEvent(() => {});
  const source = FakeEventSource.instances[0];
  source.readyState = 2;
  source.emit('error');
  source.emit('error');
  await settle();
  assert.equal(requests.length, 1);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 2000);
  timers[0].fn();
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(stand.reloads, 1);
  assert.equal(FakeEventSource.instances.length, 1);
});

test('сетевой сбой повторяет проверку, а CONNECTING её не запускает', async () => {
  let fails = true;
  const stand = fixture(async () => {
    if (fails) {
      fails = false;
      throw new TypeError('Сеть недоступна');
    }
    return jsonResponse({});
  });
  const { bridge, requests, timers } = stand;
  bridge.onEvent(() => {});
  const source = FakeEventSource.instances[0];
  source.emit('error');
  await settle();
  assert.equal(requests.length, 0);
  source.readyState = 2;
  source.emit('error');
  await settle();
  assert.equal(requests.length, 1);
  assert.equal(timers.length, 1);
  timers[0].fn();
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(stand.reloads, 1);
});

class FakeStorage implements Storage {
  private values = new Map<string, string>();
  writeError: Error | undefined;

  constructor(seed: Record<string, string> = {}) {
    for (const [key, value] of Object.entries(seed)) this.values.set(key, value);
  }

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    if (this.writeError) throw this.writeError;
    this.values.set(key, value);
  }
}

class FakeNotification {
  static instances: FakeNotification[] = [];
  static permission: NotificationPermission = 'granted';
  static requests = 0;
  static request: () => Promise<NotificationPermission> = async () => FakeNotification.permission;
  static constructorError: Error | undefined;

  static requestPermission(): Promise<NotificationPermission> {
    FakeNotification.requests++;
    return FakeNotification.request();
  }

  onclick: (() => void) | null = null;
  closed = false;

  constructor(
    readonly title: string,
    readonly options?: NotificationOptions,
  ) {
    if (FakeNotification.constructorError) throw FakeNotification.constructorError;
    FakeNotification.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }

  static reset(): void {
    FakeNotification.instances = [];
    FakeNotification.permission = 'granted';
    FakeNotification.requests = 0;
    FakeNotification.request = async () => FakeNotification.permission;
    FakeNotification.constructorError = undefined;
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  static resume: () => Promise<void> = async () => {};
  static constructorError: Error | undefined;
  static leaveSuspended = false;

  state: AudioContextState = 'suspended';
  closes = 0;

  constructor() {
    if (FakeAudioContext.constructorError) throw FakeAudioContext.constructorError;
    FakeAudioContext.instances.push(this);
  }

  async resume(): Promise<void> {
    await FakeAudioContext.resume();
    if (this.state === 'suspended' && !FakeAudioContext.leaveSuspended) this.state = 'running';
  }

  async close(): Promise<void> {
    this.closes++;
    this.state = 'closed';
  }

  static reset(): void {
    FakeAudioContext.instances = [];
    FakeAudioContext.resume = async () => {};
    FakeAudioContext.constructorError = undefined;
    FakeAudioContext.leaveSuspended = false;
  }
}

class FakeEvents {
  private listeners = new Map<string, Set<(event: { persisted?: boolean }) => void>>();

  addEventListener(type: string, fn: (event: { persisted?: boolean }) => void): void {
    const listeners = this.listeners.get(type) ?? new Set();
    listeners.add(fn);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, fn: (event: { persisted?: boolean }) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string, event: { persisted?: boolean } = {}): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }

  count(type: string): number {
    return this.listeners.get(type)?.size ?? 0;
  }
}

const attentionServer = {
  toolPaths: {},
  models: { planner: '', executor: '', reviewer: '' },
  efforts: {},
  agents: { planner: 'claude', executor: 'claude', reviewer: 'claude' },
  enabledAgents: ['claude'],
  agentTimeoutMin: 10,
  testTimeoutMin: 20,
  maxParallel: 5,
  claudeAuth: 'env',
  userConfig: true,
  proxy: { baseUrl: '', codexBaseUrl: '', hasKey: false, enabled: false },
};

function attentionRun(patch: Partial<RunFile> = {}): RunFile {
  return {
    id: 'r1',
    projectPath: '/project',
    title: 'Проверка внимания',
    status: 'waiting',
    mode: 'task',
    next: 'gate1',
    waitId: 'w1',
    waitNeedsHuman: true,
    attempts: [],
    gates: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  } as RunFile;
}

function makeAttentionStand(options: { hidden?: boolean; stored?: { sound: boolean; notify: boolean } } = {}) {
  FakeNotification.reset();
  FakeAudioContext.reset();
  const windowEvents = new FakeEvents();
  const documentEvents = new FakeEvents();
  const document = {
    hidden: options.hidden ?? true,
    hasFocus: () => !document.hidden,
    addEventListener: documentEvents.addEventListener.bind(documentEvents),
    removeEventListener: documentEvents.removeEventListener.bind(documentEvents),
  };
  const window = {
    focusCalls: 0,
    focus() {
      this.focusCalls++;
    },
    addEventListener: windowEvents.addEventListener.bind(windowEvents),
    removeEventListener: windowEvents.removeEventListener.bind(windowEvents),
  };
  const localStorage = new FakeStorage({
    'purpleflow:web-attention:v1': JSON.stringify({ version: 1, sound: false, notify: false, ...options.stored }),
  });
  const sessionStorage = new FakeStorage();
  let current = attentionRun();
  const getRunCalls: string[] = [];
  const stand = fixture(
    async (url) => {
      if (url === '/api/settings') return jsonResponse(attentionServer);
      if (url === '/api/core/getRun') {
        getRunCalls.push(url);
        return devalueResponse({ ok: true, result: current });
      }
      return devalueResponse({ ok: true, result: attentionServer });
    },
    {
      localStorage,
      sessionStorage,
      Notification: FakeNotification as unknown as typeof Notification,
      AudioContext: FakeAudioContext as unknown as typeof AudioContext,
      window: window as unknown as Window,
      document: document as unknown as Document,
    },
  );
  stand.bridge.onEvent(() => {});
  const source = FakeEventSource.instances.at(-1)!;
  return {
    ...stand,
    source,
    window,
    windowEvents,
    documentEvents,
    document,
    localStorage,
    sessionStorage,
    getRunCalls,
    get reloads() {
      return stand.reloads;
    },
    set current(run: RunFile) {
      current = run;
    },
    publish(event: CoreEvent) {
      if (event.type === 'run.updated') current = event.run;
      source.emit(event.type, JSON.stringify(event));
    },
  };
}

async function activateSound(stand: ReturnType<typeof makeAttentionStand>): Promise<void> {
  stand.windowEvents.emit('pointerdown');
  await settle();
}

test('Ф8a источник: человек, техническая остановка и успешное завершение без стартовых и повторных сигналов', async () => {
  const stand = makeAttentionStand({ stored: { sound: true, notify: true } });
  const { bridge } = stand;
  let chimes = 0;
  const goes: string[] = [];
  bridge.onChime(() => chimes++);
  bridge.onGo((runId) => goes.push(runId));
  await activateSound(stand);
  await settle();
  assert.equal(chimes, 0);
  assert.equal(FakeNotification.instances.length, 0);

  stand.publish({ type: 'gate.waiting', runId: 'r1', gate: 'gate1' });
  stand.publish({ type: 'run.updated', run: attentionRun({ waitNeedsHuman: false }) });
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'w1', waitNeedsHuman: true }) });
  await settle();
  assert.equal(chimes, 1);
  assert.equal(FakeNotification.instances.length, 1);
  assert.equal(FakeNotification.instances[0].options?.silent, true);

  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'w1' }) });
  await settle();
  assert.equal(chimes, 1);
  assert.equal(FakeNotification.instances.length, 1);

  stand.publish({ type: 'run.updated', run: attentionRun({ waitDecided: true }) });
  stand.publish({
    type: 'run.updated',
    run: attentionRun({ status: 'stopped', stop: { id: 'manual', reason: 'cancelled', at: '2026-01-01T00:00:00.000Z' } }),
  });
  await settle();
  assert.equal(chimes, 1);

  stand.publish({
    type: 'run.updated',
    run: attentionRun({
      status: 'stopped',
      stop: { id: 'technical', reason: 'stage_failed', at: '2026-01-01T00:00:00.000Z' },
      message: 'Проверки упали',
    }),
  });
  await settle();
  assert.equal(chimes, 2);
  assert.equal(FakeNotification.instances.length, 2);

  stand.publish({ type: 'run.updated', run: attentionRun({ status: 'finished', finishedAt: 'f1', waitId: undefined }) });
  await settle();
  assert.equal(chimes, 2);
  stand.publish({ type: 'run.finished', runId: 'r1', status: 'finished', reason: 'done' });
  await settle();
  assert.equal(chimes, 3);
  assert.equal(FakeNotification.instances.length, 3);

  stand.publish({ type: 'run.finished', runId: 'r1', status: 'finished', reason: 'done' });
  stand.publish({ type: 'run.finished', runId: 'missing', status: 'finished', reason: 'done' });
  await settle();
  assert.equal(chimes, 3);

  stand.publish({ type: 'run.updated', run: attentionRun({ status: 'finished', finishedAt: 'f2', waitId: undefined }) });
  stand.publish({ type: 'run.finished', runId: 'r1', status: 'finished', reason: 'done' });
  await settle();
  assert.equal(chimes, 4);
  assert.equal(FakeNotification.instances.length, 4);

  FakeNotification.instances[0].onclick?.();
  assert.equal(stand.window.focusCalls, 1);
  assert.equal(FakeNotification.instances[0].closed, true);
  assert.deepEqual(goes, ['r1']);

  stand.publish({ type: 'run.deleted', runId: 'r1' });
  stand.publish({ type: 'run.finished', runId: 'r1', status: 'finished', reason: 'done' });
  await settle();
  assert.equal(chimes, 4);
});

test('Ф8a источник: задержанный снимок старого ожидания не выдаёт эффект после решения и нового waitId', async () => {
  const stand = makeAttentionStand({ stored: { sound: true, notify: false } });
  let chimes = 0;
  stand.bridge.onChime(() => chimes++);
  await activateSound(stand);
  const replies: { run: RunFile; resolve: (response: Response) => void }[] = [];
  const raced = fixture(
    async (url) => {
      if (url === '/api/core/getRun') {
        return new Promise<Response>((resolve) => replies.push({ run: current, resolve }));
      }
      if (url === '/api/settings') return jsonResponse(attentionServer);
      return devalueResponse({ ok: true, result: attentionServer });
    },
    {
      localStorage: stand.localStorage,
      sessionStorage: new FakeStorage(),
      Notification: FakeNotification as unknown as typeof Notification,
      AudioContext: FakeAudioContext as unknown as typeof AudioContext,
      window: stand.window as unknown as Window,
      document: stand.document as unknown as Document,
    },
  );
  let chimesRaced = 0;
  raced.bridge.onChime(() => chimesRaced++);
  raced.bridge.onEvent(() => {});
  stand.windowEvents.emit('pointerdown');
  await settle();
  let current = attentionRun({ waitId: 'old' });
  const source = FakeEventSource.instances[1];
  source.emit('run.updated', JSON.stringify({ type: 'run.updated', run: current }));
  await settle();
  assert.equal(replies.length, 1);

  current = attentionRun({ waitId: 'old', waitDecided: true });
  source.emit('run.updated', JSON.stringify({ type: 'run.updated', run: current }));
  current = attentionRun({ waitId: 'new' });
  source.emit('run.updated', JSON.stringify({ type: 'run.updated', run: current }));
  await settle();
  assert.equal(replies.length, 2);

  replies[0].resolve(devalueResponse({ ok: true, result: attentionRun({ waitId: 'old' }) }));
  await settle();
  assert.equal(chimesRaced, 0);
  replies[1].resolve(devalueResponse({ ok: true, result: attentionRun({ waitId: 'new' }) }));
  await settle();
  assert.equal(chimesRaced, 1);
  assert.equal(chimes, 0);
});

test('Ф8a источник: незавершённый resume не блокирует системное уведомление', async (t) => {
  t.after(() => FakeAudioContext.reset());
  const stand = makeAttentionStand({ stored: { sound: true, notify: true } });
  let chimes = 0;
  stand.bridge.onChime(() => chimes++);
  let resume!: () => void;
  FakeAudioContext.resume = () =>
    new Promise<void>((resolve) => {
      resume = resolve;
    });
  stand.windowEvents.emit('pointerdown');
  await settle();
  const run = attentionRun({ waitId: 'pending-resume' });
  stand.publish({ type: 'run.updated', run });
  await settle();
  assert.equal(stand.getRunCalls.length, 1);
  assert.equal(FakeNotification.instances.length, 1);
  assert.equal(chimes, 0);

  stand.publish({ type: 'run.updated', run });
  await settle();
  assert.equal(FakeNotification.instances.length, 1);
  assert.equal(chimes, 0);

  resume();
  await settle();
  assert.equal(FakeNotification.instances.length, 1);
  assert.equal(chimes, 1);
});

test('Ф8a источник: решение во время отложенного resume отменяет только звук', async (t) => {
  t.after(() => FakeAudioContext.reset());
  const stand = makeAttentionStand({ stored: { sound: true, notify: true } });
  let chimes = 0;
  stand.bridge.onChime(() => chimes++);
  let resume!: () => void;
  FakeAudioContext.resume = () =>
    new Promise<void>((resolve) => {
      resume = resolve;
    });
  stand.windowEvents.emit('pointerdown');
  await settle();
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'during-resume' }) });
  await settle();
  assert.equal(stand.getRunCalls.length, 1);
  assert.equal(FakeNotification.instances.length, 1);

  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'during-resume', waitDecided: true }) });
  resume();
  await settle();
  assert.equal(chimes, 0);
  assert.equal(FakeNotification.instances.length, 1);
});

test('Ф8a источник: выключенный звук не задерживает системное уведомление до resume', async (t) => {
  t.after(() => FakeAudioContext.reset());
  const stand = makeAttentionStand({ stored: { sound: true, notify: true } });
  let chimes = 0;
  stand.bridge.onChime(() => chimes++);
  let resume!: () => void;
  FakeAudioContext.resume = () =>
    new Promise<void>((resolve) => {
      resume = resolve;
    });
  stand.windowEvents.emit('pointerdown');
  await settle();
  await stand.bridge.settings.set({ sound: false });

  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'notify-only' }) });
  await settle();
  assert.equal(FakeNotification.instances.length, 1);

  resume();
  await settle();
  assert.equal(chimes, 0);
  assert.equal(FakeNotification.instances.length, 1);
});

test('Ф8a источник: выключение звука во время resume не отменяет системное уведомление', async (t) => {
  t.after(() => FakeAudioContext.reset());
  const stand = makeAttentionStand({ stored: { sound: true, notify: true } });
  let chimes = 0;
  stand.bridge.onChime(() => chimes++);
  let resume!: () => void;
  FakeAudioContext.resume = () =>
    new Promise<void>((resolve) => {
      resume = resolve;
    });
  stand.windowEvents.emit('pointerdown');
  await settle();
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'disabled-during-resume' }) });
  await settle();
  assert.equal(stand.getRunCalls.length, 1);
  assert.equal(FakeNotification.instances.length, 1);

  await stand.bridge.settings.set({ sound: false });
  await settle();
  assert.equal(chimes, 0);
  assert.equal(FakeNotification.instances.length, 1);

  resume();
  await settle();
  assert.equal(chimes, 0);
  assert.equal(FakeNotification.instances.length, 1);
});

test('Ф8a источник: новый finishedAt отменяет задержанную проверку прежнего завершения', async () => {
  const replies: ((response: Response) => void)[] = [];
  const localStorage = new FakeStorage({
    'purpleflow:web-attention:v1': JSON.stringify({ version: 1, sound: true, notify: false }),
  });
  const events = new FakeEvents();
  const stand = fixture(
    async (url) => {
      if (url === '/api/core/getRun') return new Promise<Response>((resolve) => replies.push(resolve));
      if (url === '/api/settings') return jsonResponse(attentionServer);
      return devalueResponse({ ok: true, result: attentionServer });
    },
    {
      localStorage,
      sessionStorage: new FakeStorage(),
      AudioContext: FakeAudioContext as unknown as typeof AudioContext,
      window: {
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        focus: () => {},
      } as unknown as Window,
      document: {
        hidden: false,
        hasFocus: () => true,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as Document,
    },
  );
  let chimes = 0;
  stand.bridge.onChime(() => chimes++);
  stand.bridge.onEvent(() => {});
  events.emit('pointerdown');
  await settle();
  const source = FakeEventSource.instances[0];
  source.emit('run.updated', JSON.stringify({ type: 'run.updated', run: attentionRun({ status: 'finished', finishedAt: 'f1' }) }));
  source.emit('run.finished', JSON.stringify({ type: 'run.finished', runId: 'r1', status: 'finished', reason: 'done' }));
  await settle();
  assert.equal(replies.length, 1);
  source.emit('run.updated', JSON.stringify({ type: 'run.updated', run: attentionRun({ status: 'finished', finishedAt: 'f2' }) }));
  source.emit('run.finished', JSON.stringify({ type: 'run.finished', runId: 'r1', status: 'finished', reason: 'done' }));
  await settle();
  assert.equal(replies.length, 2);
  replies[0](devalueResponse({ ok: true, result: attentionRun({ status: 'finished', finishedAt: 'f1' }) }));
  await settle();
  assert.equal(chimes, 0);
  replies[1](devalueResponse({ ok: true, result: attentionRun({ status: 'finished', finishedAt: 'f2' }) }));
  await settle();
  assert.equal(chimes, 1);
});

test('Ф8a настройки: отказ записи сохраняет независимые значения в памяти после refresh', async () => {
  const stand = makeAttentionStand();
  const { bridge, localStorage } = stand;
  localStorage.writeError = new Error('Хранилище переполнено');
  await bridge.settings.get();

  const sound = await bridge.settings.set({ sound: true });
  assert.equal(sound.sound, true);
  stand.windowEvents.emit('focus');
  assert.equal(bridge.webAttention?.getState().sound, true);

  const notify = await bridge.settings.set({ notify: true });
  assert.equal(notify.sound, true);
  assert.equal(notify.notify, true);
  stand.windowEvents.emit('focus');
  assert.deepEqual(bridge.webAttention?.getState(), { sound: true, notify: true, permission: 'granted' });
});

test('Ф8a настройки: локальный и смешанный патчи, отказ службы и параллельные ключи', async () => {
  const stand = makeAttentionStand();
  const { bridge, requests } = stand;
  await bridge.settings.get();
  const enablingSound = bridge.settings.set({ sound: true });
  assert.equal(FakeAudioContext.instances.length, 1, 'контекст создан синхронно в жесте включения');
  const sound = await enablingSound;
  assert.equal(sound.sound, true);
  assert.equal(sound.notify, false);
  assert.equal(
    requests.some((request) => request.url === '/api/core/settingsSet'),
    false,
  );

  const enabling = bridge.settings.set({ notify: true, maxParallel: 7 });
  assert.equal(FakeNotification.requests, 1);
  const enabled = await enabling;
  assert.equal(enabled.notify, true);
  assert.equal(enabled.sound, true);
  const write = requests.find((request) => request.url === '/api/core/settingsSet');
  assert.ok(write);
  assert.deepEqual(parse(String(write.init?.body)).args, [{ maxParallel: 7 }]);

  FakeNotification.permission = 'denied';
  FakeNotification.request = async () => 'denied';
  const denied = await bridge.settings.set({ notify: true, sound: false, maxParallel: 8 });
  assert.equal(denied.notify, false);
  assert.equal(denied.sound, false);
  assert.equal(bridge.webAttention?.getState().permission, 'denied');

  FakeNotification.permission = 'granted';
  FakeNotification.request = async () => 'granted';
  const both = await Promise.all([bridge.settings.set({ sound: true }), bridge.settings.set({ notify: true })]);
  assert.equal(both[1].sound, true);
  assert.equal(both[1].notify, true);
  assert.deepEqual(JSON.parse(stand.localStorage.getItem('purpleflow:web-attention:v1')!), {
    version: 1,
    sound: true,
    notify: true,
  });
});

test('Ф8a настройки: два неизвестных исхода не фиксируют локальный выбор', async () => {
  const responses = [brokenBodyResponse(200), brokenBodyResponse(200)];
  const localStorage = new FakeStorage({
    'purpleflow:web-attention:v1': JSON.stringify({ version: 1, sound: false, notify: false }),
  });
  const stand = fixture(
    async (url) => {
      if (url === '/api/settings') return jsonResponse(attentionServer);
      if (url === '/api/core/settingsSet') return responses.shift()!;
      return devalueResponse({ ok: true, result: attentionServer });
    },
    { localStorage, sessionStorage: new FakeStorage() },
  );
  await stand.bridge.settings.get();
  await assert.rejects(stand.bridge.settings.set({ sound: true, maxParallel: 9 }));
  await assert.rejects(stand.bridge.settings.set({ sound: true, maxParallel: 9 }));
  assert.equal(stand.bridge.webAttention?.getState().sound, false);
  assert.deepEqual(JSON.parse(localStorage.getItem('purpleflow:web-attention:v1')!), {
    version: 1,
    sound: false,
    notify: false,
  });
});

test('Ф8a жизненный цикл: старый resume после BFCache не затирает новую активацию звука', async () => {
  const stand = makeAttentionStand({ stored: { sound: true, notify: false } });
  let chimes = 0;
  stand.bridge.onChime(() => chimes++);
  const resumes: (() => void)[] = [];
  FakeAudioContext.resume = () =>
    new Promise<void>((resolve) => {
      resumes.push(resolve);
    });

  stand.windowEvents.emit('pointerdown');
  await settle();
  assert.equal(resumes.length, 1);
  stand.windowEvents.emit('pagehide', { persisted: true });
  stand.windowEvents.emit('pageshow', { persisted: true });
  stand.windowEvents.emit('pointerdown');
  await settle();
  assert.equal(FakeAudioContext.instances.length, 2);
  assert.equal(resumes.length, 2);

  resumes[0]();
  await settle();
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'after-stale-resume' }) });
  await settle();
  assert.equal(chimes, 0);
  resumes[1]();
  await settle();
  assert.equal(chimes, 1);
});

test('Ф8a жизненный цикл: BFCache восстанавливает один набор обработчиков, reset и отписка не дают дублей', async () => {
  const stand = makeAttentionStand({ stored: { sound: true, notify: true } });
  let chimes = 0;
  const offChime = stand.bridge.onChime(() => chimes++);
  await activateSound(stand);
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'before-cache' }) });
  await settle();
  assert.equal(chimes, 1);
  assert.equal(FakeAudioContext.instances[0].state, 'running');

  stand.windowEvents.emit('pagehide', { persisted: true });
  assert.equal(FakeAudioContext.instances[0].state, 'closed');
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'hidden' }) });
  await settle();
  assert.equal(chimes, 1);
  stand.windowEvents.emit('pageshow', { persisted: true });
  for (const type of ['pointerdown', 'keydown', 'focus', 'storage', 'pagehide', 'pageshow']) {
    assert.equal(stand.windowEvents.count(type), 1, type);
  }
  assert.equal(stand.documentEvents.count('visibilitychange'), 1);

  await activateSound(stand);
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'after-cache' }) });
  await settle();
  assert.equal(chimes, 2);
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'after-cache' }) });
  stand.source.emit('reset', '{}');
  await settle();
  assert.equal(chimes, 2);
  assert.equal(stand.reloads, 1);

  offChime();
  stand.publish({ type: 'run.updated', run: attentionRun({ waitId: 'unsubscribed' }) });
  await settle();
  assert.equal(chimes, 2);
  stand.windowEvents.emit('pagehide', { persisted: false });
  assert.equal(stand.windowEvents.count('pointerdown'), 0);
  assert.equal(stand.documentEvents.count('visibilitychange'), 0);
});

test('Ф8a журнал: новый экземпляр моста не повторяет ключ из sessionStorage', async () => {
  const first = makeAttentionStand({ stored: { sound: true, notify: false } });
  let firstChimes = 0;
  first.bridge.onChime(() => firstChimes++);
  await activateSound(first);
  first.publish({ type: 'run.updated', run: attentionRun({ waitId: 'persisted' }) });
  await settle();
  assert.equal(firstChimes, 1);

  const second = makeAttentionStand({ stored: { sound: true, notify: false } });
  let secondChimes = 0;
  second.bridge.onChime(() => secondChimes++);
  await activateSound(second);
  second.publish({ type: 'run.updated', run: attentionRun({ waitId: 'persisted' }) });
  await settle();
  assert.equal(secondChimes, 1, 'у новой вкладки независимый журнал');

  const thirdEvents = new FakeEvents();
  const third = fixture(
    async (url) => {
      if (url === '/api/core/getRun') return devalueResponse({ ok: true, result: attentionRun({ waitId: 'persisted' }) });
      if (url === '/api/settings') return jsonResponse(attentionServer);
      return devalueResponse({ ok: true, result: attentionServer });
    },
    {
      localStorage: second.localStorage,
      sessionStorage: second.sessionStorage,
      AudioContext: FakeAudioContext as unknown as typeof AudioContext,
      window: {
        addEventListener: thirdEvents.addEventListener.bind(thirdEvents),
        removeEventListener: thirdEvents.removeEventListener.bind(thirdEvents),
        focus: () => {},
      } as unknown as Window,
      document: {
        hidden: false,
        hasFocus: () => true,
        addEventListener: () => {},
        removeEventListener: () => {},
      } as unknown as Document,
    },
  );
  let thirdChimes = 0;
  third.bridge.onChime(() => thirdChimes++);
  third.bridge.onEvent(() => {});
  thirdEvents.emit('pointerdown');
  await settle();
  FakeEventSource.instances[2].emit('run.updated', JSON.stringify({ type: 'run.updated', run: attentionRun({ waitId: 'persisted' }) }));
  await settle();
  assert.equal(thirdChimes, 0, 'перезагрузка той же вкладки сохраняет журнал');
});

test('Ф8a отказы API: звук и системный канал продолжают работать независимо', async () => {
  const notificationFailure = makeAttentionStand({ stored: { sound: true, notify: true } });
  let chimes = 0;
  notificationFailure.bridge.onChime(() => chimes++);
  await activateSound(notificationFailure);
  FakeNotification.constructorError = new Error('Показ запрещён');
  notificationFailure.publish({ type: 'run.updated', run: attentionRun({ waitId: 'constructor' }) });
  await settle();
  assert.equal(chimes, 1);
  assert.equal(notificationFailure.bridge.webAttention?.getState().notify, false);
  assert.equal(notificationFailure.bridge.webAttention?.getState().permission, 'unavailable');

  for (const failure of ['create', 'resume', 'suspended'] as const) {
    const stand = makeAttentionStand({ stored: { sound: true, notify: true } });
    let silentChimes = 0;
    stand.bridge.onChime(() => silentChimes++);
    if (failure === 'create') FakeAudioContext.constructorError = new Error('Нет аудио');
    if (failure === 'resume') FakeAudioContext.resume = async () => Promise.reject(new Error('Resume запрещён'));
    if (failure === 'suspended') FakeAudioContext.leaveSuspended = true;
    await activateSound(stand);
    stand.publish({ type: 'run.updated', run: attentionRun({ waitId: failure }) });
    await settle();
    assert.equal(silentChimes, 0, failure);
    assert.equal(FakeNotification.instances.length, 1, failure);
    assert.equal(stand.bridge.webAttention?.getState().notify, true, failure);
  }
});

test('Ф8a разрешение: отзыв перед показом без фокуса выключает уведомление', async () => {
  for (const constructorThrows of [false, true]) {
    const stand = makeAttentionStand({ stored: { sound: false, notify: true } });
    FakeNotification.permission = 'denied';
    if (constructorThrows) FakeNotification.constructorError = new Error('Показ запрещён');
    stand.publish({ type: 'run.updated', run: attentionRun({ waitId: `revoked-${constructorThrows}` }) });
    await settle();
    assert.equal(FakeNotification.instances.length, 0);
    assert.deepEqual(stand.bridge.webAttention?.getState(), { sound: false, notify: false, permission: 'denied' });
  }
});

test('Ф8a разрешение: отзыв выключает только системный канал и не включается сам после возврата', async () => {
  const stand = makeAttentionStand();
  const { bridge } = stand;
  await bridge.settings.get();
  await bridge.settings.set({ sound: true, notify: true });
  assert.equal(bridge.webAttention?.getState().notify, true);

  FakeNotification.permission = 'denied';
  stand.windowEvents.emit('focus');
  assert.deepEqual(bridge.webAttention?.getState(), { sound: true, notify: false, permission: 'denied' });
  FakeNotification.permission = 'granted';
  stand.windowEvents.emit('focus');
  assert.deepEqual(bridge.webAttention?.getState(), { sound: true, notify: false, permission: 'granted' });

  for (const result of ['default', 'throw', 'reject'] as const) {
    FakeNotification.permission = 'default';
    if (result === 'default') FakeNotification.request = async () => 'default';
    if (result === 'throw')
      FakeNotification.request = () => {
        throw new Error('Нет жеста');
      };
    if (result === 'reject') FakeNotification.request = async () => Promise.reject(new Error('Отклонено'));
    const saved = await bridge.settings.set({ notify: true });
    assert.equal(saved.notify, false, result);
    assert.equal(saved.sound, true, result);
    assert.equal(bridge.webAttention?.getState().permission, result === 'default' ? 'default' : 'unavailable');
  }
});

test('Ф8a проба: системный показ начинается в жесте до завершения аудио resume', async () => {
  const stand = makeAttentionStand({ stored: { sound: true, notify: true } });
  let resume!: () => void;
  FakeAudioContext.resume = () =>
    new Promise<void>((resolve) => {
      resume = resolve;
    });
  const testing = stand.bridge.testNotification();
  assert.equal(FakeNotification.instances.length, 1);
  resume();
  await testing;
});
