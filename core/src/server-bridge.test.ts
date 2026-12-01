import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { ChangeDocs, ChatFile, CoreCommand, CoreEvent, DiffFile, RunFile } from './types.js';
import {
  Browser,
  PUBLIC_ORIGIN,
  configFor,
  listen,
  postCore,
  postCoreRaw,
  serverTestsSkip,
  startTestHost,
  waitingRunFixture,
} from './server-testkit.test.js';
import { createServerApp } from './server/main.js';
import { closeAllStreams, closeSessionStreams } from './server/bridge-http.js';
import { createSessions } from './server/session.js';

const linux = { skip: serverTestsSkip };

type CoreReply = { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } };

async function decode(response: Response): Promise<CoreReply> {
  return (await import('devalue')).parse(await response.text()) as CoreReply;
}

async function fixture(t: TestContext, opts: NonNullable<Parameters<typeof startTestHost>[0]> = {}) {
  const stand = await startTestHost(opts);
  const config = configFor(t, stand.dataDir, stand.project, stand.settings);
  const origin = await listen(t, createServerApp(config, stand.host));
  t.after(stand.close);
  t.after(() => closeAllStreams());
  const browser = new Browser();
  const login = await browser.login(origin);
  assert.equal(login.status, 303);
  return { ...stand, config, origin, browser };
}

async function restartFixture(
  t: TestContext,
  previous: Awaited<ReturnType<typeof startTestHost>>,
  opts: NonNullable<Parameters<typeof startTestHost>[0]> = {},
) {
  await previous.close();
  const stand = await startTestHost({
    dataDir: previous.dataDir,
    project: previous.project,
    settings: previous.settings,
    ...opts,
  });
  t.after(stand.close);
  const origin = await listen(t, createServerApp(configFor(t, stand.dataDir, stand.project, stand.settings), stand.host));
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  return { ...stand, origin, browser };
}

test('мост: одновременный и сохранённый повтор имеют один эффект, новый id выполняется', linux, async (t) => {
  const { origin, browser, core } = await fixture(t);
  const createChat = core.createChat.bind(core);
  let calls = 0;
  let entered = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  core.createChat = async (options) => {
    calls++;
    entered();
    await gate;
    return createChat(options);
  };
  const requestId = crypto.randomUUID();
  const body = { args: [{}], requestId };

  const firstPromise = postCore(browser, origin, 'createChat', body);
  const concurrentPromise = postCore(browser, origin, 'createChat', body);
  await started;
  release();
  const firstResponse = await firstPromise;
  const concurrentResponse = await concurrentPromise;
  const first = await decode(firstResponse);
  assert.deepEqual(await decode(concurrentResponse), first);
  assert.equal(firstResponse.status, 200);
  assert.equal(calls, 1);

  const repeated = await postCore(browser, origin, 'createChat', body);
  assert.deepEqual(await decode(repeated), first);
  assert.equal(calls, 1);

  const another = await postCore(browser, origin, 'createChat', { args: [{}], requestId: crypto.randomUUID() });
  assert.equal(another.status, 200);
  assert.equal(calls, 2);
  const conflict = await postCore(browser, origin, 'createChat', { args: [{ title: 'другой' }], requestId });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await decode(conflict), {
    ok: false,
    error: { code: 'request-conflict', message: 'Идентификатор запроса уже использован' },
  });
  assert.equal(calls, 2);
});

test('мост: повтор deleteChat и run.delete после удаления возвращает исходный успех', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const chat = await core.createChat({ projectPath: project.path });
  let chatCalls = 0;
  const deleteChat = core.deleteChat.bind(core);
  core.deleteChat = async (id) => {
    chatCalls++;
    return deleteChat(id);
  };
  const chatBody = { args: [chat.id], requestId: crypto.randomUUID() };
  const deletedChat = await postCore(browser, origin, 'deleteChat', chatBody);
  assert.equal(deletedChat.status, 200);
  const chatReply = await decode(deletedChat);
  assert.equal(await core.getChat(chat.id), null);
  const repeatedChat = await postCore(browser, origin, 'deleteChat', chatBody);
  assert.equal(repeatedChat.status, 200);
  assert.deepEqual(await decode(repeatedChat), chatReply);
  assert.equal(chatCalls, 1);

  const run = waitingRunFixture(dataDir, project.path, { next: 'gate1' });
  let runCalls = 0;
  core.dispatch = async (command) => {
    assert.equal(command.type, 'run.delete');
    runCalls++;
    core.kernel.store.forget(command.runId);
    return { runId: command.runId };
  };
  const runBody = { args: [{ type: 'run.delete', runId: run.id, deleteBranch: false }], requestId: crypto.randomUUID() };
  const deletedRun = await postCore(browser, origin, 'dispatch', runBody);
  assert.equal(deletedRun.status, 200);
  const runReply = await decode(deletedRun);
  assert.equal(await core.getRun(run.id), null);
  const repeatedRun = await postCore(browser, origin, 'dispatch', runBody);
  assert.equal(repeatedRun.status, 200);
  assert.deepEqual(await decode(repeatedRun), runReply);
  assert.equal(runCalls, 1);
});

test('мост: обычная ошибка ядра сохраняется после редакции и не становится outcome-unknown', linux, async (t) => {
  const secret = 'agent-secret-replay-123';
  const { origin, browser, core, dataDir } = await fixture(t, {
    agentEnv: { ...process.env, ANTHROPIC_API_KEY: secret },
  });
  const chat = await core.createChat({});
  const text = 'личный-текст-запроса';
  const requestId = crypto.randomUUID();
  const body = { args: [chat.id, text], requestId };
  let calls = 0;
  core.sendChat = async () => {
    calls++;
    throw new Error(`Сбой ${secret}`);
  };

  const first = await postCore(browser, origin, 'sendChat', body);
  assert.equal(first.status, 200);
  const reply = await decode(first);
  assert.deepEqual(reply, { ok: false, error: { code: 'error', message: 'Сбой ***' } });
  const repeated = await postCore(browser, origin, 'sendChat', body);
  assert.equal(repeated.status, 200);
  assert.deepEqual(await decode(repeated), reply);
  assert.equal(calls, 1);
  const stored = fs.readFileSync(path.join(dataDir, 'server', 'calls', requestId), 'utf8');
  assert.equal(stored.includes(secret), false);
  assert.equal(stored.includes(text), false);
});

test('мост: сбой записи done отвечает outcome-unknown и повтор не вызывает ядро', linux, async (t) => {
  const { origin, browser, core, dataDir } = await fixture(t);
  const createChat = core.createChat.bind(core);
  let calls = 0;
  let entered = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  core.createChat = async (options) => {
    calls++;
    entered();
    await gate;
    return createChat(options);
  };
  const requestId = crypto.randomUUID();
  const body = { args: [{}], requestId };
  const responsePromise = postCore(browser, origin, 'createChat', body);
  await started;
  const file = path.join(dataDir, 'server', 'calls', requestId);
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'occupied'), { recursive: true });
  release();

  const response = await responsePromise;
  assert.equal(response.status, 409);
  assert.deepEqual(await decode(response), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  const repeated = await postCore(browser, origin, 'createChat', body);
  assert.equal(repeated.status, 409);
  assert.deepEqual(await decode(repeated), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal(calls, 1);
});

