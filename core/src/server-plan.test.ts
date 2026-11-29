import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createServerApp } from './server/main.js';
import {
  Browser,
  configFor,
  coreValue,
  fakeClaude,
  listen,
  makeRepo,
  postDecision,
  postCore,
  readCore,
  serverTestsSkip,
  startTestHost,
  untilGate,
  waitingRunFixture,
} from './server-testkit.test.js';
import { RunStore } from './store.js';
import type { ChangeDocs, DiffFile, RunFile } from './types.js';

type Snapshot = { run: RunFile; docs: ChangeDocs | null; diff: DiffFile[] | null };

function runSnapshot(browser: Browser, origin: string, runId: string): Promise<Snapshot> {
  return coreValue<Snapshot>(browser, origin, 'runSnapshot', [runId]);
}

test('план: уточнение, возврат и утверждение из браузера', { skip: serverTestsSkip, timeout: 60_000 }, async (t) => {
  const fake = fakeClaude({
    questions: [{ q: 'Какие числа поддерживать?', options: ['Целые', 'Дробные'], why: 'От этого зависит реализация' }],
    implement: () => {},
    review: () => ({ blocking: [], notes: [] }),
  });
  const fixture = await startTestHost({ runners: { claude: fake.fn as never } });
  t.after(() => fixture.close());
  const origin = await listen(t, createServerApp(configFor(t, fixture.dataDir, fixture.project), fixture.host));
  const clientA = new Browser();
  const clientB = new Browser();
  assert.equal((await clientA.login(origin)).status, 303);
  assert.equal((await clientB.login(origin)).status, 303);

  const project = await clientA.request(origin, '/legacy/projects/p1');
  const submissionId = /name="submissionId" value="([0-9a-f-]+)"/.exec(await project.text())?.[1];
  assert.ok(submissionId);
  const started = await clientA.request(origin, '/legacy/projects/p1/runs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ submissionId, task: 'Добавь mul' }),
  });
  assert.equal(started.status, 303);
  const runId = started.headers.get('location')?.split('/').at(-1);
  assert.ok(runId);
  const gate0 = await untilGate(fixture.core, runId, 'gate0');
  const clarify = await runSnapshot(clientA, origin, runId);
  assert.deepEqual(clarify.run.clarify?.questions, [
    { q: 'Какие числа поддерживать?', options: ['Целые', 'Дробные'], why: 'От этого зависит реализация' },
  ]);
  assert.equal(clarify.run.waitId, gate0.waitId);
  assert.equal(clarify.run.next, 'gate0');

  const answered = await postDecision(clientA, origin, runId, {
    expectedWaitId: gate0.waitId!,
    action: 'answer',
    'answers[0][q]': 'Какие числа поддерживать?',
    'answers[0][a]': 'Целые и дробные',
  });
  assert.equal(answered.status, 200);
  const gate1 = await untilGate(fixture.core, runId, 'gate1');
  assert.ok(fake.plans().some((prompt) => prompt.includes('Какие числа поддерживать? — Целые и дробные')));

  const plan = await runSnapshot(clientA, origin, runId);
  assert.match(plan.docs?.proposal ?? '', /# Умножение/);
  assert.match(plan.docs?.tasks ?? '', /1\.1 mul в src\/math\.js/);
  assert.equal(plan.run.waitId, gate1.waitId);
  const rejected = await postDecision(clientA, origin, runId, {
    expectedWaitId: gate1.waitId!,
    action: 'reject',
    comment: 'Добавь отрицательные числа',
  });
  assert.equal(rejected.status, 200);
  const returned = await untilGate(fixture.core, runId, 'gate1');
  assert.notEqual(returned.waitId, gate1.waitId);

  const otherClientSnapshot = await runSnapshot(clientB, origin, runId);
  assert.equal(otherClientSnapshot.run.gates.at(-1)?.comment, 'Добавь отрицательные числа');
  assert.equal(otherClientSnapshot.run.waitId, returned.waitId);
  const engine = fixture.core.kernel.engine;
  const drive = engine.drive.bind(engine);
  const transitions: string[] = [];
  t.mock.method(engine, 'drive', (run: RunFile) => {
    transitions.push(run.next);
    return drive(run);
  });
  const approved = await postDecision(clientB, origin, runId, {
    expectedWaitId: returned.waitId!,
    action: 'approve',
  });
  assert.equal(approved.status, 200);
  assert.deepEqual(await readCore(approved), { ok: true, result: { runId } });
  assert.ok(transitions.includes('implement'));
});

