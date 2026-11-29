import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { parse, stringify } from 'devalue';
import type { CoreEvent } from '@purpleflow/core';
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

function fixture(handler: FetchHandler = async () => devalueResponse({ ok: true, result: null })) {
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
    bridge: createWebBridge(deps),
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