test('мост: HTTP-статус NaN в повторной записи даёт outcome-unknown без вызова ядра', linux, async (t) => {
  const { origin, browser, core, dataDir } = await fixture(t);
  const requestId = crypto.randomUUID();
  const args = [{}];
  const { openCallLedger } = await import('./server/call-ledger.js');
  const ledger = openCallLedger(dataDir);
  const fingerprint = ledger.fingerprint('createChat', args, undefined);
  await ledger.writeDone(requestId, {
    fingerprint,
    scope: 'owner',
    status: NaN,
    reply: { ok: true, result: undefined },
  });
  let calls = 0;
  core.createChat = async () => {
    calls++;
    throw new Error('Ядро вызвано');
  };

  const response = await postCore(browser, origin, 'createChat', { args, requestId });
  assert.equal(response.status, 409);
  assert.deepEqual(await decode(response), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal(calls, 0);
});

test('мост: dispatch(run.start) после потери ответа не создаёт второй прогон', linux, async (t) => {
  const { origin, browser, core, project } = await fixture(t);
  let calls = 0;
  core.dispatch = async (command) => {
    assert.equal(command.type, 'run.start');
    calls++;
    return { runId: `run-${calls}` };
  };
  const requestId = crypto.randomUUID();
  const command = {
    type: 'run.start',
    input: { projectPath: project.path, task: 'Одна задача', testCommand: 'node --test', mode: 'task', workspace: 'worktree' },
  };
  const body = { args: [command], requestId };

  const first = await postCore(browser, origin, 'dispatch', body);
  const firstReply = await decode(first);
  assert.deepEqual(firstReply, { ok: true, result: { runId: 'run-1' } });
  const repeated = await postCore(browser, origin, 'dispatch', body);
  assert.deepEqual(await decode(repeated), firstReply);
  assert.equal(calls, 1);

  const accepted = await postCore(browser, origin, 'dispatch', { args: [command], requestId: crypto.randomUUID() });
  assert.deepEqual(await decode(accepted), { ok: true, result: { runId: 'run-2' } });
  assert.equal(calls, 2);
});

test('мост: pending и битая запись после рестарта возвращают outcome-unknown без вызова ядра', linux, async (t) => {
  const first = await fixture(t);
  const requestId = crypto.randomUUID();
  const args = [{}];
  const { openCallLedger } = await import('./server/call-ledger.js');
  const ledger = openCallLedger(first.dataDir);
  const fingerprint = ledger.fingerprint('createChat', args, undefined);
  await ledger.writePending(requestId, { fingerprint, scope: 'owner' });

  const second = await restartFixture(t, first);
  const repeated = await postCore(second.browser, second.origin, 'createChat', { args, requestId });
  assert.equal(repeated.status, 409);
  assert.deepEqual(await decode(repeated), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal((await second.core.listChats()).length, 0);

  const brokenId = crypto.randomUUID();
  fs.writeFileSync(path.join(second.dataDir, 'server', 'calls', brokenId), '{');
  const broken = await postCore(second.browser, second.origin, 'createChat', { args, requestId: brokenId });
  assert.equal(broken.status, 409);
  assert.deepEqual(await decode(broken), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal((await second.core.listChats()).length, 0);
});

test('мост: сохранённый ответ переживает рестарт, но требует проект в конфигурации', linux, async (t) => {
  const first = await fixture(t);
  const body = { args: [{ projectPath: first.project.path }], requestId: crypto.randomUUID() };
  const created = await postCore(first.browser, first.origin, 'createChat', body);
  assert.equal(created.status, 200);
  const createdReply = await decode(created);

  const second = await restartFixture(t, first);
  const replayed = await postCore(second.browser, second.origin, 'createChat', body);
  assert.equal(replayed.status, 200);
  assert.deepEqual(await decode(replayed), createdReply);

  const third = await restartFixture(t, second, { projects: [] });
  const repeated = await postCore(third.browser, third.origin, 'createChat', body);
  assert.equal(repeated.status, 403);
  assert.deepEqual(await decode(repeated), { ok: false, error: { code: 'forbidden', message: 'Нет доступа' } });
});

test('мост: нечитаемый ключ журнала останавливает запуск до recover', linux, async (t) => {
  const first = await fixture(t);
  await first.close();
  const keyFile = path.join(first.dataDir, 'server', 'calls.key');
  fs.rmSync(keyFile);
  fs.mkdirSync(keyFile);
  let recoverCalls = 0;

  await assert.rejects(
    startTestHost({
      dataDir: first.dataDir,
      project: first.project,
      settings: first.settings,
      onCore: (core) => {
        core.recover = async () => {
          recoverCalls++;
        };
      },
    }),
  );
  assert.equal(recoverCalls, 0);
  assert.equal(fs.statSync(keyFile).isDirectory(), true);
});

test('мост: createChat во время close оставляет pending, повтор после рестарта не создаёт второй чат', linux, async (t) => {
  const first = await fixture(t);
  const createChat = first.core.createChat.bind(first.core);
  let entered = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  first.core.createChat = async (options) => {
    entered();
    await gate;
    return createChat(options);
  };
  const body = { args: [{}], requestId: crypto.randomUUID() };
  const responsePromise = postCore(first.browser, first.origin, 'createChat', body);
  await started;
  const closing = first.host.close();
  release();
  await responsePromise;
  await closing;

  const { openCallLedger } = await import('./server/call-ledger.js');
  const stored = await openCallLedger(first.dataDir).read(body.requestId);
  assert.equal(stored?.state, 'pending');
  const chatsAfterClose = (await first.core.listChats()).length;
  const second = await restartFixture(t, first);
  const repeated = await postCore(second.browser, second.origin, 'createChat', body);
  assert.equal(repeated.status, 409);
  assert.deepEqual(await decode(repeated), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal((await second.core.listChats()).length, chatsAfterClose);
});

type RunSnapshot = { run: RunFile; docs: ChangeDocs | null; diff: DiffFile[] | null };

function decisionBody(command: CoreCommand, expectedWaitId: string) {
  return { args: [command], expectedWaitId };
}

function writePlan(run: RunFile): void {
  const dir = path.join(run.worktreePath, 'openspec', 'changes', run.changeId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'proposal.md'), '# Предложение\n');
  fs.writeFileSync(path.join(dir, 'tasks.md'), '- [ ] Сделать задачу\n');
}

test('мост: снимок отдаёт материалы текущего ожидания, включая остановленный гейт', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  core.getDiff = async () => [{ path: 'src/a.ts', status: 'M', original: 'было', modified: 'стало' }];

  for (const status of ['waiting', 'stopped'] as const) {
    const plan = waitingRunFixture(dataDir, project.path, { next: 'gate1', status });
    writePlan(plan);
    const acceptance = waitingRunFixture(dataDir, project.path, { next: 'gate2', status });

    const planResponse = await postCore(browser, origin, 'runSnapshot', { args: [plan.id] });
    assert.equal(planResponse.status, 200);
    const planReply = await decode(planResponse);
    assert.equal(planReply.ok, true);
    if (planReply.ok) {
      const snapshot = planReply.result as RunSnapshot;
      assert.equal(snapshot.run.id, plan.id);
      assert.equal(snapshot.run.waitId, plan.waitId);
      assert.equal(snapshot.docs?.proposal, '# Предложение\n');
      assert.equal(snapshot.diff, null);
    }

    const diffResponse = await postCore(browser, origin, 'runSnapshot', { args: [acceptance.id] });
    assert.equal(diffResponse.status, 200);
    const diffReply = await decode(diffResponse);
    assert.equal(diffReply.ok, true);
    if (diffReply.ok) {
      const snapshot = diffReply.result as RunSnapshot;
      assert.equal(snapshot.run.id, acceptance.id);
      assert.equal(snapshot.docs, null);
      assert.deepEqual(snapshot.diff, [{ path: 'src/a.ts', status: 'M', original: 'было', modified: 'стало' }]);
    }
  }

  const clarify = waitingRunFixture(dataDir, project.path, { next: 'gate0' });
  const clarifyReply = await postCore(browser, origin, 'runSnapshot', { args: [clarify.id] }).then(decode);
  assert.equal(clarifyReply.ok, true);
  if (clarifyReply.ok) assert.deepEqual(clarifyReply.result as RunSnapshot, { run: clarify, docs: null, diff: null });

  const foreignPath = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-foreign-snapshot-'));
  t.after(() => fs.rmSync(foreignPath, { recursive: true, force: true }));
  const foreign = waitingRunFixture(dataDir, foreignPath, { next: 'gate1' });
  writePlan(foreign);
  const forbidden = await postCore(browser, origin, 'runSnapshot', { args: [foreign.id] });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await decode(forbidden), { ok: false, error: { code: 'forbidden', message: 'Нет доступа' } });
  assert.equal((await postCoreRaw(browser, origin, 'runSnapshot', [clarify.id])).status, 400);
});

test('мост: снимок отклоняет смену ожидания и неготовый план', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const changed = waitingRunFixture(dataDir, project.path, { next: 'gate1' });
  writePlan(changed);
  const docs = await core.getChangeDocs(changed.id);
  const getChangeDocs = core.getChangeDocs.bind(core);
  core.getChangeDocs = async () => {
    core.kernel.store.save({ ...changed, waitId: 'другая-версия' });
    return docs;
  };

  const changedResponse = await postCore(browser, origin, 'runSnapshot', { args: [changed.id] });
  assert.equal(changedResponse.status, 409);
  const changedReply = await decode(changedResponse);
  assert.equal(changedReply.ok, false);
  if (!changedReply.ok) assert.equal(changedReply.error.code, 'snapshot-changed');
  assert.equal('result' in changedReply, false);
  core.getChangeDocs = getChangeDocs;

  const empty = waitingRunFixture(dataDir, project.path, { next: 'gate1' });
  const emptyResponse = await postCore(browser, origin, 'runSnapshot', { args: [empty.id] });
  assert.equal(emptyResponse.status, 409);
  const emptyReply = await decode(emptyResponse);
  assert.equal(emptyReply.ok, false);
  if (!emptyReply.ok) assert.equal(emptyReply.error.code, 'snapshot-changed');
});

test('мост: исчезнувший во снимке прогон неотличим от чужого, ошибка чтения остаётся error', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const removed = waitingRunFixture(dataDir, project.path, { next: 'gate2' });
  core.getDiff = async () => {
    core.kernel.store.forget(removed.id);
    throw new Error('Прогон исчез');
  };
  const removedResponse = await postCore(browser, origin, 'runSnapshot', { args: [removed.id] });
  assert.equal(removedResponse.status, 403);
  assert.deepEqual(await decode(removedResponse), { ok: false, error: { code: 'forbidden', message: 'Нет доступа' } });

  const broken = waitingRunFixture(dataDir, project.path, { next: 'gate2' });
  core.getDiff = async () => {
    throw new Error('Сбой чтения');
  };
  const brokenResponse = await postCore(browser, origin, 'runSnapshot', { args: [broken.id] });
  assert.equal(brokenResponse.status, 200);
  assert.deepEqual(await decode(brokenResponse), { ok: false, error: { code: 'error', message: 'Сбой чтения' } });
});

test('мост: строгий конверт отклоняет неверный requestId и команды до ядра', linux, async (t) => {
  const { origin, browser, host, project } = await fixture(t);
  let coreCalls = 0;
  let snapshotCalls = 0;
  host.callCore = async () => {
    coreCalls++;
    throw new Error('Ядро вызвано');
  };
  host.readRunSnapshot = async () => {
    snapshotCalls++;
    throw new Error('Снимок прочитан');
  };
  const requestId = crypto.randomUUID();
  const cases: { method: string; body: unknown }[] = [
    { method: 'sendChat', body: { args: ['chat', 'текст'] } },
    { method: 'checkEnvironment', body: { args: [project.path] } },
    { method: 'projectBranches', body: { args: [project.path] } },
    { method: 'sendChat', body: { args: ['chat', 'текст'], requestId: 'не-uuid' } },
    { method: 'sendChat', body: { args: ['chat', 'текст'], requestId: '018f4d62-0000-1000-8000-000000000000' } },
    { method: 'getRun', body: { args: ['run'], requestId } },
    { method: 'runSnapshot', body: { args: ['run'], requestId } },
    { method: 'sendChat', body: ['chat', 'текст'] },
    { method: 'dispatch', body: { args: [{}], requestId } },
    { method: 'dispatch', body: { args: [{ type: 'run.unknown', runId: 'run' }], requestId } },
    { method: 'dispatch', body: { args: [{ type: '__proto__', runId: 'run' }], requestId } },
  ];

  for (const { method, body } of cases) {
    assert.equal((await postCoreRaw(browser, origin, method, body)).status, 400, `${method}: ${JSON.stringify(body)}`);
  }
  assert.equal(coreCalls, 0);
  assert.equal(snapshotCalls, 0);
});

