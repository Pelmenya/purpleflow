import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AgyOptions } from './agents/agy.js';
import { emptyUsage, type AgentRunOptions } from './agents/common.js';
import { ShuttingDownError } from './kernel.js';
import { openCallLedger } from './server/call-ledger.js';
import { loadServerConfig } from './server/config.js';
import { createServerApp } from './server/main.js';
import {
  Browser,
  configFor,
  coreValue,
  dropFirstCoreResponse,
  listen,
  makeRepo,
  makeServerStand,
  postCore,
  postCoreRaw,
  readCore,
  serverTestsSkip,
  spawnService,
  startTestHost,
} from './server-testkit.test.js';
import { RunStore } from './store.js';
import type { ChatFile } from './types.js';

const chatTest = { skip: serverTestsSkip, timeout: 120_000 };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type ChatView = { chat: ChatFile; busy: boolean };
type Fixture = Awaited<ReturnType<typeof startTestHost>> & {
  stand: ReturnType<typeof makeServerStand>;
  origin: string;
  browser: Browser;
};

function deferred(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error('Не дождались состояния чата');
    await sleep(50);
  }
}

async function spawnChatService(stand: ReturnType<typeof makeServerStand>): Promise<Awaited<ReturnType<typeof spawnService>>> {
  const socket = net.createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const address = socket.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve, reject) => socket.close((error) => (error ? reject(error) : resolve())));
  const config = JSON.parse(fs.readFileSync(stand.configFile, 'utf8')) as { port: number };
  config.port = address.port;
  fs.writeFileSync(stand.configFile, JSON.stringify(config));
  return spawnService(stand);
}

async function callDone(dataDir: string, requestId: string) {
  const entry = await until(
    () => openCallLedger(dataDir).read(requestId),
    (value) => value?.state === 'done',
  );
  assert.equal(entry?.state, 'done');
  return entry;
}

async function hostFixture(
  t: TestContext,
  hooks?: NonNullable<Parameters<typeof createServerApp>[2]>['testHooks'],
  stand = makeServerStand(t),
  options: Pick<NonNullable<Parameters<typeof startTestHost>[0]>, 'runners'> & {
    dropFirst?: Partial<Record<string, AbortController>>;
  } = {},
): Promise<Fixture> {
  const settings = loadServerConfig(stand.configFile).settings;
  const fixture = await startTestHost({ dataDir: stand.dataDir, settings, project: stand.project, runners: options.runners });
  t.after(fixture.close);
  let handler = createServerApp(configFor(t, stand.dataDir, stand.project, settings), fixture.host, { testHooks: hooks });
  for (const [method, controller] of Object.entries(options.dropFirst ?? {})) {
    handler = dropFirstCoreResponse(handler, method, () => controller?.abort());
  }
  const origin = await listen(t, handler);
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  return { ...fixture, stand, origin, browser };
}

async function createChat(browser: Browser, origin: string, projectId = 'p1'): Promise<string> {
  const page = await browser.request(origin, `/legacy/projects/${projectId}/chats`);
  assert.equal(page.status, 200);
  const response = await browser.request(origin, `/legacy/projects/${projectId}/chats`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(),
  });
  assert.equal(response.status, 303);
  const chatId = response.headers.get('location')?.split('/').at(-1);
  assert.ok(chatId);
  return chatId;
}

