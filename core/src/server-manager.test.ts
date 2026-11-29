import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  Browser,
  configFor,
  coreValue,
  fakeClaude,
  listen,
  makeRepo,
  postCore,
  postCoreRaw,
  readCore,
  serverTestsSkip,
  startTestHost,
  waitingRunFixture,
} from './server-testkit.test.js';
import { createServerApp } from './server/main.js';
import type { CoreEvent, ManagerMessage } from './types.js';

const managerTest = { skip: serverTestsSkip, timeout: 120_000 };

async function fixture(t: TestContext, opts: NonNullable<Parameters<typeof startTestHost>[0]> = {}) {
  const stand = await startTestHost(opts);
  t.after(stand.close);
  const origin = await listen(t, createServerApp(configFor(t, stand.dataDir, stand.project, stand.settings), stand.host));
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  return { ...stand, origin, browser };
}

test('менеджер: мост отклоняет неверные аргументы до журнала и ядра', managerTest, async (t) => {
  const stand = await fixture(t);
  const own = waitingRunFixture(stand.dataDir, stand.project.path, { next: 'gate1' });
  const foreign = waitingRunFixture(stand.dataDir, makeRepo(), { next: 'gate1' });
  let coreCalls = 0;
  stand.core.askManager = async () => {
    coreCalls++;
    throw new Error('Ядро не должно быть вызвано');
  };
  stand.core.resolveManagerAction = async () => {
    coreCalls++;
    throw new Error('Ядро не должно быть вызвано');
  };
  const invalid: [string, unknown[]][] = [
    ['askManager', [own.id]],
    ['askManager', [own.id, null]],
    ['askManager', [own.id, 'Вопрос', null]],
    ['askManager', [own.id, 'Вопрос', {}]],
    ['askManager', [own.id, 'Вопрос', [null]]],
    ['askManager', [own.id, 'Вопрос', [{ name: null, data: new Uint8Array() }]]],
    ['askManager', [own.id, 'Вопрос', [{ name: 'image.png', data: [] }]]],
    ['askManager', [own.id, 'Вопрос', [{ name: 'image.png', data: new Uint8Array(), extra: true }]]],
    ['askManager', [own.id, 'Вопрос', undefined, undefined]],
    ['resolveManagerAction', [own.id, 'message']],
    ['resolveManagerAction', [own.id, '', true]],
    ['resolveManagerAction', [own.id, null, true]],
    ['resolveManagerAction', [own.id, 'message', 'false']],
    ['resolveManagerAction', [own.id, 'message', 0]],
    ['resolveManagerAction', [own.id, 'message', null]],
    ['resolveManagerAction', [own.id, 'message', true, { command: 'pwd' }]],
  ];
  const requestIds: string[] = [];
  for (const [method, args] of invalid) {
    const requestId = crypto.randomUUID();
    requestIds.push(requestId);
    const response = await postCoreRaw(stand.browser, stand.origin, method, { args, requestId });
    assert.equal(response.status, 400, `${method}: ${JSON.stringify(args)}`);
    assert.deepEqual(await readCore(response), {
      ok: false,
      error: { code: 'invalid', message: 'Некорректные аргументы вызова' },
    });
  }

  const denied: [string, unknown[]][] = [
    ['askManager', [foreign.id, 'Вопрос']],
    ['resolveManagerAction', [foreign.id, 'message', false]],
  ];
  for (const [method, args] of denied) {
    const foreignId = crypto.randomUUID();
    const missingId = crypto.randomUUID();
    requestIds.push(foreignId, missingId);
    const foreignResponse = await postCoreRaw(stand.browser, stand.origin, method, { args, requestId: foreignId });
    const missingResponse = await postCoreRaw(stand.browser, stand.origin, method, {
      args: ['run-missing', ...args.slice(1)],
      requestId: missingId,
    });
    assert.equal(foreignResponse.status, 403);
    assert.equal(missingResponse.status, 403);
    assert.deepEqual(await readCore(foreignResponse), await readCore(missingResponse));
  }
  assert.equal(coreCalls, 0);
  for (const requestId of requestIds) {
    assert.equal(fs.existsSync(path.join(stand.dataDir, 'server', 'calls', requestId)), false);
  }
});