test('мост: идентификатор изменения передаётся в Host отдельно от аргументов', linux, async (t) => {
  const { origin, browser, host } = await fixture(t);
  const callCore = host.callCore.bind(host);
  let meta: { requestId?: string; expectedWaitId?: string } | undefined;
  host.callCore = async (method, args, receivedMeta) => {
    meta = receivedMeta;
    return callCore(method, args, receivedMeta);
  };
  const requestId = crypto.randomUUID();

  const response = await postCore(browser, origin, 'createChat', { args: [{}], requestId });
  assert.equal(response.status, 200);
  assert.deepEqual(meta, { requestId, expectedWaitId: undefined });
});

test('мост: решение требует показанную версию ожидания', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const run = waitingRunFixture(dataDir, project.path, { next: 'gate1' });
  core.kernel.engine.drive = async () => {};
  const withRunLock = t.mock.method(core.kernel, 'withRunLock');
  const command = { type: 'gate.approve', runId: run.id } as const;

  for (const body of [[command], { args: [command] }]) {
    const response = await postCore(browser, origin, 'dispatch', body);
    assert.equal(response.status, 409);
    const reply = await decode(response);
    assert.equal(reply.ok, false);
    if (!reply.ok) assert.equal(reply.error.code, 'wait-conflict');
  }
  assert.equal(withRunLock.mock.callCount(), 0);

  const stale = await postCore(browser, origin, 'dispatch', decisionBody(command, 'старая-версия'));
  assert.equal(stale.status, 409);
  const staleReply = await decode(stale);
  assert.equal(staleReply.ok, false);
  if (!staleReply.ok) assert.equal(staleReply.error.code, 'wait-conflict');
  assert.equal((await postCore(browser, origin, 'dispatch', { args: [command], expectedWaitId: 42 })).status, 400);
  assert.equal((await postCore(browser, origin, 'dispatch', { ...decisionBody(command, run.waitId!), extra: true })).status, 400);
  assert.equal((await postCore(browser, origin, 'getRun', { args: [run.id], expectedWaitId: run.waitId })).status, 400);
  assert.equal((await core.getRun(run.id))?.gates.length, 0);

  const acceptedBody = { ...decisionBody(command, run.waitId!), requestId: crypto.randomUUID() };
  const accepted = await postCore(browser, origin, 'dispatch', acceptedBody);
  assert.equal(accepted.status, 200);
  const acceptedReply = await decode(accepted);
  assert.deepEqual(acceptedReply, { ok: true, result: { runId: run.id } });
  const decided = await core.getRun(run.id);
  assert.ok(decided);
  core.kernel.store.save({ ...decided, waitId: 'следующее-ожидание' });

  const repeated = await postCore(browser, origin, 'dispatch', acceptedBody);
  assert.equal(repeated.status, 200);
  assert.deepEqual(await decode(repeated), acceptedReply);
  assert.equal(decided.gates.length, 1);
  assert.equal((await core.getRun(run.id))?.gates.length, 1);
});

test('мост: два одновременных решения одной версии применяются один раз', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const run = waitingRunFixture(dataDir, project.path, { next: 'gate1' });
  core.kernel.engine.drive = async () => {};
  const command = { type: 'gate.approve', runId: run.id } as const;

  const responses = await Promise.all([
    postCore(browser, origin, 'dispatch', decisionBody(command, run.waitId!)),
    postCore(browser, origin, 'dispatch', decisionBody(command, run.waitId!)),
  ]);
  assert.deepEqual(responses.map((response) => response.status).sort(), [200, 409]);
  const replies = await Promise.all(responses.map(decode));
  assert.equal(replies.filter((reply) => reply.ok).length, 1);
  const conflict = replies.find((reply) => !reply.ok);
  assert.ok(conflict && !conflict.ok);
  assert.equal(conflict.error.code, 'wait-conflict');
  assert.equal((await core.getRun(run.id))?.gates.length, 1);
});

test('мост: недопустимое решение не меняет прогон', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const rejected = waitingRunFixture(dataDir, project.path, { next: 'gate1' });
  const cancelled = waitingRunFixture(dataDir, project.path, { next: 'gate2' });
  const beforeRejected = await core.getRun(rejected.id);
  const beforeCancelled = await core.getRun(cancelled.id);

  const blank = await postCore(
    browser,
    origin,
    'dispatch',
    decisionBody({ type: 'gate.reject', runId: rejected.id, comment: '   ' }, rejected.waitId!),
  );
  assert.equal(blank.status, 400);
  const blankReply = await decode(blank);
  assert.equal(blankReply.ok, false);
  if (!blankReply.ok) assert.equal(blankReply.error.code, 'invalid');

  const wrongGate = await postCore(
    browser,
    origin,
    'dispatch',
    decisionBody({ type: 'gate.cancel', runId: cancelled.id }, cancelled.waitId!),
  );
  assert.equal(wrongGate.status, 400);
  const wrongGateReply = await decode(wrongGate);
  assert.equal(wrongGateReply.ok, false);
  if (!wrongGateReply.ok) assert.equal(wrongGateReply.error.code, 'invalid');
  assert.deepEqual(await core.getRun(rejected.id), beforeRejected);
  assert.deepEqual(await core.getRun(cancelled.id), beforeCancelled);
});

test('мост: построчные замечания и частичные ответы сохраняют семантику ядра', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  core.kernel.engine.drive = async () => {};
  const rejected = waitingRunFixture(dataDir, project.path, { next: 'gate1' });
  const fixed = waitingRunFixture(dataDir, project.path, { next: 'gate2' });
  const answered = waitingRunFixture(dataDir, project.path, {
    next: 'gate0',
    clarify: { questions: [{ q: 'Первый вопрос' }, { q: 'Второй вопрос' }] },
  });
  const lineComments = [{ file: 'src/a.ts', line: 1, text: 'Поправить строку' }];

  const rejectResponse = await postCore(
    browser,
    origin,
    'dispatch',
    decisionBody({ type: 'gate.reject', runId: rejected.id, comment: '', lineComments }, rejected.waitId!),
  );
  assert.equal(rejectResponse.status, 200);
  assert.deepEqual((await core.getRun(rejected.id))?.gates[0]?.lineComments, lineComments);

  const fixResponse = await postCore(
    browser,
    origin,
    'dispatch',
    decisionBody({ type: 'gate.fix', runId: fixed.id, comment: '', lineComments }, fixed.waitId!),
  );
  assert.equal(fixResponse.status, 200);
  assert.deepEqual((await core.getRun(fixed.id))?.gates[0]?.lineComments, lineComments);
  assert.equal((await core.getRun(fixed.id))?.quickFix, true);

  const answerResponse = await postCore(
    browser,
    origin,
    'dispatch',
    decisionBody(
      {
        type: 'gate.answer',
        runId: answered.id,
        answers: [
          { q: 'Первый вопрос', a: 'Первый ответ' },
          { q: 'Второй вопрос', a: '' },
        ],
      },
      answered.waitId!,
    ),
  );
  assert.equal(answerResponse.status, 200);
  assert.deepEqual((await core.getRun(answered.id))?.clarify?.answers, [{ q: 'Первый вопрос', a: 'Первый ответ' }]);
});

test('мост: остановка ожидающего плана меняет версию и отклоняет запоздалое решение', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const run = waitingRunFixture(dataDir, project.path, { next: 'gate1' });

  const stopped = await postCore(browser, origin, 'dispatch', [{ type: 'run.stop', runId: run.id }]);
  assert.equal(stopped.status, 200);
  assert.deepEqual(await decode(stopped), { ok: true, result: { runId: run.id } });
  const current = await core.getRun(run.id);
  assert.equal(current?.status, 'stopped');
  assert.equal(current?.stop?.reason, 'user_stop');
  assert.ok(current?.waitId);
  assert.notEqual(current?.waitId, run.waitId);

  const stale = await postCore(browser, origin, 'dispatch', decisionBody({ type: 'gate.approve', runId: run.id }, run.waitId!));
  assert.equal(stale.status, 409);
  const staleReply = await decode(stale);
  assert.equal(staleReply.ok, false);
  if (!staleReply.ok) assert.equal(staleReply.error.code, 'wait-conflict');
  assert.equal((await core.getRun(run.id))?.status, 'stopped');
  assert.equal((await core.getRun(run.id))?.stop?.reason, 'user_stop');
  assert.equal((await core.getRun(run.id))?.gates.length, 0);
});

interface SseEvent {
  id: string;
  event: string;
  data: CoreEvent | Record<string, never>;
}

class SseClient {
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private decoder = new TextDecoder();
  private buffer = '';

  constructor(response: Response) {
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type') ?? '', /text\/event-stream/);
    assert.ok(response.body);
    this.reader = response.body.getReader();
  }