function postMessage(
  browser: Browser,
  origin: string,
  chatId: string,
  submissionId: string,
  text: string,
  signal?: AbortSignal,
): Promise<Response> {
  return browser.request(origin, `/legacy/chats/${chatId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ submissionId, text }),
    signal,
  });
}

async function readApi(browser: Browser, origin: string, chatId: string): Promise<ChatView> {
  const response = await browser.request(origin, `/api/chats/${chatId}`);
  assert.equal(response.status, 200);
  return (await response.json()) as ChatView;
}

function fakeTurns(stand: ReturnType<typeof makeServerStand>): { args: string[]; prompt: string }[] {
  if (!fs.existsSync(stand.fakeLog)) return [];
  return fs
    .readFileSync(stand.fakeLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { args: string[]; prompt: string })
    .filter((entry) => entry.args.includes('-p'));
}

test('чат: закрыть клиент до ответа и продолжить с другого устройства', chatTest, async (t) => {
  const answerStarted = deferred();
  const answerGate = deferred();
  const createController = new AbortController();
  const sendController = new AbortController();
  let turns = 0;
  const fixture = await hostFixture(t, undefined, makeServerStand(t), {
    runners: {
      claude: (async () => {
        turns++;
        answerStarted.open();
        await answerGate.promise;
        return { ok: true, text: `Ответ ${turns}`, usage: emptyUsage() };
      }) as never,
    },
    dropFirst: { createChat: createController, sendChat: sendController },
  });
  const firstClient = fixture.browser;
  const createBody = {
    args: [{ projectPath: fixture.project.path, agent: 'claude', model: '', edits: false }],
    requestId: crypto.randomUUID(),
  };

  try {
    const createRejection = assert.rejects(
      postCoreRaw(firstClient, fixture.origin, 'createChat', createBody, undefined, createController.signal),
      { name: 'AbortError' },
    );
    const createdCall = await callDone(fixture.dataDir, createBody.requestId);
    await createRejection;
    assert.equal(createdCall.status, 200);
    assert.equal(createdCall.reply.ok, true);
    const chat = createdCall.reply.result as ChatFile;
    assert.ok(chat.id);

    const secondClient = new Browser();
    assert.equal((await secondClient.login(fixture.origin, `/legacy/chats/${chat.id}`)).status, 303);
    const repeatedCreate = await postCoreRaw(secondClient, fixture.origin, 'createChat', createBody);
    assert.equal(repeatedCreate.status, 200);
    assert.deepEqual(await readCore(repeatedCreate), createdCall.reply);
    const chats = await coreValue<{ id: string }[]>(secondClient, fixture.origin, 'listChats');
    assert.deepEqual(
      chats.map((item) => item.id),
      [chat.id],
    );

    const bytes = new Uint8Array([0, 255, 7, 10]);
    const sendBody = {
      args: [chat.id, '', [{ name: 'raw.bin', data: bytes }]],
      requestId: crypto.randomUUID(),
    };
    const sendRejection = assert.rejects(postCoreRaw(firstClient, fixture.origin, 'sendChat', sendBody, undefined, sendController.signal), {
      name: 'AbortError',
    });
    const sentCall = await callDone(fixture.dataDir, sendBody.requestId);
    await sendRejection;
    assert.equal(sentCall.status, 200);
    assert.deepEqual(sentCall.reply, { ok: true, result: undefined });
    await answerStarted.promise;

    const repeatedSend = await postCoreRaw(secondClient, fixture.origin, 'sendChat', sendBody);
    assert.equal(repeatedSend.status, 200);
    assert.deepEqual(await readCore(repeatedSend), sentCall.reply);
    assert.equal(turns, 1);
    const busy = await until(
      () => coreValue<ChatView | null>(secondClient, fixture.origin, 'getChat', [chat.id]),
      (view) => Boolean(view?.busy && view.chat.messages.filter((message) => message.role === 'user').length === 1),
    );
    assert.ok(busy);
    const user = busy.chat.messages.find((message) => message.role === 'user');
    assert.ok(user);
    assert.equal(user.text, '');
    assert.equal(user.attachments?.length, 1);
    const attachment = user.attachments?.[0];
    assert.ok(attachment);
    assert.deepEqual([...fs.readFileSync(attachment)], [...bytes]);
    assert.equal(fs.readdirSync(path.dirname(attachment)).length, 1);

    const busyPage = await secondClient.request(fixture.origin, `/legacy/chats/${chat.id}`);
    const busyHtml = await busyPage.text();
    assert.match(busyHtml, /<meta http-equiv="refresh" content="2">/);
    assert.match(busyHtml, /<fieldset disabled>[\s\S]*<textarea[^>]*name="text"[\s\S]*<button[^>]*type="submit"[\s\S]*<\/fieldset>/);
    assert.doesNotMatch(busyHtml, /<form[^>]*disabled/);

    answerGate.open();
    await until(
      () => coreValue<ChatView | null>(secondClient, fixture.origin, 'getChat', [chat.id]),
      (view) => Boolean(view && !view.busy && view.chat.messages.some((message) => message.role === 'assistant' && !message.pending)),
    );
    const readyPage = await secondClient.request(fixture.origin, `/legacy/chats/${chat.id}`);
    const readyHtml = await readyPage.text();
    assert.doesNotMatch(readyHtml, /http-equiv="refresh"/);
    assert.doesNotMatch(readyHtml, /<fieldset disabled/);

    const continuedResponse = await postCoreRaw(secondClient, fixture.origin, 'sendChat', {
      args: [chat.id, 'Второй вопрос'],
      requestId: crypto.randomUUID(),
    });
    assert.equal(continuedResponse.status, 200);
    assert.deepEqual(await readCore(continuedResponse), { ok: true, result: undefined });
    const continued = await until(
      () => coreValue<ChatView | null>(secondClient, fixture.origin, 'getChat', [chat.id]),
      (view) => Boolean(view && !view.busy && view.chat.messages.filter((message) => message.role === 'user').length === 2),
    );
    assert.ok(continued);
    assert.deepEqual(
      continued.chat.messages.filter((message) => message.role === 'user').map((message) => message.text),
      ['', 'Второй вопрос'],
    );
    assert.equal(continued.chat.messages.filter((message) => message.role === 'assistant' && !message.pending).length, 2);
    assert.deepEqual([...fs.readFileSync(attachment)], [...bytes]);
    assert.equal(turns, 2);
  } finally {
    answerGate.open();
  }
});

test('чат: создание и остановка службы', chatTest, async (t) => {
  const first = await hostFixture(t);
  const creating = first.host.createChat('p1');
  const closing = first.close();
  await assert.rejects(creating, (error) => error instanceof ShuttingDownError);
  await closing;
  const chatsDir = path.join(first.dataDir, 'chats');
  assert.deepEqual(fs.existsSync(chatsDir) ? fs.readdirSync(chatsDir).filter((file) => file.endsWith('.json')) : [], []);

  const second = await hostFixture(t);
  const createStarted = deferred();
  const createGate = deferred();
  second.core.createChat = async () => {
    createStarted.open();
    await createGate.promise;
    throw new Error('Определение CLI прервано');
  };
  const gated = second.host.createChat('p1');
  await createStarted.promise;
  const secondClosing = second.close();
  createGate.open();
  await assert.rejects(gated, (error) => error instanceof ShuttingDownError);
  await secondClosing;

  const third = await hostFixture(t);
  const thirdClosing = third.close();
  const response = await third.browser.request(third.origin, '/legacy/projects/p1/chats', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(),
  });
  assert.equal(response.status, 503);
  await thirdClosing;
});

test('чат: недоступные чаты', chatTest, async (t) => {
  const fixture = await hostFixture(t);
  const allowed = await createChat(fixture.browser, fixture.origin);
  const desktop = await fixture.core.createChat({ projectPath: fixture.project.path, agent: 'claude', edits: true });
  const withoutProject = await fixture.core.createChat({ agent: 'claude', edits: false });
  const foreignPath = makeRepo();
  const foreign = await fixture.core.createChat({ projectPath: foreignPath, agent: 'claude', edits: false });

  const listPage = await fixture.browser.request(fixture.origin, '/legacy/projects/p1/chats');
  const listHtml = await listPage.text();
  assert.match(listHtml, new RegExp(`/legacy/chats/${allowed}`));
  for (const chat of [desktop, withoutProject, foreign]) assert.doesNotMatch(listHtml, new RegExp(chat.id));

  for (const chat of [desktop, withoutProject, foreign]) {
    assert.equal(await fixture.host.readChat(chat.id), null);
    assert.equal((await fixture.browser.request(fixture.origin, `/legacy/chats/${chat.id}`)).status, 404);
    assert.equal((await fixture.browser.request(fixture.origin, `/api/chats/${chat.id}`)).status, 404);
    assert.equal((await postMessage(fixture.browser, fixture.origin, chat.id, crypto.randomUUID(), 'вопрос')).status, 404);
  }
  assert.equal((await fixture.browser.request(fixture.origin, '/legacy/projects/missing/chats')).status, 404);
  assert.equal(
    (
      await fixture.browser.request(fixture.origin, '/legacy/projects/missing/chats', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(),
      })
    ).status,
    404,
  );
  assert.equal((await fixture.core.getChat(desktop.id))!.chat.edits, true);
});

test('чат: потерянный ответ POST', chatTest, async (t) => {
  const fixture = await hostFixture(t);
  fs.writeFileSync(fixture.stand.delayFile, '500');
  const chatId = await createChat(fixture.browser, fixture.origin);
  const submissionId = crypto.randomUUID();

  assert.equal((await postMessage(fixture.browser, fixture.origin, chatId, submissionId, 'вопрос')).status, 303);
  assert.equal((await postMessage(fixture.browser, fixture.origin, chatId, submissionId, 'вопрос')).status, 303);
  assert.equal((await postMessage(fixture.browser, fixture.origin, chatId, submissionId, 'другое')).status, 409);
  let view = await until(
    () => readApi(fixture.browser, fixture.origin, chatId),
    (current) => !current.busy,
  );
  assert.deepEqual(
    view.chat.messages.filter((message) => message.role === 'user').map((message) => message.text),
    ['вопрос'],
  );
  assert.equal(fakeTurns(fixture.stand).length, 1);

  fs.writeFileSync(fixture.stand.delayFile, '0');
  const otherKey = crypto.randomUUID();
  assert.equal((await postMessage(fixture.browser, fixture.origin, chatId, otherKey, 'вопрос')).status, 303);
  const spacedKey = crypto.randomUUID();
  assert.equal((await postMessage(fixture.browser, fixture.origin, chatId, spacedKey, 'вопрос\n')).status, 303);
  assert.equal((await postMessage(fixture.browser, fixture.origin, chatId, spacedKey, '  вопрос  ')).status, 303);
  assert.equal((await postMessage(fixture.browser, fixture.origin, chatId, crypto.randomUUID(), '   ')).status, 400);
  view = await until(
    () => readApi(fixture.browser, fixture.origin, chatId),
    (current) => !current.busy && current.chat.messages.filter((message) => message.role === 'user').length === 3,
  );
  assert.deepEqual(
    view.chat.messages.filter((message) => message.role === 'user').map((message) => message.text),
    ['вопрос', 'вопрос', 'вопрос'],
  );
  assert.equal(fakeTurns(fixture.stand).length, 3);
});

test('чат: исход неизвестен после сбоя', chatTest, async (t) => {
  const fixture = await hostFixture(t);
  const chatId = await createChat(fixture.browser, fixture.origin);
  const submissionId = crypto.randomUUID();
  const hash = createHash('sha256')
    .update(JSON.stringify([chatId, 'вопрос']))
    .digest('hex');
  const file = path.join(fixture.dataDir, 'server', 'chat-submissions', `${submissionId}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ submissionId, hash, chatId, createdAt: new Date().toISOString() }));

  const response = await postMessage(fixture.browser, fixture.origin, chatId, submissionId, 'вопрос');
  assert.equal(response.status, 409);
  const html = await response.text();
  assert.match(html, /Исход неизвестен/);
  assert.match(html, new RegExp(`href="/legacy/chats/${chatId}"`));
  assert.deepEqual((await readApi(fixture.browser, fixture.origin, chatId)).chat.messages, []);
  assert.equal(fakeTurns(fixture.stand).length, 0);
});