async function browserFixture(t: TestContext, fake = fakeClaude({ implement: () => {}, review: () => ({ blocking: [], notes: [] }) })) {
  const fixture = await startTestHost({ runners: { claude: fake.fn as never } });
  t.after(() => fixture.close());
  const origin = await listen(t, createServerApp(configFor(t, fixture.dataDir, fixture.project), fixture.host));
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  return { ...fixture, fake, origin, browser };
}

test('план: пустой возврат и чужой прогон', { skip: serverTestsSkip, timeout: 60_000 }, async (t) => {
  const fixture = await browserFixture(t);
  const own = waitingRunFixture(fixture.dataDir, fixture.project.path, { next: 'gate1', waitId: 'own-plan' });
  const foreignPath = makeRepo();
  const foreign = waitingRunFixture(fixture.dataDir, foreignPath, { next: 'gate1', waitId: 'foreign-plan' });
  const readDocs = t.mock.method(fixture.core, 'getChangeDocs');

  const rejected = await postDecision(fixture.browser, fixture.origin, own.id, {
    expectedWaitId: own.waitId!,
    action: 'reject',
    comment: '   ',
  });
  assert.equal(rejected.status, 400);
  assert.deepEqual((await coreValue<RunFile | null>(fixture.browser, fixture.origin, 'getRun', [own.id]))?.gates, []);

  const foreignSnapshot = await postCore(fixture.browser, fixture.origin, 'runSnapshot', { args: [foreign.id] });
  assert.equal(foreignSnapshot.status, 403);
  assert.equal(readDocs.mock.callCount(), 0);

  const baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.project.path, encoding: 'utf8' }).trim();
  const gate2 = waitingRunFixture(fixture.dataDir, fixture.project.path, { next: 'gate2', baseCommit });
  const acceptance = await runSnapshot(fixture.browser, fixture.origin, gate2.id);
  assert.equal(acceptance.run.next, 'gate2');
  assert.equal(acceptance.run.status, 'waiting');
  assert.ok(acceptance.diff);
});