  async next(timeoutMs = 2_000): Promise<SseEvent> {
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        this.readEvent(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Событие SSE не пришло')), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async readEvent(): Promise<SseEvent> {
    for (;;) {
      const end = this.buffer.indexOf('\n\n');
      if (end !== -1) {
        const block = this.buffer.slice(0, end);
        this.buffer = this.buffer.slice(end + 2);
        if (block.startsWith(':')) continue;
        const lines = block.split('\n');
        const data = lines
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n');
        return {
          id: lines.find((line) => line.startsWith('id: '))?.slice(4) ?? '',
          event: lines.find((line) => line.startsWith('event: '))?.slice(7) ?? 'message',
          data: JSON.parse(data) as CoreEvent,
        };
      }
      const chunk = await this.reader.read();
      if (chunk.done) throw new Error('Поток SSE закрылся до события');
      this.buffer += this.decoder.decode(chunk.value, { stream: true });
    }
  }

  async closed(): Promise<void> {
    for (;;) {
      const chunk = await this.reader.read();
      if (chunk.done) return;
    }
  }

  async close(): Promise<void> {
    await this.reader.cancel();
  }
}

async function openEvents(browser: Browser, origin: string, lastEventId?: string, headers: HeadersInit = {}): Promise<Response> {
  return browser.request(origin, '/api/events', {
    headers: { ...headers, ...(lastEventId === undefined ? {} : { 'Last-Event-ID': lastEventId }) },
  });
}

test('мост: без сессии все маршруты отвечают 401 и не вызывают ядро', linux, async (t) => {
  const { origin, core } = await fixture(t);
  let calls = 0;
  core.getRun = async (id) => {
    calls++;
    return { id } as never;
  };
  const anonymous = new Browser();

  assert.equal((await anonymous.request(origin, '/api/settings')).status, 401);
  assert.equal((await anonymous.request(origin, '/api/events')).status, 401);
  assert.equal((await postCore(anonymous, origin, 'getRun', ['missing'])).status, 401);
  assert.equal(calls, 0);
});

test('мост: вызов ядра, одинаковый forbidden, неизвестные методы и ошибки запроса', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const own = waitingRunFixture(dataDir, project.path, { id: 'own-run', next: 'gate1' });
  const foreignPath = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-foreign-'));
  t.after(() => fs.rmSync(foreignPath, { recursive: true, force: true }));
  const foreign = waitingRunFixture(dataDir, foreignPath, { id: 'foreign-run', next: 'gate1' });
  let calls = 0;
  const getRun = core.getRun.bind(core);
  core.getRun = async (id) => {
    calls++;
    return getRun(id);
  };

  const ownReply = await postCore(browser, origin, 'getRun', [own.id]);
  assert.equal(ownReply.status, 200);
  const ownBody = await decode(ownReply);
  assert.equal(ownBody.ok, true);
  assert.equal(ownBody.ok && (ownBody.result as { id: string }).id, own.id);

  const foreignReply = await postCore(browser, origin, 'getRun', [foreign.id]);
  const missingReply = await postCore(browser, origin, 'getRun', ['missing']);
  assert.equal(foreignReply.status, 403);
  assert.equal(missingReply.status, 403);
  assert.deepEqual(await decode(foreignReply), await decode(missingReply));
  assert.deepEqual(await postCore(browser, origin, 'getRun', [foreign.id]).then(decode), {
    ok: false,
    error: { code: 'forbidden', message: 'Нет доступа' },
  });
  assert.equal(calls, 1);

  assert.equal((await postCore(browser, origin, '__proto__')).status, 404);
  assert.equal((await postCore(browser, origin, 'constructor')).status, 404);
  assert.equal((await postCore(browser, origin, 'getRun', { id: own.id })).status, 400);
  const malformed = await browser.request(origin, '/api/core/getRun', {
    method: 'POST',
    body: 'не devalue',
  });
  assert.equal(malformed.status, 400);
  assert.equal((await postCore(browser, origin, 'getRun', [own.id], { Origin: 'https://foreign.example' })).status, 403);
  assert.equal(calls, 1);
});

test('мост: проект внутри worktrees читается без записи прогона', linux, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-data-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const projectPath = path.join(dataDir, 'worktrees', 'saved-project');
  fs.mkdirSync(projectPath, { recursive: true });
  fs.writeFileSync(path.join(projectPath, 'visible.txt'), 'файл проекта');
  const { host, close } = await startTestHost({ dataDir, project: { path: projectPath } });
  t.after(close);

  for (const root of [projectPath, projectPath + path.sep]) {
    const listed = await host.callCore('listChatFiles', [root]);
    assert.equal(listed.status, 200);
    assert.ok(listed.reply.ok && (listed.reply.result as string[]).includes('visible.txt'));
    const read = await host.callCore('readChatFile', [root, 'visible.txt']);
    assert.equal(read.status, 200);
    assert.equal(read.reply.ok && (read.reply.result as { text: string }).text, 'файл проекта');
  }
  const link = path.join(dataDir, 'worktrees', 'project-link');
  fs.symlinkSync(projectPath, link, 'dir');
  for (const root of [link, link + path.sep]) {
    for (const method of ['listChatFiles', 'readChatFile'] as const) {
      const args = method === 'listChatFiles' ? [root] : [root, 'visible.txt'];
      assert.equal((await host.callCore(method, args)).status, 403);
    }
  }
});

test('мост: файлы worktree читаются без расширения проектного допуска', linux, async (t) => {
  const { host, core, dataDir, project } = await fixture(t);
  const worktree = path.join(dataDir, 'worktrees', 'project-files');
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, 'visible.txt'), 'содержимое worktree');
  fs.writeFileSync(path.join(dataDir, 'secret.txt'), 'секрет');
  fs.symlinkSync(path.join(dataDir, 'secret.txt'), path.join(worktree, 'outside.txt'));
  const run = waitingRunFixture(dataDir, project.path, { id: 'files-run', next: 'gate1', worktreePath: worktree });
  const readFileSync = t.mock.method(fs, 'readFileSync');
  const indexReads = () => readFileSync.mock.calls.filter((call) => call.arguments[0] === path.join(dataDir, 'runs.json')).length;
  let coreCalls = 0;
  const listChatFiles = core.listChatFiles.bind(core);
  const readChatFile = core.readChatFile.bind(core);
  core.listChatFiles = async (root) => {
    coreCalls++;
    return listChatFiles(root);
  };
  core.readChatFile = async (root, rel) => {
    coreCalls++;
    return readChatFile(root, rel);
  };

  const listed = await host.callCore('listChatFiles', [worktree]);
  assert.equal(listed.status, 200);
  assert.equal(listed.reply.ok, true);
  assert.ok(listed.reply.ok && (listed.reply.result as string[]).includes('visible.txt'));
  assert.equal(indexReads(), 2);
  const read = await host.callCore('readChatFile', [worktree, 'visible.txt']);
  assert.equal(read.status, 200);
  assert.deepEqual(read.reply.ok && (read.reply.result as { text: string }).text, 'содержимое worktree');
  assert.equal(indexReads(), 3);
  assert.equal(coreCalls, 2);

  const projectFiles = await host.callCore('listChatFiles', [project.path]);
  assert.equal(projectFiles.status, 200);
  assert.ok(projectFiles.reply.ok && (projectFiles.reply.result as string[]).includes('package.json'));
  const missing = await host.callCore('readChatFile', [worktree, 'missing.txt']);
  assert.equal(missing.status, 200);
  assert.equal(missing.reply.ok, false);
  assert.equal(!missing.reply.ok && missing.reply.error.code, 'error');

  for (const rel of ['../secret.txt', 'outside.txt', path.join(dataDir, 'secret.txt')]) {
    const denied = await host.callCore('readChatFile', [worktree, rel]);
    assert.equal(denied.status, 403);
    assert.deepEqual(denied.reply, { ok: false, error: { code: 'forbidden', message: 'Нет доступа' } });
  }
  assert.equal(coreCalls, 4);
  const withRequestId = await host.callCore('readChatFile', [worktree, 'visible.txt'], { requestId: crypto.randomUUID() });
  assert.equal(withRequestId.status, 400);
  assert.equal(coreCalls, 4);
  const otherMethod = await host.callCore('getProjectConfig', [worktree]);
  assert.equal(otherMethod.status, 403);
  assert.equal(coreCalls, 4);

  core.kernel.store.forget(run.id);
  for (const method of ['listChatFiles', 'readChatFile'] as const) {
    const args = method === 'listChatFiles' ? [worktree] : [worktree, 'visible.txt'];
    const denied = await host.callCore(method, args);
    assert.equal(denied.status, 403);
  }
  assert.equal(coreCalls, 4);
});

test('мост: список worktree проверяет свежую запись и тождественность каталога перед ответом', linux, async (t) => {
  const { host, core, dataDir, project } = await fixture(t);
  const worktree = path.join(dataDir, 'worktrees', 'changing-files');
  fs.mkdirSync(worktree, { recursive: true });
  fs.writeFileSync(path.join(worktree, 'file.txt'), 'первый');
  let run = waitingRunFixture(dataDir, project.path, { id: 'changing-files', next: 'gate1', worktreePath: worktree });
  const listChatFiles = core.listChatFiles.bind(core);
  let entered!: () => void;
  let release!: () => void;
  let holding = false;
  core.listChatFiles = async (root) => {
    if (holding) {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
    }
    return listChatFiles(root);
  };

  holding = true;
  let enteredCall = new Promise<void>((resolve) => (entered = resolve));
  let pending = host.callCore('listChatFiles', [worktree]);
  await enteredCall;
  core.kernel.store.forget(run.id);
  release();
  assert.equal((await pending).status, 403);

  run = waitingRunFixture(dataDir, project.path, { id: run.id, next: 'gate1', worktreePath: worktree });
  holding = true;
  enteredCall = new Promise<void>((resolve) => (entered = resolve));
  pending = host.callCore('listChatFiles', [worktree]);
  await enteredCall;
  const previous = `${worktree}-previous`;
  fs.renameSync(worktree, previous);
  t.after(() => fs.rmSync(previous, { recursive: true, force: true }));
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, 'file.txt'), 'второй');
  release();
  assert.equal((await pending).status, 403);
  assert.ok(core.kernel.store.load(run.id));
});