test('чат: одновременные повторы', chatTest, async (t) => {
  const fixture = await hostFixture(t);
  fs.writeFileSync(fixture.stand.delayFile, '500');
  const chatId = await createChat(fixture.browser, fixture.origin);
  const submissionId = crypto.randomUUID();

  const first = fixture.host.sendChat(chatId, 'вопрос', submissionId);
  const repeated = fixture.host.sendChat(chatId, 'вопрос', submissionId);
  const conflict = fixture.host.sendChat(chatId, 'другое', submissionId);
  assert.equal(first, repeated);
  assert.deepEqual(await first, { status: 'accepted' });
  assert.deepEqual(await repeated, { status: 'accepted' });
  assert.deepEqual(await conflict, { status: 'conflict' });
  const view = await until(
    () => fixture.host.readChat(chatId),
    (current) => current !== null && !current.busy,
  );
  assert.deepEqual(
    view!.chat.messages.filter((message) => message.role === 'user').map((message) => message.text),
    ['вопрос'],
  );
  assert.equal(fakeTurns(fixture.stand).length, 1);
});

test('чат: заявка после начала close', chatTest, async (t) => {
  const beforeSend = deferred();
  const beforeSendGate = deferred();
  const first = await hostFixture(t, {
    beforeChatSend: async () => {
      beforeSend.open();
      await beforeSendGate.promise;
    },
  });
  const chatId = await createChat(first.browser, first.origin);
  const submissionId = crypto.randomUUID();
  const oldPosting = postMessage(first.browser, first.origin, chatId, submissionId, 'вопрос');
  await beforeSend.promise;
  await first.close();

  const second = await hostFixture(t, undefined, first.stand);
  const newResponse = await postMessage(second.browser, second.origin, chatId, submissionId, 'вопрос');
  assert.equal(newResponse.status, 303);
  await until(
    () => readApi(second.browser, second.origin, chatId),
    (view) => !view.busy,
  );
  const file = path.join(first.dataDir, 'server', 'chat-submissions', `${submissionId}.json`);
  const before = fs.readFileSync(file, 'utf8');

  beforeSendGate.open();
  assert.equal((await oldPosting).status, 503);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('чат: обрыв соединения после сохранения сообщения', chatTest, async (t) => {
  const beforeRedirect = deferred();
  const beforeRedirectGate = deferred();
  const fixture = await hostFixture(t, {
    beforeChatRedirect: async () => {
      beforeRedirect.open();
      await beforeRedirectGate.promise;
    },
  });
  fs.writeFileSync(fixture.stand.delayFile, '500');
  const chatId = await createChat(fixture.browser, fixture.origin);
  const submissionId = crypto.randomUUID();
  const controller = new AbortController();
  const posting = postMessage(fixture.browser, fixture.origin, chatId, submissionId, 'вопрос', controller.signal);
  await beforeRedirect.promise;
  try {
    controller.abort();
    await assert.rejects(posting);
  } finally {
    beforeRedirectGate.open();
  }

  const otherClient = new Browser();
  assert.equal((await otherClient.login(fixture.origin)).status, 303);
  const view = await until(
    () => readApi(otherClient, fixture.origin, chatId),
    (current) => !current.busy && current.chat.messages.some((message) => message.role === 'assistant' && !message.pending),
  );
  assert.equal(view.chat.messages.filter((message) => message.role === 'user').length, 1);
  assert.equal((await postMessage(otherClient, fixture.origin, chatId, submissionId, 'вопрос')).status, 303);
  assert.equal((await readApi(otherClient, fixture.origin, chatId)).chat.messages.filter((message) => message.role === 'user').length, 1);
  assert.equal(fakeTurns(fixture.stand).length, 1);
});

test('чат: рестарт службы во время ответа', chatTest, async (t) => {
  const stand = makeServerStand(t);
  const store = new RunStore(stand.dataDir);
  let service = await spawnChatService(stand);
  t.after(() => service.stop());
  const firstClient = new Browser();
  assert.equal((await firstClient.login(service.origin)).status, 303);
  const createBody = {
    args: [{ projectPath: stand.project.path, agent: 'claude', edits: false }],
    requestId: crypto.randomUUID(),
  };
  const created = await postCoreRaw(firstClient, service.origin, 'createChat', createBody);
  assert.equal(created.status, 200);
  const createdReply = await readCore<ChatFile>(created);
  assert.equal(createdReply.ok, true);
  const chatId = createdReply.ok ? createdReply.result.id : '';
  assert.ok(chatId);

  fs.writeFileSync(stand.delayFile, '30000');
  const firstBody = { args: [chatId, 'первый'], requestId: crypto.randomUUID() };
  const firstResponse = await postCoreRaw(firstClient, service.origin, 'sendChat', firstBody);
  assert.equal(firstResponse.status, 200);
  assert.deepEqual(await readCore(firstResponse), { ok: true, result: undefined });
  const pids = await until(
    () => store.readPids(`chat:${chatId}`),
    (current) => current.length > 0,
  );
  const pendingBody = { args: [chatId, 'ожидающий'], requestId: crypto.randomUUID() };
  const pendingResponse = await postCoreRaw(firstClient, service.origin, 'sendChat', pendingBody);
  assert.equal(pendingResponse.status, 200);
  const pendingReply = await readCore<void>(pendingResponse);
  assert.deepEqual(pendingReply, { ok: true, result: undefined });
  await callDone(stand.dataDir, pendingBody.requestId);
  const queued = await until(
    () => coreValue<ChatView | null>(firstClient, service.origin, 'getChat', [chatId]),
    (view) => Boolean(view?.chat.messages.some((message) => message.queued && message.text === 'ожидающий')),
  );
  assert.ok(queued);
  const queuedIds = queued.chat.messages.map((message) => message.id);

  const exited = new Promise<void>((resolve) => service.proc.once('exit', () => resolve()));
  assert.ok(service.proc.kill('SIGKILL'));
  await exited;
  fs.writeFileSync(stand.delayFile, '0');
  const config = JSON.parse(fs.readFileSync(stand.configFile, 'utf8')) as { projects: unknown[] };
  const projects = config.projects;
  config.projects = [{ id: 'other', path: makeRepo(), testCommand: 'node --version' }];
  fs.writeFileSync(stand.configFile, JSON.stringify(config));

  service = await spawnChatService(stand);
  for (const pid of pids) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  assert.deepEqual(store.readPids(`chat:${chatId}`), []);
  assert.deepEqual(store.readPids(`chat:${chatId}:task`), []);
  assert.equal(store.pidsTime(`chat:${chatId}`), undefined);
  const withoutProject = new Browser();
  assert.equal((await withoutProject.login(service.origin)).status, 303);
  const forbidden = await postCoreRaw(withoutProject, service.origin, 'sendChat', pendingBody);
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await readCore(forbidden), { ok: false, error: { code: 'forbidden', message: 'Нет доступа' } });
  assert.equal((await withoutProject.request(service.origin, `/legacy/chats/${chatId}`)).status, 404);
  assert.equal((await withoutProject.request(service.origin, `/api/chats/${chatId}`)).status, 404);
  await service.stop();

  config.projects = projects;
  fs.writeFileSync(stand.configFile, JSON.stringify(config));
  service = await spawnChatService(stand);
  const client = new Browser();
  assert.equal((await client.login(service.origin, `/legacy/chats/${chatId}`)).status, 303);
  const replayed = await postCoreRaw(client, service.origin, 'sendChat', pendingBody);
  assert.equal(replayed.status, 200);
  assert.deepEqual(await readCore(replayed), pendingReply);
  const recovered = await coreValue<ChatView | null>(client, service.origin, 'getChat', [chatId]);
  assert.ok(recovered);
  assert.equal(recovered.busy, false);
  assert.deepEqual(
    recovered.chat.messages.map((message) => message.id),
    queuedIds,
  );
  assert.equal(
    recovered.chat.messages.some((message) => message.role === 'assistant' && message.stopped),
    true,
  );
  assert.equal(
    recovered.chat.messages.some((message) => message.queued && message.text === 'ожидающий'),
    true,
  );
  const page = await client.request(service.origin, `/legacy/chats/${chatId}`);
  const html = await page.text();
  assert.doesNotMatch(html, /http-equiv="refresh"/);
  assert.doesNotMatch(html, /<fieldset disabled/);
  assert.match(html, /ожидает отправки/);

  const newBody = { args: [chatId, 'новый'], requestId: crypto.randomUUID() };
  const newResponse = await postCoreRaw(client, service.origin, 'sendChat', newBody);
  assert.equal(newResponse.status, 200);
  assert.deepEqual(await readCore(newResponse), { ok: true, result: undefined });
  const continued = await until(
    () => coreValue<ChatView | null>(client, service.origin, 'getChat', [chatId]),
    (view) =>
      Boolean(
        view && !view.busy && view.chat.messages.some((message) => message.role === 'assistant' && !message.pending && !message.stopped),
      ),
  );
  assert.ok(continued);
  assert.deepEqual(
    continued.chat.messages.slice(0, queuedIds.length).map((message) => message.id),
    queuedIds,
  );
  assert.deepEqual(
    continued.chat.messages.filter((message) => message.role === 'user').map((message) => message.text),
    ['первый', 'ожидающий', 'новый'],
  );
  assert.equal(
    continued.chat.messages.some((message) => message.queued),
    false,
  );
  const turns = fakeTurns(stand);
  assert.equal(turns.length, 1);
  assert.match(turns[0]!.prompt, /ожидающий/);
  assert.match(turns[0]!.prompt, /новый/);
});

test('чат: мост отклоняет неверные аргументы до журнала и ядра', chatTest, async (t) => {
  const { postCoreRaw, readCore } = await import('./server-testkit.test.js');
  const fixture = await hostFixture(t);
  const own = await fixture.core.createChat({ projectPath: fixture.project.path, agent: 'claude' });
  const foreign = await fixture.core.createChat({ projectPath: makeRepo(), agent: 'claude' });
  const methods = ['createChat', 'updateChat', 'grantChatFullAccess', 'allowChatMcp', 'answerChatPermission'] as const;
  let coreCalls = 0;
  const core = fixture.core as unknown as Record<(typeof methods)[number], () => Promise<never>>;
  for (const method of methods) {
    core[method] = async () => {
      coreCalls++;
      throw new Error('Ядро не должно быть вызвано');
    };
  }
  const projectPath = fixture.project.path;
  const invalid: [string, unknown[]][] = [
    ['createChat', [{ projectPath, fullAccess: 'false' }]],
    ['createChat', [{ projectPath, agent: 'unknown' }]],
    ['createChat', [{ projectPath, dirs: null }]],
    ['createChat', [{ projectPath, extra: true }]],
    ['createChat', [{ projectPath }, undefined]],
    ['updateChat', [own.id, null]],
    ['updateChat', [own.id, { fullAccess: 'false' }]],
    ['updateChat', [own.id, { edits: 0 }]],
    ['updateChat', [own.id, { dirs: [null] }]],
    ['updateChat', [own.id, { projectPath }]],
    ['updateChat', [own.id, { extra: undefined }]],
    ['updateChat', [own.id, {}, undefined]],
    ['grantChatFullAccess', [own.id, undefined]],
    ['allowChatMcp', [own.id, null]],
    ['allowChatMcp', [own.id, { server: '', tool: 'tool' }]],
    ['allowChatMcp', [own.id, { server: 'server', tool: 'tool', always: 'false' }]],
    ['allowChatMcp', [own.id, { server: 'server', tool: 'tool', extra: true }]],
    ['answerChatPermission', [own.id, '', 'once']],
    ['answerChatPermission', [own.id, null, 'once']],
    ['answerChatPermission', [own.id, 'request', 'false']],
    ['answerChatPermission', [own.id, 'request', 'once', undefined]],
  ];
  const requestIds: string[] = [];
  for (const [method, args] of invalid) {
    const requestId = crypto.randomUUID();
    requestIds.push(requestId);
    const response = await postCoreRaw(fixture.browser, fixture.origin, method, { args, requestId });
    assert.equal(response.status, 400, `${method}: ${JSON.stringify(args)}`);
    assert.deepEqual(await readCore(response), {
      ok: false,
      error: { code: 'invalid', message: 'Некорректные аргументы вызова' },
    });
  }

  const withoutSubject = crypto.randomUUID();
  requestIds.push(withoutSubject);
  const nullOptions = await postCoreRaw(fixture.browser, fixture.origin, 'createChat', {
    args: [null],
    requestId: withoutSubject,
  });
  assert.equal(nullOptions.status, 403);
  const denied: [string, unknown[]][] = [
    ['updateChat', [foreign.id, {}]],
    ['grantChatFullAccess', [foreign.id]],
    ['allowChatMcp', [foreign.id, { server: 'server', tool: 'tool' }]],
    ['answerChatPermission', [foreign.id, 'request', 'once']],
  ];
  for (const [method, args] of denied) {
    const foreignId = crypto.randomUUID();
    const missingId = crypto.randomUUID();
    requestIds.push(foreignId, missingId);
    const foreignResponse = await postCoreRaw(fixture.browser, fixture.origin, method, { args, requestId: foreignId });
    const missingResponse = await postCoreRaw(fixture.browser, fixture.origin, method, {
      args: ['chat-missing', ...args.slice(1)],
      requestId: missingId,
    });
    assert.equal(foreignResponse.status, 403);
    assert.equal(missingResponse.status, 403);
    assert.deepEqual(await readCore(foreignResponse), await readCore(missingResponse));
  }
  assert.equal(coreCalls, 0);
  for (const requestId of requestIds) {
    assert.equal(fs.existsSync(path.join(fixture.dataDir, 'server', 'calls', requestId)), false);
  }
});

async function bridgeFixture(t: TestContext, opts: NonNullable<Parameters<typeof startTestHost>[0]> = {}) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-chat-bridge-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  const toolPaths: Record<string, string> = {};
  for (const agent of ['claude', 'codex', 'opencode', 'agy']) {
    toolPaths[agent] = path.join(bin, agent);
    fs.writeFileSync(toolPaths[agent], `#!/bin/sh\necho "${agent} 1.0.0"\n`, { mode: 0o755 });
  }
  const stand = await startTestHost({
    ...opts,
    settings: opts.settings ?? {
      toolPaths,
      enabledAgents: ['claude', 'codex', 'opencode', 'agy'],
      proxy: { baseUrl: '', apiKey: '' },
      models: { planner: '', executor: '', reviewer: '' },
      agents: { planner: 'claude', executor: 'claude', reviewer: 'claude' },
      agentTimeoutMin: 5,
      testTimeoutMin: 2,
      maxParallel: 2,
    },
  });
  t.after(stand.close);
  const origin = await listen(t, createServerApp(configFor(t, stand.dataDir, stand.project, stand.settings), stand.host));
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  return { ...stand, origin, browser };
}