test('план: повтор решения после обрыва', { skip: serverTestsSkip, timeout: 60_000 }, async (t) => {
  const fixture = await browserFixture(t);
  const answerRun = waitingRunFixture(fixture.dataDir, fixture.project.path, {
    next: 'gate0',
    waitId: 'answer-gate0',
    clarify: { questions: [{ q: 'Какие числа поддерживать?' }] },
  });
  const answerBody = {
    args: [
      {
        type: 'gate.answer',
        runId: answerRun.id,
        answers: [{ q: 'Какие числа поддерживать?', a: 'Целые числа' }],
      },
    ],
    expectedWaitId: answerRun.waitId!,
    requestId: crypto.randomUUID(),
  };
  assert.equal((await postCore(fixture.browser, fixture.origin, 'dispatch', answerBody)).status, 200);
  const answerGate1 = await untilGate(fixture.core, answerRun.id, 'gate1');
  const repeatedAnswer = await postCore(fixture.browser, fixture.origin, 'dispatch', answerBody);
  assert.equal(repeatedAnswer.status, 200);
  assert.deepEqual(await readCore(repeatedAnswer), { ok: true, result: { runId: answerRun.id } });
  let current = await coreValue<RunFile | null>(fixture.browser, fixture.origin, 'getRun', [answerRun.id]);
  assert.equal(current?.waitId, answerGate1.waitId);
  assert.equal(current?.gates.filter((gate) => gate.gate === 'gate0').length, 1);
  assert.equal(current?.gates.filter((gate) => gate.gate === 'gate1').length, 0);
  assert.equal(current?.waitDecided, undefined);

  const rejectFields = { expectedWaitId: answerGate1.waitId!, action: 'reject', comment: 'Переработай план' };
  assert.equal((await postDecision(fixture.browser, fixture.origin, answerRun.id, rejectFields)).status, 200);
  const returnedGate1 = await untilGate(fixture.core, answerRun.id, 'gate1');
  assert.notEqual(returnedGate1.waitId, answerGate1.waitId);
  const repeatedReject = await postDecision(fixture.browser, fixture.origin, answerRun.id, rejectFields);
  assert.equal(repeatedReject.status, 409);
  current = await coreValue<RunFile | null>(fixture.browser, fixture.origin, 'getRun', [answerRun.id]);
  assert.equal(current?.gates.filter((gate) => gate.gate === 'gate1').length, 1);
  assert.equal(current?.waitId, returnedGate1.waitId);
  assert.equal(current?.waitDecided, undefined);

  const skipRun = waitingRunFixture(fixture.dataDir, fixture.project.path, {
    next: 'gate0',
    waitId: 'skip-gate0',
    clarify: { questions: [{ q: 'Нужен ли новый интерфейс?' }] },
  });
  const skipFields = { expectedWaitId: skipRun.waitId!, action: 'skip' };
  assert.equal((await postDecision(fixture.browser, fixture.origin, skipRun.id, skipFields)).status, 200);
  const skipGate1 = await untilGate(fixture.core, skipRun.id, 'gate1');
  const repeatedSkip = await postDecision(fixture.browser, fixture.origin, skipRun.id, skipFields);
  assert.equal(repeatedSkip.status, 409);
  current = await coreValue<RunFile | null>(fixture.browser, fixture.origin, 'getRun', [skipRun.id]);
  assert.equal(current?.waitId, skipGate1.waitId);
  assert.equal(current?.gates.filter((gate) => gate.gate === 'gate0').length, 1);
  assert.equal(current?.gates.filter((gate) => gate.gate === 'gate1').length, 0);
  assert.equal(current?.waitDecided, undefined);
});