test('мост: общая папка фильтрует ссылки, а внутренний openspec остаётся читаемым', linux, async (t) => {
  const { host, core, dataDir, project } = await fixture(t);
  const shared = path.join(dataDir, 'worktrees', 'shared-files');
  const main = path.join(shared, 'main');
  fs.mkdirSync(path.join(main, 'openspec'), { recursive: true });
  fs.writeFileSync(path.join(shared, 'shared.txt'), 'общий файл');
  fs.writeFileSync(path.join(main, 'main.txt'), 'основной репозиторий');
  fs.writeFileSync(path.join(main, 'openspec', 'internal.txt'), 'внутренняя ссылка');
  fs.symlinkSync(path.join('main', 'openspec'), path.join(shared, 'openspec'));
  fs.symlinkSync(path.join(dataDir, 'secret.txt'), path.join(shared, 'outside.txt'));
  fs.writeFileSync(path.join(dataDir, 'secret.txt'), 'секрет');
  const run = waitingRunFixture(dataDir, project.path, {
    id: 'shared-run',
    next: 'gate1',
    worktreePath: main,
    root: { path: project.path, dir: shared, main: 'main' },
  });

  const listed = await host.callCore('listChatFiles', [shared]);
  assert.equal(listed.status, 200);
  assert.ok(listed.reply.ok && (listed.reply.result as string[]).includes('shared.txt'));
  assert.ok(listed.reply.ok && (listed.reply.result as string[]).includes('main/main.txt'));
  const internal = await host.callCore('readChatFile', [shared, 'openspec/internal.txt']);
  assert.equal(internal.status, 200);
  assert.equal(internal.reply.ok && (internal.reply.result as { text: string }).text, 'внутренняя ссылка');
  const outside = await host.callCore('readChatFile', [shared, 'outside.txt']);
  assert.equal(outside.status, 403);

  const listChatFiles = core.listChatFiles.bind(core);
  core.listChatFiles = async (root) => {
    if (root !== shared) return listChatFiles(root);
    return ['shared.txt', 'openspec/internal.txt', 'outside.txt', 'missing.txt', '../secret.txt', path.join(dataDir, 'secret.txt')];
  };
  const filtered = await host.callCore('listChatFiles', [shared]);
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.reply.ok && filtered.reply.result, ['shared.txt', 'openspec/internal.txt']);

  core.listChatFiles = listChatFiles;
  fs.rmSync(shared, { recursive: true, force: true });
  fs.symlinkSync(project.path, shared, 'dir');
  let calls = 0;
  core.listChatFiles = async (root) => {
    calls++;
    return listChatFiles(root);
  };
  for (const method of ['listChatFiles', 'readChatFile'] as const) {
    const args = method === 'listChatFiles' ? [shared] : [shared, 'shared.txt'];
    const replaced = await host.callCore(method, args);
    assert.equal(replaced.status, 403);
  }
  assert.equal(calls, 0);
  assert.ok(core.kernel.store.load(run.id));
});

test('мост: тело больше 32 МиБ отклоняется до разбора', linux, async (t) => {
  const { origin, browser } = await fixture(t);
  const response = await browser.request(origin, '/api/core/getRun', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: ' '.repeat(32 * 1024 * 1024 + 1),
  });
  assert.equal(response.status, 413);
});

test('мост: sendChat сохраняет байты Uint8Array', linux, async (t) => {
  const { origin, browser, core, project } = await fixture(t);
  const chat = await core.createChat({ projectPath: project.path });
  let received: Uint8Array | undefined;
  core.sendChat = async (_id, _text, files) => {
    received = files?.[0]?.data;
  };

  const response = await postCore(browser, origin, 'sendChat', [
    chat.id,
    'Байты',
    [{ name: 'raw.bin', data: new Uint8Array([0, 255, 7]) }],
  ]);
  assert.equal(response.status, 200);
  assert.deepEqual(await decode(response), { ok: true, result: undefined });
  assert.ok(received instanceof Uint8Array);
  assert.deepEqual([...received], [0, 255, 7]);
});

test('поток: чат без проекта получает busy и завершённый ответ агента', { ...linux, timeout: 10_000 }, async (t) => {
  let release!: () => void;
  const answer = new Promise<void>((resolve) => (release = resolve));
  const { origin, browser } = await fixture(t, {
    runners: {
      claude: async () => {
        await answer;
        return { ok: true, text: 'Готовый ответ', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } };
      },
    },
  });
  const created = await decode(await postCore(browser, origin, 'createChat', [{}]));
  assert.ok(created.ok);
  const chat = created.result as ChatFile;
  const stream = new SseClient(await openEvents(browser, origin));
  const nextUpdate = async (done: (event: Extract<CoreEvent, { type: 'chat.updated' }>) => boolean) => {
    for (;;) {
      const event = await stream.next();
      if (event.data.type === 'chat.updated' && event.data.chat.id === chat.id && done(event.data)) return event.data;
    }
  };

  try {
    const sent = await decode(await postCore(browser, origin, 'sendChat', [chat.id, 'Вопрос без проекта']));
    assert.ok(sent.ok);
    const busy = await nextUpdate((event) => event.busy);
    assert.equal(busy.chat.projectPath, undefined);

    release();
    const finished = await nextUpdate(
      (event) =>
        !event.busy &&
        event.chat.messages.some((message) => message.role === 'assistant' && !message.pending && message.text === 'Готовый ответ'),
    );
    assert.equal(finished.busy, false);
  } finally {
    release();
    await stream.close();
  }
});

test('мост: настройки не содержат apiKey и окружение агентов', linux, async (t) => {
  const settings = {
    toolPaths: {},
    proxy: { baseUrl: 'https://proxy.example', codexBaseUrl: 'https://codex.example', apiKey: 'proxy-secret-123' },
    models: { planner: '', executor: '', reviewer: '' },
    agents: { planner: 'claude' as const, executor: 'claude' as const, reviewer: 'claude' as const },
    enabledAgents: ['claude' as const],
    agentTimeoutMin: 5,
    testTimeoutMin: 2,
    maxParallel: 2,
    claudeAuth: 'env' as const,
    userConfig: false,
  };
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-settings-key-'));
  t.after(() => fs.rmSync(keyDir, { recursive: true, force: true }));
  const settingsKeyFile = path.join(keyDir, 'key');
  fs.writeFileSync(settingsKeyFile, Buffer.alloc(32, 9), { mode: 0o600 });
  const { origin, browser, host } = await fixture(t, { settings, settingsKeyFile });
  const response = await browser.request(origin, '/api/settings');
  const text = await response.text();
  assert.equal(response.status, 200);
  assert.doesNotMatch(text, /proxy-secret-123|apiKey|agentEnv/);
  assert.deepEqual(JSON.parse(text).proxy, {
    baseUrl: 'https://proxy.example',
    codexBaseUrl: 'https://codex.example',
    hasKey: true,
    enabled: true,
  });
  assert.equal(JSON.parse(text).claudeAuth, 'env');
  assert.equal(JSON.parse(text).unreadable, false);

  const internal = host.settings!.applyPatch({ maxParallel: 6 });
  assert.equal(internal.proxy.enabled, true);
  assert.equal(internal.unreadable, false);
  const updatedResponse = await browser.request(origin, '/api/settings');
  const updatedText = await updatedResponse.text();
  const updated = JSON.parse(updatedText) as Record<string, unknown>;
  assert.equal(updated.maxParallel, 6);
  assert.deepEqual(updated.proxy, { baseUrl: 'https://proxy.example', codexBaseUrl: 'https://codex.example', hasKey: true, enabled: true });
  assert.equal(updated.unreadable, false);
  assert.doesNotMatch(updatedText, /proxy-secret-123|apiKey|agentEnv/);
});

function makeSettingsKey(t: TestContext): string {
  const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-settings-key-'));
  t.after(() => fs.rmSync(keyDir, { recursive: true, force: true }));
  const settingsKeyFile = path.join(keyDir, 'key');
  fs.writeFileSync(settingsKeyFile, Buffer.alloc(32, 9), { mode: 0o600 });
  return settingsKeyFile;
}

async function readPublicSettings(browser: Browser, origin: string): Promise<Record<string, unknown>> {
  const response = await browser.request(origin, '/api/settings');
  assert.equal(response.status, 200);
  return JSON.parse(await response.text()) as Record<string, unknown>;
}