type CodexCall = AgentRunOptions & {
  sandbox: string;
  resumeThread?: string;
  mcpApprove?: { server: string; tool: string }[];
};

test('чат через мост: режимы codex, пустые значения и история второго клиента', chatTest, async (t) => {
  const calls: CodexCall[] = [];
  const codex = async (o: CodexCall) => {
    calls.push(o);
    o.onSession?.(`thread-${calls.length}`);
    o.onStep?.({ kind: 'text', text: `Ответ ${calls.length}` });
    return { ok: true, text: `Ответ ${calls.length}`, usage: emptyUsage() };
  };
  const fixture = await bridgeFixture(t, { runners: { codex: codex as never } });
  const chat = await coreValue<ChatFile>(fixture.browser, fixture.origin, 'createChat', [
    {
      projectPath: fixture.project.path,
      agent: 'codex',
      model: '',
      effort: '',
      edits: false,
      fullAccess: false,
      dirs: [],
    },
  ]);
  assert.equal(chat.edits, false);
  assert.equal(chat.fullAccess, undefined);
  assert.equal(chat.effort, undefined);
  assert.equal(chat.dirs, undefined);
  const readChat = async (browser: Browser) => (await coreValue<ChatView | null>(browser, fixture.origin, 'getChat', [chat.id]))!;
  const idle = async (browser = fixture.browser) =>
    until(readChat.bind(null, browser), (view) => !view.busy && !view.chat.messages.some((message) => message.pending));

  await coreValue<void>(fixture.browser, fixture.origin, 'sendChat', [chat.id, 'Прочитай проект']);
  await idle();
  assert.equal(calls[0]!.sandbox, 'read-only');

  const edits = await coreValue<ChatFile>(fixture.browser, fixture.origin, 'updateChat', [
    chat.id,
    { edits: true, fullAccess: false, title: undefined },
  ]);
  assert.equal(edits.edits, true);
  assert.equal(edits.fullAccess, undefined);
  await coreValue<void>(fixture.browser, fixture.origin, 'sendChat', [chat.id, 'Внеси правку']);
  await idle();
  assert.equal(calls[1]!.sandbox, 'workspace-write');

  const grantBody = { args: [chat.id], requestId: crypto.randomUUID() };
  const grantedResponse = await postCore(fixture.browser, fixture.origin, 'grantChatFullAccess', grantBody);
  assert.equal(grantedResponse.status, 200);
  const grantedReply = await readCore(grantedResponse);
  assert.equal(grantedReply.ok, true);
  const granted = await idle();
  assert.equal(granted.chat.fullAccess, true);
  assert.equal(calls[2]!.sandbox, 'danger-full-access');
  assert.equal(calls[2]!.resumeThread, undefined);
  assert.match(calls[2]!.prompt, /Включил полный доступ/);
  const repeatedGrant = await postCore(fixture.browser, fixture.origin, 'grantChatFullAccess', grantBody);
  assert.deepEqual(await readCore(repeatedGrant), grantedReply);
  assert.equal(calls.length, 3);

  const reset = await coreValue<ChatFile>(fixture.browser, fixture.origin, 'updateChat', [
    chat.id,
    { fullAccess: false, model: '', effort: '', dirs: [] },
  ]);
  assert.equal(reset.fullAccess, undefined);
  assert.equal(reset.model, '');
  assert.equal(reset.effort, undefined);
  assert.equal(reset.dirs, undefined);

  const secondClient = new Browser();
  assert.equal((await secondClient.login(fixture.origin)).status, 303);
  const secondView = await idle(secondClient);
  assert.deepEqual(secondView.chat.messages, granted.chat.messages);
  assert.deepEqual(
    secondView.chat.messages.filter((message) => message.role === 'user').map((message) => message.text),
    ['Прочитай проект', 'Внеси правку', 'Включил полный доступ — повтори то, что не пустила песочница.'],
  );
});