test('менеджер через мост: подтверждение, команда, повторы и неизвестный исход', managerTest, async (t) => {
  const replies = [
    '{"reply":"Можно отклонить","action":{"kind":"command","command":"printf dismissed > manager-dismissed.txt","text":"Отклоняемая команда","cwd":"project"}}',
    '{"reply":"Можно применить","action":{"kind":"command","command":"printf applied >> manager-result.txt && pwd","text":"Применяемая команда","cwd":"project"}}',
    '{"reply":"Неизвестный исход","action":{"kind":"command","command":"printf pending >> manager-pending.txt && pwd","text":"Команда с потерянным ответом","cwd":"project"}}',
    '{"reply":"Старое предложение","action":{"kind":"command","command":"printf fourth > manager-fourth.txt","text":"Старая команда","cwd":"project"}}',
    '{"reply":"Ответ по изображению","action":null}',
    '{"reply":"Другой прогон","action":{"kind":"command","command":"printf foreign > manager-foreign.txt","text":"Чужая команда","cwd":"project"}}',
  ];
  const fake = fakeClaude({ implement: () => {}, review: () => ({ blocking: [], notes: [] }), manager: () => replies.shift()! });
  const stand = await fixture(t, { runners: { claude: fake.fn as never } });
  const run = waitingRunFixture(stand.dataDir, stand.project.path, { next: 'gate1' });
  const otherRun = waitingRunFixture(stand.dataDir, stand.project.path, { next: 'gate1' });
  const events: CoreEvent[] = [];
  stand.core.on((event) => events.push(event));
  const ask = (runId: string, text: string, images?: { name: string; data: Uint8Array }[]) =>
    coreValue<ManagerMessage[]>(stand.browser, stand.origin, 'askManager', [runId, text, images]);
  const resolve = (runId: string, messageId: string, apply: boolean, requestId = crypto.randomUUID()) => {
    const body = { args: [runId, messageId, apply], requestId };
    return { body, response: postCore(stand.browser, stand.origin, 'resolveManagerAction', body) };
  };

  const dismissedFile = path.join(stand.project.path, 'manager-dismissed.txt');
  const dismissal = await ask(run.id, 'Предложи команду', undefined);
  const dismissedProposal = dismissal.at(-1)!;
  assert.equal(dismissedProposal.actionState, 'proposed');
  assert.equal(fs.existsSync(dismissedFile), false);
  const dismissedCall = resolve(run.id, dismissedProposal.id, false);
  const dismissedReply = await readCore<ManagerMessage[]>(await dismissedCall.response);
  assert.equal(dismissedReply.ok, true);
  if (dismissedReply.ok) assert.equal(dismissedReply.result.at(-1)!.actionState, 'dismissed');
  assert.equal(fs.existsSync(dismissedFile), false);
  const repeatedDismissal = await postCore(stand.browser, stand.origin, 'resolveManagerAction', dismissedCall.body);
  assert.deepEqual(await readCore(repeatedDismissal), dismissedReply);
  const freshDismissal = await readCore(await resolve(run.id, dismissedProposal.id, true).response);
  assert.equal(freshDismissal.ok, false);
  assert.equal(fs.existsSync(dismissedFile), false);
  const storedDismissal = await coreValue<{ messages: ManagerMessage[]; thinking: boolean }>(
    stand.browser,
    stand.origin,
    'getManagerChat',
    [run.id],
  );
  assert.equal(storedDismissal.messages.at(-1)!.actionState, 'dismissed');

  const resultFile = path.join(stand.project.path, 'manager-result.txt');
  const application = await ask(run.id, 'Дай новую команду');
  const appliedProposal = application.at(-1)!;
  assert.equal(fs.existsSync(resultFile), false);
  const appliedCall = resolve(run.id, appliedProposal.id, true);
  const appliedReply = await readCore<ManagerMessage[]>(await appliedCall.response);
  assert.equal(appliedReply.ok, true);
  if (appliedReply.ok) {
    assert.equal(appliedReply.result.find((message) => message.id === appliedProposal.id)!.actionState, 'applied');
    assert.equal(appliedReply.result.filter((message) => message.result).length, 1);
    assert.equal(appliedReply.result.at(-1)!.result?.code, 0);
    assert.match(appliedReply.result.at(-1)!.result!.output, new RegExp(stand.project.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.equal(fs.readFileSync(resultFile, 'utf8'), 'applied');
  const repeatedApplication = await postCore(stand.browser, stand.origin, 'resolveManagerAction', appliedCall.body);
  assert.deepEqual(await readCore(repeatedApplication), appliedReply);
  const freshApplication = await readCore(await resolve(run.id, appliedProposal.id, true).response);
  assert.equal(freshApplication.ok, false);
  assert.equal(fs.readFileSync(resultFile, 'utf8'), 'applied');
  assert.equal(
    events.some((event) => event.type === 'manager.updated' && event.runId === run.id && event.messages.at(-1)?.result?.code === 0),
    true,
  );

  const pendingFile = path.join(stand.project.path, 'manager-pending.txt');
  const pendingQuestion = await ask(run.id, 'Команда с потерянным ответом');
  const pendingProposal = pendingQuestion.at(-1)!;
  const originalResolve = stand.core.resolveManagerAction.bind(stand.core);
  let entered = () => {};
  let release = () => {};
  const enteredEffect = new Promise<void>((resolvePromise) => (entered = resolvePromise));
  const finish = new Promise<void>((resolvePromise) => (release = resolvePromise));
  t.after(() => release());
  let pendingCalls = 0;
  stand.core.resolveManagerAction = async (id, messageId, apply) => {
    const result = await originalResolve(id, messageId, apply);
    if (messageId === pendingProposal.id) {
      pendingCalls++;
      entered();
      await finish;
    }
    return result;
  };
  const pendingCall = resolve(run.id, pendingProposal.id, true);
  const pendingResponsePromise = pendingCall.response;
  await enteredEffect;
  assert.equal(fs.readFileSync(pendingFile, 'utf8'), 'pending');
  const ledgerFile = path.join(stand.dataDir, 'server', 'calls', pendingCall.body.requestId);
  const pendingEntry = fs.readFileSync(ledgerFile, 'utf8');
  const { openCallLedger } = await import('./server/call-ledger.js');
  const storedPending = await openCallLedger(stand.dataDir).read(pendingCall.body.requestId);
  assert.equal(storedPending?.state, 'pending');
  fs.rmSync(ledgerFile);
  fs.mkdirSync(path.join(ledgerFile, 'occupied'), { recursive: true });
  release();
  const pendingResponse = await pendingResponsePromise;
  assert.equal(pendingResponse.status, 409);
  assert.deepEqual(await readCore(pendingResponse), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  fs.rmSync(ledgerFile, { recursive: true });
  fs.writeFileSync(ledgerFile, pendingEntry);
  const repeatedPending = await postCore(stand.browser, stand.origin, 'resolveManagerAction', pendingCall.body);
  assert.equal(repeatedPending.status, 409);
  assert.deepEqual(await readCore(repeatedPending), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal(pendingCalls, 1);
  assert.equal(fs.readFileSync(pendingFile, 'utf8'), 'pending');
  stand.core.resolveManagerAction = originalResolve;

  const fourthFile = path.join(stand.project.path, 'manager-fourth.txt');
  const fourth = await ask(run.id, 'Ещё одно предложение');
  assert.equal(fourth.at(-1)!.actionState, 'proposed');
  const withImage = await ask(run.id, '', [{ name: 'screen.png', data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }]);
  assert.equal(withImage.find((message) => message.id === fourth.at(-1)!.id)!.actionState, 'dismissed');
  assert.equal(withImage.find((message) => message.role === 'user' && message.images?.length)?.images?.length, 1);
  assert.equal(fs.existsSync(fourthFile), false);

  const foreignQuestion = await ask(otherRun.id, 'Предложение другого прогона');
  const foreignProposal = foreignQuestion.at(-1)!;
  const foreignFile = path.join(stand.project.path, 'manager-foreign.txt');
  const wrongRun = await readCore(await resolve(run.id, foreignProposal.id, true).response);
  assert.equal(wrongRun.ok, false);
  assert.equal(fs.existsSync(foreignFile), false);
});