test('мост: операции настроек проверяют конверт, сессию и Origin', linux, async (t) => {
  const settingsKeyFile = makeSettingsKey(t);
  const { origin, browser, host, dataDir } = await fixture(t, { settingsKeyFile });
  const available = await postCoreRaw(browser, origin, 'settingsEncryptionAvailable', { args: [] });
  assert.equal(available.status, 200);
  assert.deepEqual(await decode(available), { ok: true, result: true });
  assert.deepEqual(fs.readdirSync(path.join(dataDir, 'server', 'calls')), []);

  const requestId = crypto.randomUUID();
  const saved = await postCoreRaw(browser, origin, 'settingsSet', { args: [{ maxParallel: 6 }], requestId });
  assert.equal(saved.status, 200);
  const savedReply = await decode(saved);
  assert.equal(savedReply.ok, true);
  if (savedReply.ok) {
    const result = savedReply.result as Record<string, unknown>;
    assert.equal(result.maxParallel, 6);
    assert.deepEqual(result.proxy, { baseUrl: '', codexBaseUrl: '', hasKey: false, enabled: false });
    assert.equal(result.unreadable, false);
  }
  assert.deepEqual(await decode(await postCoreRaw(browser, origin, 'settingsSet', { args: [{ maxParallel: 6 }], requestId })), savedReply);

  for (const body of [
    { args: [{ maxParallel: 3 }] },
    { args: [{ maxParallel: 3 }], requestId: 'не-uuid' },
    { args: [{ maxParallel: 3 }], requestId: crypto.randomUUID(), expectedWaitId: 'w1' },
  ]) {
    assert.equal((await postCoreRaw(browser, origin, 'settingsSet', body)).status, 400);
  }
  assert.equal((await postCoreRaw(browser, origin, 'settingsEncryptionAvailable', { args: [], expectedWaitId: 'w1' })).status, 400);
  assert.equal(
    (await postCoreRaw(browser, origin, 'settingsEncryptionAvailable', { args: [], requestId: crypto.randomUUID() })).status,
    400,
  );
  assert.equal((await postCoreRaw(browser, origin, 'settingsSet', { args: [], requestId: crypto.randomUUID() })).status, 400);
  assert.equal(
    (
      await postCoreRaw(
        browser,
        origin,
        'settingsSet',
        { args: [{ maxParallel: 3 }], requestId: crypto.randomUUID() },
        { Origin: 'https://foreign.example' },
      )
    ).status,
    403,
  );
  assert.equal(
    (await postCoreRaw(new Browser(), origin, 'settingsSet', { args: [{ maxParallel: 3 }], requestId: crypto.randomUUID() })).status,
    401,
  );

  for (const requestIdValue of [undefined, 'не-uuid']) {
    const direct = await host.callCore('settingsSet', [{ maxParallel: 3 }], { requestId: requestIdValue });
    assert.equal(direct.status, 400);
    assert.deepEqual(direct.reply, { ok: false, error: { code: 'invalid', message: 'Некорректный идентификатор запроса' } });
  }
  assert.equal((await readPublicSettings(browser, origin)).maxParallel, 6);
});

test('мост: неверные настройки отклоняются до pending и не меняют снимок', linux, async (t) => {
  const settingsKeyFile = makeSettingsKey(t);
  const { origin, browser, dataDir } = await fixture(t, { settingsKeyFile });
  const patches: unknown[] = [
    null,
    { windowGlass: true },
    { notify: true },
    { sound: true },
    { diagnostics: true },
    { proxy: { baseUrl: 'https://proxy.example' } },
    { account: null },
    { agentEnv: { ANTHROPIC_API_KEY: 'secret' } },
  ];
  for (const patch of patches) {
    const requestId = crypto.randomUUID();
    const response = await postCoreRaw(browser, origin, 'settingsSet', { args: [patch], requestId });
    assert.equal(response.status, 400);
    assert.deepEqual(await decode(response), { ok: false, error: { code: 'invalid', message: 'Некорректный патч настроек' } });
    assert.equal(fs.existsSync(path.join(dataDir, 'server', 'calls', requestId)), false);
  }
  assert.equal((await readPublicSettings(browser, origin)).maxParallel, 2);
});

test('мост: настройки повторяют исходный ответ и сериализуют независимые патчи', linux, async (t) => {
  const settingsKeyFile = makeSettingsKey(t);
  const first = await fixture(t, { settingsKeyFile });
  const requestId = crypto.randomUUID();
  const body = { args: [{ maxParallel: 6 }], requestId };
  const saved = await postCoreRaw(first.browser, first.origin, 'settingsSet', body);
  const savedReply = await decode(saved);
  assert.equal(saved.status, 200);

  const [parallel, timeout] = await Promise.all([
    postCoreRaw(first.browser, first.origin, 'settingsSet', { args: [{ maxParallel: 3 }], requestId: crypto.randomUUID() }),
    postCoreRaw(first.browser, first.origin, 'settingsSet', { args: [{ testTimeoutMin: 17 }], requestId: crypto.randomUUID() }),
  ]);
  assert.equal(parallel.status, 200);
  assert.equal(timeout.status, 200);
  assert.equal((await readPublicSettings(first.browser, first.origin)).maxParallel, 3);
  assert.equal((await readPublicSettings(first.browser, first.origin)).testTimeoutMin, 17);
  assert.deepEqual(await decode(await postCoreRaw(first.browser, first.origin, 'settingsSet', body)), savedReply);
  const conflict = await postCoreRaw(first.browser, first.origin, 'settingsSet', { args: [{ maxParallel: 8 }], requestId });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await decode(conflict), {
    ok: false,
    error: { code: 'request-conflict', message: 'Идентификатор запроса уже использован' },
  });

  const second = await restartFixture(t, first, { settingsKeyFile });
  assert.deepEqual(await decode(await postCoreRaw(second.browser, second.origin, 'settingsSet', body)), savedReply);
  const current = await readPublicSettings(second.browser, second.origin);
  assert.equal(current.maxParallel, 3);
  assert.equal(current.testTimeoutMin, 17);
});

test('мост: недоступный ключ настроек даёт сохранённый известный отказ без эффекта', linux, async (t) => {
  const settingsKeyFile = makeSettingsKey(t);
  const { origin, browser, dataDir } = await fixture(t, { settingsKeyFile });
  const initial = await postCoreRaw(browser, origin, 'settingsSet', { args: [{ maxParallel: 5 }], requestId: crypto.randomUUID() });
  assert.equal(initial.status, 200);
  const snapshotFile = path.join(dataDir, 'server', 'settings.enc');
  const snapshot = fs.readFileSync(snapshotFile);
  fs.rmSync(settingsKeyFile);

  assert.deepEqual(await decode(await postCoreRaw(browser, origin, 'settingsEncryptionAvailable', { args: [] })), {
    ok: true,
    result: false,
  });
  const requestId = crypto.randomUUID();
  const body = { args: [{ maxParallel: 7 }], requestId };
  const unavailable = await postCoreRaw(browser, origin, 'settingsSet', body);
  assert.equal(unavailable.status, 503);
  const failure = await decode(unavailable);
  assert.deepEqual(failure, {
    ok: false,
    error: { code: 'settings-key-unavailable', message: 'Ключ шифрования настроек недоступен' },
  });
  assert.equal(fs.readFileSync(snapshotFile).equals(snapshot), true);
  assert.equal((await readPublicSettings(browser, origin)).maxParallel, 5);
  assert.equal((await readPublicSettings(browser, origin)).unreadable, true);
  const stored = fs.readFileSync(path.join(dataDir, 'server', 'calls', requestId), 'utf8');
  assert.match(stored, /settings-key-unavailable/);
  assert.doesNotMatch(stored, /readKey|ENOENT/);

  fs.writeFileSync(settingsKeyFile, Buffer.alloc(32, 9), { mode: 0o600 });
  const repeated = await postCoreRaw(browser, origin, 'settingsSet', body);
  assert.equal(repeated.status, 503);
  assert.deepEqual(await decode(repeated), failure);
  const recovered = await postCoreRaw(browser, origin, 'settingsSet', { args: [{ maxParallel: 7 }], requestId: crypto.randomUUID() });
  assert.equal(recovered.status, 200);
  assert.equal((await readPublicSettings(browser, origin)).maxParallel, 7);
});