test('чат через мост: MCP разрешается на ход или на чат без повторного эффекта', chatTest, async (t) => {
  const calls: CodexCall[] = [];
  const codex = async (o: CodexCall) => {
    calls.push(o);
    return { ok: true, text: 'Готово', usage: emptyUsage() };
  };
  const fixture = await bridgeFixture(t, { runners: { codex: codex as never } });
  const chat = await coreValue<ChatFile>(fixture.browser, fixture.origin, 'createChat', [
    { projectPath: fixture.project.path, agent: 'codex' },
  ]);
  const idle = () =>
    until(
      async () => (await coreValue<ChatView | null>(fixture.browser, fixture.origin, 'getChat', [chat.id]))!,
      (view) => !view.busy && !view.chat.messages.some((message) => message.pending),
    );
  await coreValue<void>(fixture.browser, fixture.origin, 'sendChat', [chat.id, 'Статус']);
  await idle();
  assert.deepEqual(calls[0]!.mcpApprove, []);

  const onceBody = {
    args: [chat.id, { server: 'cognify', tool: 'cognify_status', always: false }],
    requestId: crypto.randomUUID(),
  };
  const onceResponse = await postCore(fixture.browser, fixture.origin, 'allowChatMcp', onceBody);
  const onceReply = await readCore(onceResponse);
  assert.equal(onceReply.ok, true);
  await idle();
  assert.deepEqual(calls[1]!.mcpApprove, [{ server: 'cognify', tool: 'cognify_status' }]);
  assert.deepEqual((await fixture.core.getChat(chat.id))!.chat.mcpAllow, undefined);
  const repeatedOnce = await postCore(fixture.browser, fixture.origin, 'allowChatMcp', onceBody);
  assert.deepEqual(await readCore(repeatedOnce), onceReply);
  assert.equal(calls.length, 2);

  await coreValue<void>(fixture.browser, fixture.origin, 'allowChatMcp', [
    chat.id,
    { server: 'cognify', tool: 'cognify_status', always: true },
  ]);
  await idle();
  assert.deepEqual(calls[2]!.mcpApprove, [{ server: 'cognify', tool: 'cognify_status' }]);
  await coreValue<void>(fixture.browser, fixture.origin, 'sendChat', [chat.id, 'Ещё раз']);
  await idle();
  assert.deepEqual(calls[3]!.mcpApprove, [{ server: 'cognify', tool: 'cognify_status' }]);
  assert.deepEqual((await fixture.core.getChat(chat.id))!.chat.mcpAllow, [{ server: 'cognify', tool: 'cognify_status' }]);
});