test('план: экранирование', { skip: serverTestsSkip, timeout: 60_000 }, async (t) => {
  const fixture = await browserFixture(t);
  const run = waitingRunFixture(fixture.dataDir, fixture.project.path, { next: 'gate1', waitId: 'escaped-plan' });
  const docsDir = path.join(fixture.project.path, 'openspec', 'changes', run.changeId);
  fs.mkdirSync(docsDir, { recursive: true });
  fs.writeFileSync(path.join(docsDir, 'proposal.md'), "<script>alert('x')</script>\n**не разметка**");
  fs.writeFileSync(path.join(docsDir, 'tasks.md'), '<img src=x onerror=alert(1)>');

  const page = await (await fixture.browser.request(fixture.origin, `/legacy/runs/${run.id}`)).text();
  assert.match(page, /&lt;script&gt;alert\(&#39;x&#39;\)&lt;\/script&gt;/);
  assert.match(page, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(page, /\*\*не разметка\*\*/);
  assert.doesNotMatch(page, /<script>alert/);
  assert.doesNotMatch(page, /<img src=x/);
});

test('план: документы и версия из одного снимка', { skip: serverTestsSkip, timeout: 60_000 }, async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-plan-snapshot-'));
  const projectPath = makeRepo();
  const stable = waitingRunFixture(dataDir, projectPath, { next: 'gate1', waitId: 'A' });
  const store = new RunStore(dataDir);
  let stableDocsCalls = 0;
  const fixture = await startTestHost({
    dataDir,
    project: { path: projectPath },
    onCore: (core) => {
      core.getChangeDocs = async () => {
        stableDocsCalls++;
        if (stableDocsCalls === 1) {
          const current = store.load(stable.id)!;
          store.save({ ...current, waitId: 'B' });
        }
        return {
          proposal: stableDocsCalls === 1 ? 'План A' : 'План B',
          tasks: stableDocsCalls === 1 ? 'Задачи A' : 'Задачи B',
          design: '',
          specs: [],
        };
      };
    },
  });
  t.after(() => fixture.close());
  const origin = await listen(t, createServerApp(configFor(t, dataDir, fixture.project), fixture.host));
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);

  const changed = await postCore(browser, origin, 'runSnapshot', { args: [stable.id] });
  assert.equal(changed.status, 409);
  const stableSnapshot = await runSnapshot(browser, origin, stable.id);
  assert.equal(stableSnapshot.run.waitId, 'B');
  assert.equal(stableSnapshot.docs?.proposal, 'План B');
  assert.equal(stableSnapshot.docs?.tasks, 'Задачи B');
  assert.equal(stableDocsCalls, 2);

  const unstable = waitingRunFixture(dataDir, projectPath, { next: 'gate1', waitId: 'C' });
  let unstableDocsCalls = 0;
  fixture.core.getChangeDocs = async () => {
    unstableDocsCalls++;
    const current = store.load(unstable.id)!;
    store.save({ ...current, waitId: `W${unstableDocsCalls}` });
    return { proposal: 'Нестабильный план', tasks: 'Нестабильные задачи', design: '', specs: [] };
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await postCore(browser, origin, 'runSnapshot', { args: [unstable.id] });
    assert.equal(response.status, 409);
    const reply = await readCore(response);
    assert.equal(reply.ok, false);
    if (!reply.ok) assert.equal(reply.error.code, 'snapshot-changed');
  }
  assert.equal(unstableDocsCalls, 3);
});

test('лимит: снимок отклоняет смену версии ожидания', { skip: serverTestsSkip, timeout: 60_000 }, async (t) => {
  const fixture = await browserFixture(t);
  const run = waitingRunFixture(fixture.dataDir, fixture.project.path, {
    next: 'limit',
    waitId: 'WAIT-A',
    implAttemptsUsed: 1,
    implAttemptsLimit: 3,
    message: 'Причина A',
  });
  const store = fixture.core.kernel.store;
  const load = store.load.bind(store);
  let reads = 0;
  t.mock.method(store, 'load', (id: string) => {
    const current = load(id);
    if (id !== run.id || !current) return current;
    reads++;
    if (reads === 1) return current;
    return { ...current, waitId: 'WAIT-C', implAttemptsUsed: 3, message: 'Причина C' };
  });

  const changed = await postCore(fixture.browser, fixture.origin, 'runSnapshot', { args: [run.id] });
  assert.equal(changed.status, 409);
  const reply = await readCore(changed);
  assert.equal(reply.ok, false);
  if (!reply.ok) assert.equal(reply.error.code, 'snapshot-changed');

  const snapshot = await runSnapshot(fixture.browser, fixture.origin, run.id);
  assert.equal(snapshot.run.waitId, 'WAIT-C');
  assert.equal(snapshot.run.message, 'Причина C');
  assert.equal(snapshot.run.implAttemptsUsed, 3);
  assert.equal(snapshot.run.implAttemptsLimit, 3);
});

test('лимит: ещё попытка и остановка', { skip: serverTestsSkip, timeout: 120_000 }, async (t) => {
  const fake = fakeClaude({
    implement: (n, cwd) =>
      fs.writeFileSync(
        path.join(cwd, 'src/math.js'),
        `export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n// Попытка ${n}\n`,
      ),
    review: () => ({ blocking: [{ file: 'src/math.js', line: 2, message: 'Нужна другая реализация', origin: 'new' }], notes: [] }),
  });
  const fixture = await browserFixture(t, fake);
  const toLimit = async () => {
    const started = await fixture.host.startTask('p1', { task: 'Добавь mul', submissionId: crypto.randomUUID() });
    assert.equal(started.status, 'started');
    const runId = started.status === 'started' ? started.runId : '';
    const gate1 = await untilGate(fixture.core, runId, 'gate1');
    assert.equal(
      (await postDecision(fixture.browser, fixture.origin, runId, { expectedWaitId: gate1.waitId!, action: 'approve' })).status,
      200,
    );
    return untilGate(fixture.core, runId, 'limit');
  };

  const first = await toLimit();
  assert.equal(first.implAttemptsUsed, 3);
  assert.equal(first.implAttemptsLimit, 3);
  assert.equal(first.stuck, undefined);
  assert.ok(first.reviews.at(-1)!.blocking.every((item) => item.origin === 'new'));
  const firstSnapshot = await runSnapshot(fixture.browser, fixture.origin, first.id);
  assert.equal(firstSnapshot.run.implAttemptsUsed, 3);
  assert.equal(firstSnapshot.run.implAttemptsLimit, 3);
  assert.equal(firstSnapshot.run.next, 'limit');

  const retryFields = { expectedWaitId: first.waitId!, action: 'approve', comment: 'Попробуй ещё раз' };
  assert.equal((await postDecision(fixture.browser, fixture.origin, first.id, retryFields)).status, 200);
  const deadline = Date.now() + 10_000;
  while (fake.prompts().length < 4 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fake.prompts().length, 4);
  const retried = await coreValue<RunFile | null>(fixture.browser, fixture.origin, 'getRun', [first.id]);
  assert.equal(retried?.implAttemptsUsed, 4);
  assert.equal(retried?.implAttemptsLimit, 4);
  await untilGate(fixture.core, first.id, 'limit');

  const second = await toLimit();
  const stopFields = { expectedWaitId: second.waitId!, action: 'cancel' };
  assert.equal((await postDecision(fixture.browser, fixture.origin, second.id, stopFields)).status, 200);
  const stopped = await coreValue<RunFile | null>(fixture.browser, fixture.origin, 'getRun', [second.id]);
  assert.equal(stopped?.status, 'stopped');
  assert.equal(stopped?.gates.at(-1)?.decision, 'cancel');
  const repeatedStop = await postDecision(fixture.browser, fixture.origin, second.id, stopFields);
  assert.equal(repeatedStop.status, 409);
  const stoppedReply = await readCore(repeatedStop);
  assert.equal(stoppedReply.ok, false);
  if (!stoppedReply.ok) assert.equal(stoppedReply.error.code, 'wait-conflict');
  assert.equal(stopped?.gates.filter((gate) => gate.gate === 'limit').length, 1);

  const attempts = waitingRunFixture(fixture.dataDir, fixture.project.path, {
    next: 'limit',
    waitId: 'attempts-fixture',
    implAttemptsUsed: 3,
    implAttemptsLimit: 3,
    message: 'Попытки реализации исчерпаны',
  });
  const attemptsSnapshot = await runSnapshot(fixture.browser, fixture.origin, attempts.id);
  assert.equal(attemptsSnapshot.run.implAttemptsUsed, 3);
  assert.equal(attemptsSnapshot.run.implAttemptsLimit, 3);
  assert.equal(attemptsSnapshot.run.message, 'Попытки реализации исчерпаны');

  const loop = waitingRunFixture(fixture.dataDir, fixture.project.path, {
    next: 'limit',
    waitId: 'loop-fixture',
    implAttemptsUsed: 2,
    implAttemptsLimit: 3,
    stuck: { items: [{ file: null, line: null, message: 'Те же замечания' }] },
    message: 'Исполнитель и ревьюер ходят по кругу',
  });
  const loopSnapshot = await runSnapshot(fixture.browser, fixture.origin, loop.id);
  assert.equal(loopSnapshot.run.message, 'Исполнитель и ревьюер ходят по кругу');
  assert.equal(loopSnapshot.run.stuck?.items[0]?.message, 'Те же замечания');
});