test('мост: закрытие настроек до эффекта оставляет pending и прежний снимок', linux, async (t) => {
  const settingsKeyFile = makeSettingsKey(t);
  const first = await fixture(t, { settingsKeyFile });
  const initial = await postCoreRaw(first.browser, first.origin, 'settingsSet', {
    args: [{ maxParallel: 5 }],
    requestId: crypto.randomUUID(),
  });
  assert.equal(initial.status, 200);
  const snapshotFile = path.join(first.dataDir, 'server', 'settings.enc');
  const snapshot = fs.readFileSync(snapshotFile);
  const applyPatch = first.host.settings!.applyPatch.bind(first.host.settings);
  let entered = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  first.host.settings!.applyPatch = (async (value: unknown) => {
    entered();
    await gate;
    return applyPatch(value);
  }) as unknown as typeof applyPatch;
  const requestId = crypto.randomUUID();
  const body = { args: [{ maxParallel: 7 }], requestId };
  const responsePromise = postCoreRaw(first.browser, first.origin, 'settingsSet', body);
  await started;
  const closing = first.host.close();
  release();
  const response = await responsePromise;
  assert.equal(response.status, 503);
  await closing;
  assert.equal(fs.readFileSync(snapshotFile).equals(snapshot), true);
  const { openCallLedger } = await import('./server/call-ledger.js');
  assert.equal((await openCallLedger(first.dataDir).read(requestId))?.state, 'pending');

  const second = await restartFixture(t, first, { settingsKeyFile });
  const repeated = await postCoreRaw(second.browser, second.origin, 'settingsSet', body);
  assert.equal(repeated.status, 409);
  assert.deepEqual(await decode(repeated), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal((await readPublicSettings(second.browser, second.origin)).maxParallel, 5);
});

test('мост: закрытие после снимка настроек ждёт done и сохраняет ответ', linux, async (t) => {
  const settingsKeyFile = makeSettingsKey(t);
  const first = await fixture(t, { settingsKeyFile });
  const applyPatch = first.host.settings!.applyPatch.bind(first.host.settings);
  let applied = () => {};
  let release = () => {};
  const snapshotWritten = new Promise<void>((resolve) => (applied = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  const requestId = crypto.randomUUID();
  first.host.settings!.applyPatch = (async (value: unknown) => {
    const result = applyPatch(value);
    const { openCallLedger } = await import('./server/call-ledger.js');
    assert.equal((await openCallLedger(first.dataDir).read(requestId))?.state, 'pending');
    applied();
    await gate;
    return result;
  }) as unknown as typeof applyPatch;
  const body = { args: [{ maxParallel: 7 }], requestId };
  const responsePromise = postCoreRaw(first.browser, first.origin, 'settingsSet', body);
  await snapshotWritten;
  const closing = first.host.close();
  release();
  const response = await responsePromise;
  assert.equal(response.status, 200);
  const reply = await decode(response);
  await closing;
  const { openCallLedger } = await import('./server/call-ledger.js');
  assert.equal((await openCallLedger(first.dataDir).read(requestId))?.state, 'done');

  const second = await restartFixture(t, first, { settingsKeyFile });
  assert.deepEqual(await decode(await postCoreRaw(second.browser, second.origin, 'settingsSet', body)), reply);
  assert.equal((await readPublicSettings(second.browser, second.origin)).maxParallel, 7);
});

test('мост: отказ done после снимка настроек запрещает повторную запись', linux, async (t) => {
  const settingsKeyFile = makeSettingsKey(t);
  const first = await fixture(t, { settingsKeyFile });
  const initial = await postCoreRaw(first.browser, first.origin, 'settingsSet', {
    args: [{ maxParallel: 5 }],
    requestId: crypto.randomUUID(),
  });
  assert.equal(initial.status, 200);
  const requestId = crypto.randomUUID();
  const body = { args: [{ maxParallel: 7 }], requestId };
  const rename = fs.promises.rename.bind(fs.promises);
  let failed = false;
  fs.promises.rename = async (oldPath, newPath) => {
    const temporary = String(oldPath);
    if (!failed && path.basename(temporary).startsWith(requestId) && fs.readFileSync(temporary, 'utf8').includes('"done"')) {
      failed = true;
      throw new Error('Сбой записи исхода с секретом');
    }
    return rename(oldPath, newPath);
  };
  t.after(() => {
    fs.promises.rename = rename;
  });
  const response = await postCoreRaw(first.browser, first.origin, 'settingsSet', body);
  assert.equal(response.status, 409);
  assert.equal(failed, true);
  fs.promises.rename = rename;
  const snapshotFile = path.join(first.dataDir, 'server', 'settings.enc');
  const snapshot = fs.readFileSync(snapshotFile);
  const { openCallLedger } = await import('./server/call-ledger.js');
  assert.equal((await openCallLedger(first.dataDir).read(requestId))?.state, 'pending');

  const second = await restartFixture(t, first, { settingsKeyFile });
  const repeated = await postCoreRaw(second.browser, second.origin, 'settingsSet', body);
  assert.equal(repeated.status, 409);
  assert.deepEqual(await decode(repeated), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal(fs.readFileSync(snapshotFile).equals(snapshot), true);
  assert.equal((await readPublicSettings(second.browser, second.origin)).maxParallel, 7);
});

test('мост: выдача HTML-журнала редактирует секрет, сохранённый ядром', linux, async (t) => {
  const secret = 'agent-log-secret-123';
  const { origin, browser, core, dataDir, project } = await fixture(t, {
    agentEnv: { ...process.env, ANTHROPIC_API_KEY: secret },
  });
  const run = waitingRunFixture(dataDir, project.path, { id: 'own-run', next: 'gate1' });
  core.kernel.log(run, `Секретная строка ${secret}\n`);
  const stored = await core.getLog(run.id);
  assert.match(stored, new RegExp(secret));
  const bridgeReply = await postCore(browser, origin, 'getLog', [run.id]);
  assert.doesNotMatch(await bridgeReply.text(), new RegExp(secret));
  const page = await browser.request(origin, `/legacy/runs/${run.id}/log`);
  const html = await page.text();
  assert.equal(page.status, 200);
  assert.doesNotMatch(html, new RegExp(secret));
  assert.match(html, /Секретная строка \*\*\*/);
});

test('мост: секреты редактируются в результате, ошибке и событии', linux, async (t) => {
  const agentSecret = 'agent-secret-12345';
  const { origin, browser, core, dataDir, project } = await fixture(t, {
    agentEnv: { ...process.env, ANTHROPIC_API_KEY: agentSecret },
  });
  const run = waitingRunFixture(dataDir, project.path, { id: 'own-run', next: 'gate1' });
  core.testConnection = async () => [{ agent: 'claude', ok: false, model: '', durationMs: 1, error: `Ключ: ${agentSecret}` }];
  const result = await postCore(browser, origin, 'testConnection');
  const resultText = await result.text();
  assert.doesNotMatch(resultText, new RegExp(agentSecret));
  assert.match(resultText, /\*\*\*/);

  core.testConnection = async () => {
    throw new Error(`Ошибка ${agentSecret}`);
  };
  const failure = await decode(await postCore(browser, origin, 'testConnection'));
  assert.deepEqual(failure, { ok: false, error: { code: 'error', message: 'Ошибка ***' } });

  const stream = new SseClient(await openEvents(browser, origin));
  core.kernel.emit({ type: 'agent.output', runId: run.id, stage: 'implement', text: `Вывод ${agentSecret}` });
  const event = await stream.next();
  assert.equal(event.event, 'agent.output');
  assert.equal(event.data.type === 'agent.output' && event.data.text, 'Вывод ***');
  await stream.close();
});

test('поток: повтор после Last-Event-ID, reset и фильтр чужих событий', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const own = waitingRunFixture(dataDir, project.path, { id: 'own-run', next: 'gate1' });
  const foreignPath = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-foreign-event-'));
  t.after(() => fs.rmSync(foreignPath, { recursive: true, force: true }));
  const foreign = waitingRunFixture(dataDir, foreignPath, { id: 'foreign-run', next: 'gate1' });
  const output = (runId: string, text: string): CoreEvent => ({ type: 'agent.output', runId, stage: 'implement', text });

  const first = new SseClient(await openEvents(browser, origin));
  core.kernel.emit(output(own.id, 'один'));
  const initial = await first.next();
  assert.match(initial.id, /^[a-f0-9]+-1$/);
  await first.close();
  core.kernel.emit(output(own.id, 'два'));
  core.kernel.emit(output(own.id, 'три'));

  const replayed = new SseClient(await openEvents(browser, origin, initial.id));
  const second = await replayed.next();
  const third = await replayed.next();
  assert.equal(second.data.type === 'agent.output' && second.data.text, 'два');
  assert.equal(third.data.type === 'agent.output' && third.data.text, 'три');
  core.kernel.emit(output(foreign.id, 'чужой'));
  core.kernel.emit(output(own.id, 'четыре'));
  const fourth = await replayed.next();
  assert.equal(fourth.data.type === 'agent.output' && fourth.data.text, 'четыре');
  await replayed.close();

  const reset = new SseClient(await openEvents(browser, origin, 'other-epoch-1'));
  assert.equal((await reset.next()).event, 'reset');
  await reset.close();
});

test('поток: Origin и Sec-Fetch-Site проверяются, отсутствие заголовков допустимо', linux, async (t) => {
  const { origin, browser } = await fixture(t);
  assert.equal((await openEvents(browser, origin, undefined, { Origin: 'https://foreign.example' })).status, 403);
  assert.equal((await openEvents(browser, origin, undefined, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  const sameOrigin = new SseClient(
    await openEvents(browser, origin, undefined, { Origin: PUBLIC_ORIGIN, 'Sec-Fetch-Site': 'same-origin' }),
  );
  await sameOrigin.close();
});

test('поток: потоки закрываются по токену сессии и все сразу', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const run = waitingRunFixture(dataDir, project.path, { id: 'own-run', next: 'gate1' });
  const secondBrowser = new Browser();
  assert.equal((await secondBrowser.login(origin)).status, 303);
  const first = new SseClient(await openEvents(browser, origin));
  const second = new SseClient(await openEvents(secondBrowser, origin));

  closeSessionStreams(browser.sessionToken);
  await first.closed();
  core.kernel.emit({ type: 'agent.output', runId: run.id, stage: 'implement', text: 'второй сессии' });
  assert.equal((await second.next()).event, 'agent.output');

  const firstAgain = new SseClient(await openEvents(browser, origin));
  closeAllStreams();
  await Promise.all([firstAgain.closed(), second.closed()]);
});

test('поток: событие сразу после закрытия не пишет в завершённый ответ', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const run = waitingRunFixture(dataDir, project.path, { id: 'own-run', next: 'gate1' });
  const output = (text: string): CoreEvent => ({ type: 'agent.output', runId: run.id, stage: 'implement', text });
  const first = new SseClient(await openEvents(browser, origin));

  closeSessionStreams(browser.sessionToken);
  core.kernel.emit(output('после закрытия сессии'));
  await first.closed();

  const second = new SseClient(await openEvents(browser, origin));
  closeAllStreams();
  core.kernel.emit(output('после общего закрытия'));
  await second.closed();
});

test('мост: close ждёт принятый вызов и отклоняет новые', linux, async (t) => {
  const { origin, browser, core, host, project } = await fixture(t);
  const chat = await core.createChat({ projectPath: project.path });
  let calls = 0;
  let markEntered = () => {};
  let release = () => {};
  const entered = new Promise<void>((resolve) => (markEntered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  core.deleteChat = async () => {
    calls++;
    markEntered();
    await gate;
  };

  const acceptedResponse = postCore(browser, origin, 'deleteChat', [chat.id]);
  await entered;
  let closed = false;
  const closing = host.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(closed, false);
  release();
  assert.equal((await acceptedResponse).status, 200);
  await closing;

  const rejected = await postCore(browser, origin, 'deleteChat', [chat.id]);
  assert.equal(rejected.status, 503);
  assert.deepEqual(await decode(rejected), {
    ok: false,
    error: { code: 'shutting-down', message: 'Служба останавливается' },
  });
  assert.equal(calls, 1);
});

test('выход: POST /logout закрывает поток своей сессии и отзывает cookie', linux, async (t) => {
  const { origin, browser } = await fixture(t);
  const stream = new SseClient(await openEvents(browser, origin));

  const response = await browser.request(origin, '/logout', { method: 'POST' });
  assert.equal(response.status, 303);
  assert.match(response.headers.get('set-cookie') ?? '', /^pf_session=; HttpOnly; Secure; SameSite=Strict; Path=\/; Max-Age=0$/);
  await stream.closed();
  assert.equal((await browser.request(origin, '/api/overview')).status, 401);
});

test('выход: POST /logout/all закрывает потоки двух сессий', linux, async (t) => {
  const { origin, browser } = await fixture(t);
  const secondBrowser = new Browser();
  assert.equal((await secondBrowser.login(origin)).status, 303);
  const first = new SseClient(await openEvents(browser, origin));
  const second = new SseClient(await openEvents(secondBrowser, origin));

  const response = await browser.request(origin, '/logout/all', { method: 'POST' });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('location'), '/login');
  await Promise.all([first.closed(), second.closed()]);
  assert.equal((await browser.request(origin, '/api/overview')).status, 401);
  assert.equal((await secondBrowser.request(origin, '/api/overview')).status, 401);
});

test('выход: POST /logout/all не закрывает потоки другого приложения', linux, async (t) => {
  const first = await fixture(t);
  const second = await fixture(t);
  const firstStream = new SseClient(await openEvents(first.browser, first.origin));
  const secondStream = new SseClient(await openEvents(second.browser, second.origin));
  const run = waitingRunFixture(second.dataDir, second.project.path, { id: 'other-app-run', next: 'gate1' });

  const response = await first.browser.request(first.origin, '/logout/all', { method: 'POST' });
  assert.equal(response.status, 303);
  await firstStream.closed();
  second.core.kernel.emit({ type: 'agent.output', runId: run.id, stage: 'implement', text: 'другого приложения' });
  assert.equal((await secondStream.next()).event, 'agent.output');
  assert.equal((await second.browser.request(second.origin, '/api/overview')).status, 200);
  await secondStream.close();
});

test('поток: закрывается по абсолютному сроку сессии после подставных часов', { ...linux, timeout: 10_000 }, async (t) => {
  const stand = await startTestHost();
  const config = configFor(t, stand.dataDir, stand.project, stand.settings);
  let now = 1_000;
  const sessions = createSessions({ secret: 'секрет владельца', ttlMs: 5_000, now: () => now });
  const origin = await listen(t, createServerApp(config, stand.host, { sessions, now: () => now }));
  t.after(stand.close);
  t.after(() => closeAllStreams());
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const stream = new SseClient(await openEvents(browser, origin));

  now += 5_000;
  t.mock.timers.tick(5_000);
  await stream.closed();
});

async function expirationRace(t: TestContext) {
  const stand = await startTestHost();
  const config = configFor(t, stand.dataDir, stand.project, stand.settings);
  let now = 0;
  let armed = false;
  let calls = 0;
  const clock = () => {
    if (armed && ++calls === 2) now = 1_000;
    return now;
  };
  const sessions = createSessions({ secret: 'секрет владельца', ttlMs: 1_000, now: clock });
  const origin = await listen(t, createServerApp(config, stand.host, { sessions, now: clock }));
  t.after(stand.close);
  t.after(() => closeAllStreams());
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  now = 999;
  armed = true;
  return { ...stand, stream: new SseClient(await openEvents(browser, origin)) };
}

test('поток: истечение между guard и expiresAt закрывает ответ', { ...linux, timeout: 10_000 }, async (t) => {
  const { stream } = await expirationRace(t);
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      stream.closed(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Поток SSE не закрылся')), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
});

test('поток: истечение между guard и expiresAt не пропускает события', { ...linux, timeout: 10_000 }, async (t) => {
  const { stream, core, dataDir, project } = await expirationRace(t);
  const run = waitingRunFixture(dataDir, project.path, { id: 'expired-run', next: 'gate1' });
  core.kernel.emit({ type: 'agent.output', runId: run.id, stage: 'implement', text: 'после истечения' });
  await assert.rejects(stream.next(), /Поток SSE закрылся до события/);
});

async function expirationReplayRace(t: TestContext, flipAt = 2): Promise<Response> {
  const stand = await startTestHost();
  const config = configFor(t, stand.dataDir, stand.project, stand.settings);
  let now = 0;
  let armed = false;
  let calls = 0;
  const clock = () => {
    if (armed && ++calls === flipAt) now = 1_000;
    return now;
  };
  const sessions = createSessions({ secret: 'секрет владельца', ttlMs: 1_000, now: clock });
  const origin = await listen(t, createServerApp(config, stand.host, { sessions, now: clock }));
  t.after(stand.close);
  t.after(() => closeAllStreams());
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  const initial = new SseClient(await openEvents(browser, origin));
  const run = waitingRunFixture(stand.dataDir, stand.project.path, { id: 'replayed-run', next: 'gate1' });
  stand.core.kernel.emit({ type: 'agent.output', runId: run.id, stage: 'implement', text: 'первое событие' });
  const event = await initial.next();
  await initial.close();
  stand.core.kernel.emit({ type: 'agent.output', runId: run.id, stage: 'implement', text: 'секретное событие' });
  now = 999;
  armed = true;
  return openEvents(browser, origin, event.id);
}

test('поток: истечение между guard и expiresAt не отдаёт replay', { ...linux, timeout: 10_000 }, async (t) => {
  const stream = new SseClient(await expirationReplayRace(t));
  await assert.rejects(stream.next(), /Поток SSE закрылся до события/);
});

test('поток: истечение с Last-Event-ID не отдаёт буферизованные события', { ...linux, timeout: 10_000 }, async (t) => {
  const response = await expirationReplayRace(t);
  assert.doesNotMatch(await response.text(), /секретное событие/);
});

test('поток: истечение после expiresAt, до отправки replay, не отдаёт буферизованные события', { ...linux, timeout: 10_000 }, async (t) => {
  const response = await expirationReplayRace(t, 3);
  assert.doesNotMatch(await response.text(), /секретное событие/);
});

test('выход: сбой записи отвечает 503, сохраняет cookie, сессию и поток', linux, async (t) => {
  const { origin, browser, core, dataDir, project } = await fixture(t);
  const run = waitingRunFixture(dataDir, project.path, { id: 'own-run', next: 'gate1' });
  const stream = new SseClient(await openEvents(browser, origin));
  const file = path.join(dataDir, 'server', 'sessions.json');
  const saved = fs.readFileSync(file);
  const cookie = browser.sessionToken;
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'nonempty'), { recursive: true });

  const another = new Browser();
  assert.equal((await another.login(origin)).status, 503);
  assert.equal(another.sessionToken, '');
  const logout = await browser.request(origin, '/logout', { method: 'POST' });
  assert.equal(logout.status, 503);
  assert.equal(logout.headers.get('set-cookie'), null);
  assert.equal(browser.sessionToken, cookie);
  const logoutAll = await browser.request(origin, '/logout/all', { method: 'POST' });
  assert.equal(logoutAll.status, 503);
  assert.equal(logoutAll.headers.get('set-cookie'), null);
  core.kernel.emit({ type: 'agent.output', runId: run.id, stage: 'implement', text: 'после сбоя' });
  assert.equal((await stream.next()).event, 'agent.output');

  fs.rmSync(file, { recursive: true });
  fs.writeFileSync(file, saved, { mode: 0o600 });
  assert.equal((await browser.request(origin, '/logout', { method: 'POST' })).status, 303);
  await stream.closed();
});

test('защита: каждый POST без собственного Origin отклоняется до ядра', linux, async (t) => {
  const { origin, browser, core } = await fixture(t);
  let calls = 0;
  core.getRun = async (id) => {
    calls++;
    throw new Error(`Неожиданный вызов ${id}`);
  };
  const routes = [
    '/login',
    '/logout',
    '/logout/all',
    '/legacy/settings/telegram/probe',
    '/legacy/projects/project/chats',
    '/legacy/chats/chat/messages',
    '/legacy/projects/project/runs',
    '/legacy/runs/run/stop',
    '/legacy/runs/run/decision',
    '/api/core/getRun',
  ];
  const origins = [undefined, 'null', 'https://foreign.example'];

  for (const route of routes) {
    for (const originHeader of origins) {
      const response = await fetch(`${origin}${route}`, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          Cookie: `pf_session=${browser.sessionToken}`,
          ...(originHeader === undefined ? {} : { Origin: originHeader }),
        },
      });
      assert.equal(response.status, 403, `${route}, Origin: ${originHeader ?? 'отсутствует'}`);
      await response.arrayBuffer();
    }
  }
  assert.equal(calls, 0);
});

test('защита: страница входа и API не кешируются', linux, async (t) => {
  const { origin, browser } = await fixture(t);
  assert.equal((await fetch(`${origin}/login`)).headers.get('cache-control'), 'no-store');
  assert.equal((await browser.request(origin, '/api/overview')).headers.get('cache-control'), 'no-store');
  assert.equal((await browser.request(origin, '/api/settings')).headers.get('cache-control'), 'no-store');
});