test('чат через мост: Agy ждёт разрешение активного хода и повтор не отвечает дважды', chatTest, async (t) => {
  const answers: string[] = [];
  let calls = 0;
  const agy = async (o: AgyOptions) => {
    calls++;
    const answer = await o.askPermission!({
      id: 'permission-1',
      text: 'Bash git push',
      detail: 'git push',
      reason: 'git-операции доступны только с полным доступом',
    });
    answers.push(answer);
    if (answer === 'always') o.onAllow?.('command:git push');
    return { ok: true, text: 'Готово', usage: emptyUsage() };
  };
  const fixture = await bridgeFixture(t, { runners: { agy: agy as never } });
  const chat = await coreValue<ChatFile>(fixture.browser, fixture.origin, 'createChat', [
    { projectPath: fixture.project.path, agent: 'agy', edits: true },
  ]);
  const other = await coreValue<ChatFile>(fixture.browser, fixture.origin, 'createChat', [
    { projectPath: fixture.project.path, agent: 'agy', edits: true },
  ]);
  const sending = coreValue<void>(fixture.browser, fixture.origin, 'sendChat', [chat.id, 'Отправь ветку']);
  const permission = await until(
    async () => {
      const view = await coreValue<ChatView | null>(fixture.browser, fixture.origin, 'getChat', [chat.id]);
      return view?.chat.messages.at(-1)?.parts?.find((part) => part.kind === 'permission');
    },
    (part) => part?.kind === 'permission' && part.state === 'pending',
  );
  assert.equal(permission?.kind, 'permission');
  if (permission?.kind === 'permission') assert.equal(permission.id, 'permission-1');

  for (const [id, requestId] of [
    [other.id, 'permission-1'],
    [chat.id, 'stale-permission'],
  ]) {
    const response = await postCore(fixture.browser, fixture.origin, 'answerChatPermission', [id, requestId, 'once']);
    const reply = await readCore(response);
    assert.equal(reply.ok, false);
    if (!reply.ok) assert.match(reply.error.message, /не ждёт ответа/);
  }
  assert.deepEqual(answers, []);

  const answerBody = { args: [chat.id, 'permission-1', 'always'], requestId: crypto.randomUUID() };
  const answerResponse = await postCore(fixture.browser, fixture.origin, 'answerChatPermission', answerBody);
  const answerReply = await readCore(answerResponse);
  assert.equal(answerReply.ok, true);
  await sending;
  assert.deepEqual(answers, ['always']);
  assert.equal(calls, 1);
  const repeatedAnswer = await postCore(fixture.browser, fixture.origin, 'answerChatPermission', answerBody);
  assert.deepEqual(await readCore(repeatedAnswer), answerReply);
  assert.deepEqual(answers, ['always']);

  const staleResponse = await postCore(fixture.browser, fixture.origin, 'answerChatPermission', [chat.id, 'permission-1', 'once']);
  const staleReply = await readCore(staleResponse);
  assert.equal(staleReply.ok, false);
  assert.deepEqual(answers, ['always']);
  const saved = await coreValue<ChatView | null>(fixture.browser, fixture.origin, 'getChat', [chat.id]);
  const savedPermission = saved?.chat.messages.at(-1)?.parts?.find((part) => part.kind === 'permission');
  assert.equal(savedPermission?.kind, 'permission');
  if (savedPermission?.kind === 'permission') assert.equal(savedPermission.state, 'always');
});
