import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { RunFile } from './types.js';
import {
  Browser,
  configFor,
  coreValue,
  listen,
  postCore,
  postCoreRaw,
  readCore,
  serverTestsSkip,
  startTestHost,
  waitingRunFixture,
} from './server-testkit.test.js';
import { closeAllStreams } from './server/bridge-http.js';
import { createServerApp } from './server/main.js';

const linux = { skip: serverTestsSkip };

type Stand = Awaited<ReturnType<typeof startTestHost>>;
type Fixture = Stand & { origin: string; browser: Browser };

async function fixture(t: TestContext, opts: NonNullable<Parameters<typeof startTestHost>[0]> = {}): Promise<Fixture> {
  const stand = await startTestHost(opts);
  const origin = await listen(t, createServerApp(configFor(t, stand.dataDir, stand.project, stand.settings), stand.host));
  t.after(stand.close);
  t.after(() => closeAllStreams());
  const browser = new Browser();
  assert.equal((await browser.login(origin)).status, 303);
  return { ...stand, origin, browser };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' }).trim();
}

function finishedRun(stand: Stand, suffix = 'result'): RunFile {
  const repo = stand.project.path;
  const baseCommit = git(repo, 'rev-parse', 'HEAD');
  const branch = `purpleflow/${suffix}`;
  git(repo, 'checkout', '-q', '-b', branch);
  fs.writeFileSync(path.join(repo, `${suffix}.txt`), `содержимое ${suffix}\n`);
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', `Результат ${suffix}`);
  const commit = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'checkout', '-q', 'main');
  return waitingRunFixture(stand.dataDir, repo, {
    status: 'finished',
    next: 'gate2',
    branch,
    baseBranch: 'main',
    baseCommit,
    commit,
    workspace: 'branch',
    worktreePath: repo,
  });
}

async function dispatch(fixture: Fixture, command: unknown, requestId = crypto.randomUUID()) {
  const body = { args: [command], requestId };
  const response = await postCore(fixture.browser, fixture.origin, 'dispatch', body);
  return { response, reply: await readCore(response), body };
}

test('действия прогона: локальное слияние меняет Git и прогон, повтор сохраняет один исход', linux, async (t) => {
  const stand = await fixture(t);
  const run = finishedRun(stand);
  const branches = await coreValue<{ branches: string[]; suggested: string | null }>(stand.browser, stand.origin, 'listBranches', [run.id]);
  assert.equal(branches.suggested, 'main');
  assert.ok(branches.branches.includes('main'));
  const check = await coreValue<{ target: string; conflicts: string[] }>(stand.browser, stand.origin, 'mergeCheck', [run.id, 'main']);
  assert.equal(check.target, 'main');
  assert.deepEqual(check.conflicts, []);

  const requestId = crypto.randomUUID();
  const body = { args: [{ type: 'run.merge', runId: run.id, target: 'main' }], requestId };
  const [firstResponse, concurrentResponse] = await Promise.all([
    postCore(stand.browser, stand.origin, 'dispatch', body),
    postCore(stand.browser, stand.origin, 'dispatch', body),
  ]);
  assert.equal(firstResponse.status, 200);
  const first = await readCore(firstResponse);
  assert.deepEqual(first, { ok: true, result: { runId: run.id } });
  assert.deepEqual(await readCore(concurrentResponse), first);
  assert.deepEqual(await readCore(await postCore(stand.browser, stand.origin, 'dispatch', body)), first);

  const merged = await stand.core.getRun(run.id);
  assert.equal(merged?.merged?.into, 'main');
  assert.ok(merged?.merged?.commit);
  assert.equal(git(stand.project.path, 'rev-parse', 'main'), merged?.merged?.commit);
  assert.equal(fs.readFileSync(path.join(stand.project.path, 'result.txt'), 'utf8'), 'содержимое result\n');
});

test('действия прогона: пустая цель даёт ошибку ядра без изменения Git', linux, async (t) => {
  const stand = await fixture(t);
  const run = finishedRun(stand);
  const before = git(stand.project.path, 'rev-parse', 'main');
  const { response, reply } = await dispatch(stand, { type: 'run.merge', runId: run.id, target: '' });
  assert.equal(response.status, 200);
  assert.deepEqual(reply, { ok: false, error: { code: 'error', message: 'Выберите ветку' } });
  assert.equal(git(stand.project.path, 'rev-parse', 'main'), before);
  assert.equal((await stand.core.getRun(run.id))?.merged, undefined);
});

test('действия прогона: неверная форма и чужой прогон отклоняются до эффекта', linux, async (t) => {
  const stand = await fixture(t);
  const run = finishedRun(stand);
  let coreCalls = 0;
  stand.core.dispatch = async () => {
    coreCalls++;
    throw new Error('Ядро вызвано');
  };
  const invalid = [
    { type: 'run.merge', runId: run.id, target: null },
    { type: 'run.pr', runId: run.id },
    { type: 'run.prMerge', runId: run.id, expectedWaitId: 'лишний' },
    { type: 'run.delete', runId: run.id, deleteBranch: 'false' },
    { type: 'run.restore', runId: run.id, extra: true },
  ];
  for (const command of invalid) {
    const { response, reply } = await dispatch(stand, command);
    assert.equal(response.status, 400, JSON.stringify(command));
    assert.deepEqual(reply, { ok: false, error: { code: 'invalid', message: 'Некорректные аргументы вызова' } });
  }
  const extraArgument = await postCore(stand.browser, stand.origin, 'dispatch', {
    args: [{ type: 'run.restore', runId: run.id }, null],
    requestId: crypto.randomUUID(),
  });
  assert.equal(extraArgument.status, 400);
  assert.equal(coreCalls, 0);

  const foreign = await dispatch(stand, { type: 'run.merge', runId: crypto.randomUUID(), target: 'main' });
  assert.equal(foreign.response.status, 403);
  assert.deepEqual(foreign.reply, { ok: false, error: { code: 'forbidden', message: 'Нет доступа' } });
  const missingId = await postCoreRaw(stand.browser, stand.origin, 'dispatch', {
    args: [{ type: 'run.merge', runId: run.id, target: 'main' }],
  });
  assert.equal(missingId.status, 400);
  const staleWait = await postCoreRaw(stand.browser, stand.origin, 'dispatch', {
    args: [{ type: 'run.merge', runId: run.id, target: 'main' }],
    requestId: crypto.randomUUID(),
    expectedWaitId: 'старая-версия',
  });
  assert.equal(staleWait.status, 400);
});

test('действия прогона: статусы без PR сохраняют null по UUID и требуют журнал', linux, async (t) => {
  const stand = await fixture(t);
  const run = finishedRun(stand);
  for (const method of ['getPrStatus', 'getPrDetails']) {
    const body = { args: [run.id], requestId: crypto.randomUUID() };
    const first = await postCore(stand.browser, stand.origin, method, body);
    assert.equal(first.status, 200, method);
    assert.deepEqual(await readCore(first), { ok: true, result: null });
    const repeated = await postCore(stand.browser, stand.origin, method, body);
    assert.equal(repeated.status, 200);
    assert.deepEqual(await readCore(repeated), { ok: true, result: null });
    const withoutId = await postCoreRaw(stand.browser, stand.origin, method, { args: [run.id] });
    assert.equal(withoutId.status, 400);
  }
});

function worktreeRun(stand: Stand, suffix: string, partial: Partial<RunFile> = {}): RunFile {
  const repo = stand.project.path;
  const baseCommit = git(repo, 'rev-parse', 'HEAD');
  const branch = `purpleflow/${suffix}`;
  const worktreePath = path.join(stand.dataDir, 'worktrees', suffix);
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repo, 'worktree', 'add', '-q', '-b', branch, worktreePath);
  return waitingRunFixture(stand.dataDir, repo, {
    status: 'cancelled',
    branch,
    baseBranch: 'main',
    baseCommit,
    workspace: 'worktree',
    worktreePath,
    stop: { reason: 'cancelled', at: new Date().toISOString(), id: crypto.randomUUID() },
    ...partial,
    next: 'gate2',
  });
}

async function until(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test('действия прогона: удаление учитывает флаг ветки, повтор и конфликт UUID не имеют эффекта', linux, async (t) => {
  const stand = await fixture(t);
  const deletedEvents: string[] = [];
  stand.host.onCoreEvent((event) => {
    if (event.type === 'run.deleted') deletedEvents.push(event.runId);
  });
  for (const deleteBranch of [false, true]) {
    const run = worktreeRun(stand, `delete-${deleteBranch}`);
    const body = { args: [{ type: 'run.delete', runId: run.id, deleteBranch }], requestId: crypto.randomUUID() };
    const response = await postCore(stand.browser, stand.origin, 'dispatch', body);
    assert.equal(response.status, 200);
    const reply = await readCore(response);
    assert.deepEqual(reply, { ok: true, result: { runId: run.id } });
    assert.equal(await stand.core.getRun(run.id), null);
    assert.equal(fs.existsSync(run.worktreePath), false);
    assert.equal(git(stand.project.path, 'branch', '--list', run.branch) !== '', !deleteBranch);
    assert.ok(deletedEvents.includes(run.id));

    const repeated = await postCore(stand.browser, stand.origin, 'dispatch', body);
    assert.equal(repeated.status, 200);
    assert.deepEqual(await readCore(repeated), reply);
    const conflict = await postCore(stand.browser, stand.origin, 'dispatch', {
      args: [{ type: 'run.delete', runId: run.id, deleteBranch: !deleteBranch }],
      requestId: body.requestId,
    });
    assert.equal(conflict.status, 409);
    assert.equal(git(stand.project.path, 'branch', '--list', run.branch) !== '', !deleteBranch);
    const freshRestore = await dispatch(stand, { type: 'run.restore', runId: run.id });
    assert.equal(freshRestore.response.status, 403);
  }

  const open = finishedRun(stand, 'open-branch');
  git(stand.project.path, 'checkout', '-q', open.branch);
  const rejected = await dispatch(stand, { type: 'run.delete', runId: open.id, deleteBranch: true });
  assert.equal(rejected.response.status, 200);
  assert.equal(rejected.reply.ok, false);
  assert.ok(await stand.core.getRun(open.id));
  assert.equal(git(stand.project.path, 'branch', '--show-current'), open.branch);
});

test('действия прогона: восстановление возвращает отменённый прогон на то же решение', linux, async (t) => {
  const stand = await fixture(t);
  const run = worktreeRun(stand, 'restore');
  const { response, reply } = await dispatch(stand, { type: 'run.restore', runId: run.id });
  assert.equal(response.status, 200);
  assert.deepEqual(reply, { ok: true, result: { runId: run.id } });
  const restored = await stand.core.getRun(run.id);
  assert.equal(restored?.id, run.id);
  assert.equal(restored?.status, 'waiting');
  assert.equal(restored?.next, 'gate2');
  assert.equal(restored?.stop, undefined);
  assert.equal(fs.existsSync(run.worktreePath), true);

  const second = await dispatch(stand, { type: 'run.restore', runId: run.id });
  assert.equal(second.response.status, 200);
  assert.equal(second.reply.ok, false);

  const gone = worktreeRun(stand, 'restore-gone');
  fs.rmSync(gone.worktreePath, { recursive: true, force: true });
  const missing = await dispatch(stand, { type: 'run.restore', runId: gone.id });
  assert.equal(missing.response.status, 200);
  assert.equal(missing.reply.ok, false);
  if (!missing.reply.ok) assert.match(missing.reply.error.message, /Рабочая копия прогона уже удалена/);
  assert.equal((await stand.core.getRun(gone.id))?.status, 'cancelled');
});

test('действия прогона: ожидающая лок команда заново проверяет доступ после удаления', linux, async (t) => {
  const stand = await fixture(t);
  const run = worktreeRun(stand, 'locked-delete');
  let entered = () => {};
  let release = () => {};
  const started = new Promise<void>((resolve) => (entered = resolve));
  const gate = new Promise<void>((resolve) => (release = resolve));
  let deleteCalls = 0;
  stand.core.dispatch = async (command) => {
    if (command.type === 'run.delete') {
      deleteCalls++;
      return { runId: command.runId };
    }
    entered();
    await gate;
    stand.core.kernel.store.forget(run.id);
    return { runId: run.id };
  };
  const firstBody = { args: [{ type: 'run.merge', runId: run.id, target: 'main' }], requestId: crypto.randomUUID() };
  const secondBody = { args: [{ type: 'run.delete', runId: run.id, deleteBranch: false }], requestId: crypto.randomUUID() };
  const firstPromise = postCore(stand.browser, stand.origin, 'dispatch', firstBody);
  await started;
  const secondPromise = postCore(stand.browser, stand.origin, 'dispatch', secondBody);
  await until(
    () => fs.existsSync(path.join(stand.dataDir, 'server', 'calls', secondBody.requestId)),
    'вторая команда не записана в журнал',
  );
  release();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  assert.equal(first.status, 200);
  assert.equal(second.status, 403);
  assert.deepEqual(await readCore(second), { ok: false, error: { code: 'forbidden', message: 'Нет доступа' } });
  assert.equal(deleteCalls, 0);
  assert.equal(firstPromise !== secondPromise, true);
});

interface ProviderStand extends Fixture {
  root: string;
  callsFile: string;
  viewFile: string;
  statusError: string;
  viewRelease: string;
  agentEnv: NodeJS.ProcessEnv;
}

async function githubFixture(t: TestContext): Promise<ProviderStand> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join('/tmp/', 'pf-actions-github-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  fs.mkdirSync(remote, { recursive: true });
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', 'https://github.com/acme/app.git');
  git(repo, 'config', 'remote.origin.pushurl', remote);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'push', '-q', 'origin', 'main');

  const callsFile = path.join(root, 'gh-calls');
  const viewFile = path.join(root, 'view.json');
  const statusError = path.join(root, 'status-error');
  const viewDelay = path.join(root, 'view-delay');
  const viewRelease = path.join(root, 'view-release');
  const url = 'https://github.com/acme/app/pull/7';
  const writeView = (state = 'OPEN') =>
    fs.writeFileSync(
      viewFile,
      JSON.stringify({
        number: 7,
        state,
        isDraft: false,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        reviewDecision: '',
        statusCheckRollup: [],
        mergeCommit: state === 'MERGED' ? { oid: 'merge-commit' } : null,
        url,
      }),
    );
  writeView();
  fs.writeFileSync(
    path.join(bin, 'gh'),
    `#!/bin/sh
echo "$*" >> "${callsFile}"
case "$1 $2" in
  "auth status") exit 0 ;;
  "pr create") echo "${url}"; exit 0 ;;
  "pr merge") touch "${root}/merge-effect"; "${process.execPath}" -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({number:7,state:"MERGED",isDraft:false,mergeable:"MERGEABLE",mergeStateStatus:"CLEAN",reviewDecision:"",statusCheckRollup:[],mergeCommit:{oid:"merge-commit"},url:process.argv[2]}))' "${viewFile}" "${url}"; exit 0 ;;
  "pr view")
    if [ -f "${viewDelay}" ]; then while [ ! -f "${viewRelease}" ]; do sleep 0.02; done; fi
    if [ -f "${statusError}" ]; then echo 'статус недоступен' >&2; exit 1; fi
    cat "${viewFile}"; exit 0 ;;
  "api graphql") echo '{"data":{"repository":{"pullRequest":{"title":"PR","reviews":{"nodes":[]},"comments":{"nodes":[]},"reviewThreads":{"nodes":[]}}}}}'; exit 0 ;;
  *) echo "неизвестная команда gh: $*" >&2; exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const agentEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, GIT_TERMINAL_PROMPT: '0' };
  const stand = await fixture(t, { project: { path: repo }, agentEnv });
  return { ...stand, root, callsFile, viewFile, statusError, viewRelease, agentEnv };
}

function callLines(file: string): string[] {
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
}

test('действия прогона: GitHub PR создаётся и вливается один раз, статус синхронизирует прогон', linux, async (t) => {
  const stand = await githubFixture(t);
  const run = finishedRun(stand, 'github-result');
  assert.equal(await coreValue(stand.browser, stand.origin, 'prReady', [run.id]), null);
  const empty = await dispatch(stand, { type: 'run.pr', runId: run.id, base: '' });
  assert.equal(empty.response.status, 200);
  assert.equal(empty.reply.ok, false);
  assert.equal((await stand.core.getRun(run.id))?.pr, undefined);
  assert.equal(git(path.join(stand.root, 'remote.git'), 'branch', '--list', run.branch), '');

  const body = { args: [{ type: 'run.pr', runId: run.id, base: 'main' }], requestId: crypto.randomUUID() };
  const [created, concurrent] = await Promise.all([
    postCore(stand.browser, stand.origin, 'dispatch', body),
    postCore(stand.browser, stand.origin, 'dispatch', body),
  ]);
  assert.equal(created.status, 200);
  assert.deepEqual(await readCore(created), { ok: true, result: { runId: run.id } });
  assert.deepEqual(await readCore(concurrent), { ok: true, result: { runId: run.id } });
  assert.ok(git(path.join(stand.root, 'remote.git'), 'rev-parse', run.branch));
  const withPr = await stand.core.getRun(run.id);
  assert.deepEqual([withPr?.pr?.number, withPr?.pr?.base, withPr?.pr?.kind, withPr?.pr?.host], [7, 'main', 'github', 'github.com']);
  assert.equal(callLines(stand.callsFile).filter((line) => line.startsWith('pr create')).length, 1);

  const duplicate = await dispatch(stand, { type: 'run.pr', runId: run.id, base: 'main' });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.reply.ok, false);
  assert.equal(callLines(stand.callsFile).filter((line) => line.startsWith('pr create')).length, 1);

  const statusBody = { args: [run.id], requestId: crypto.randomUUID() };
  const openStatus = await postCore(stand.browser, stand.origin, 'getPrStatus', statusBody);
  const openReply = await readCore<{ state: string }>(openStatus);
  assert.equal(openReply.ok && openReply.result.state, 'OPEN');
  fs.writeFileSync(stand.viewFile, fs.readFileSync(stand.viewFile, 'utf8').replace('OPEN', 'CLOSED'));
  const repeatedStatus = await postCore(stand.browser, stand.origin, 'getPrStatus', statusBody);
  assert.deepEqual(await readCore(repeatedStatus), openReply);
  assert.equal(callLines(stand.callsFile).filter((line) => line.startsWith('pr view')).length, 1);

  const details = await postCore(stand.browser, stand.origin, 'getPrDetails', { args: [run.id], requestId: crypto.randomUUID() });
  assert.equal(details.status, 200);
  assert.equal((await readCore<{ title: string }>(details)).ok, true);

  const mergeBody = { args: [{ type: 'run.prMerge', runId: run.id }], requestId: crypto.randomUUID() };
  const merged = await postCore(stand.browser, stand.origin, 'dispatch', mergeBody);
  assert.equal(merged.status, 200);
  assert.deepEqual(await readCore(merged), { ok: true, result: { runId: run.id } });
  const afterMerge = await stand.core.getRun(run.id);
  assert.deepEqual([afterMerge?.merged?.into, afterMerge?.merged?.commit], ['main', 'merge-commit']);
  assert.equal(callLines(stand.callsFile).filter((line) => line.startsWith('pr merge')).length, 1);
  assert.deepEqual(await readCore(await postCore(stand.browser, stand.origin, 'dispatch', mergeBody)), {
    ok: true,
    result: { runId: run.id },
  });
  assert.equal(callLines(stand.callsFile).filter((line) => line.startsWith('pr merge')).length, 1);
  const freshStatus = await coreValue<{ state: string }>(stand.browser, stand.origin, 'getPrStatus', [run.id]);
  assert.equal(freshStatus.state, 'MERGED');
});

async function restartProvider(t: TestContext, previous: ProviderStand): Promise<ProviderStand> {
  await previous.close();
  const stand = await fixture(t, {
    dataDir: previous.dataDir,
    project: previous.project,
    settings: previous.settings,
    agentEnv: previous.agentEnv,
  });
  return { ...previous, ...stand };
}

test('действия прогона: pending после слияния PR не повторяет CLI, свежий статус подтверждает эффект', linux, async (t) => {
  let stand = await githubFixture(t);
  const run = finishedRun(stand, 'pending-merge');
  stand.core.kernel.save({
    ...run,
    pr: {
      url: 'https://github.com/acme/app/pull/7',
      number: 7,
      base: 'main',
      createdAt: new Date().toISOString(),
      kind: 'github',
      host: 'github.com',
    },
  });
  fs.writeFileSync(stand.statusError, '1');
  fs.writeFileSync(path.join(stand.root, 'view-delay'), '1');
  const requestId = crypto.randomUUID();
  const body = { args: [{ type: 'run.prMerge', runId: run.id }], requestId };
  const responsePromise = postCore(stand.browser, stand.origin, 'dispatch', body);
  await until(() => fs.existsSync(path.join(stand.root, 'merge-effect')), 'фейк не отметил слияние');
  const ledgerFile = path.join(stand.dataDir, 'server', 'calls', requestId);
  const pendingFile = path.join(stand.root, 'pending-call');
  fs.renameSync(ledgerFile, pendingFile);
  fs.mkdirSync(ledgerFile);
  fs.writeFileSync(stand.viewRelease, '1');
  const response = await responsePromise;
  assert.equal(response.status, 409);
  assert.deepEqual(await readCore(response), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal(callLines(stand.callsFile).filter((line) => line.startsWith('pr merge')).length, 1);
  fs.rmdirSync(ledgerFile);
  fs.renameSync(pendingFile, ledgerFile);

  stand = await restartProvider(t, stand);
  const repeated = await postCore(stand.browser, stand.origin, 'dispatch', body);
  assert.equal(repeated.status, 409);
  assert.deepEqual(await readCore(repeated), { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } });
  assert.equal(callLines(stand.callsFile).filter((line) => line.startsWith('pr merge')).length, 1);
  fs.rmSync(stand.statusError);
  const status = await coreValue<{ state: string }>(stand.browser, stand.origin, 'getPrStatus', [run.id]);
  assert.equal(status.state, 'MERGED');
  assert.equal((await stand.core.getRun(run.id))?.merged?.commit, 'merge-commit');
  assert.equal(callLines(stand.callsFile).filter((line) => line.startsWith('pr merge')).length, 1);
});

test('действия прогона: self-hosted GitLab создаёт и вливает MR с явным hostname', linux, async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join('/tmp/', 'pf-actions-gitlab-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = 'git.company.ru';
  const repo = path.join(root, 'repo');
  const remote = path.join(root, 'remote.git');
  const bin = path.join(root, 'bin');
  fs.mkdirSync(repo);
  fs.mkdirSync(bin);
  fs.mkdirSync(remote, { recursive: true });
  git(remote, 'init', '-q', '--bare', '-b', 'main');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', `https://${host}/acme/app.git`);
  git(repo, 'config', 'remote.origin.pushurl', remote);
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-qm', 'init');
  git(repo, 'push', '-q', 'origin', 'main');
  const callsFile = path.join(root, 'glab-calls');
  const mrFile = path.join(root, 'mr.json');
  const url = `https://${host}/acme/app/-/merge_requests/3`;
  const writeMr = (state = 'opened') =>
    fs.writeFileSync(
      mrFile,
      JSON.stringify({
        iid: 3,
        title: 'MR',
        web_url: url,
        state,
        detailed_merge_status: 'mergeable',
        head_pipeline: null,
        merge_commit_sha: state === 'merged' ? 'mr-merge-commit' : null,
      }),
    );
  writeMr();
  fs.writeFileSync(
    path.join(bin, 'glab'),
    `#!/bin/sh
echo "$*" >> "${callsFile}"
case "$*" in
  *"auth status"*) exit 0 ;;
  *"-X POST"*merge_requests*) echo '{"web_url":"${url}","iid":3}'; exit 0 ;;
  *"-X PUT"*"/merge"*) "${process.execPath}" -e 'require("fs").writeFileSync(process.argv[1], JSON.stringify({iid:3,title:"MR",web_url:process.argv[2],state:"merged",detailed_merge_status:"mergeable",head_pipeline:null,merge_commit_sha:"mr-merge-commit"}))' "${mrFile}" "${url}"; echo '{}'; exit 0 ;;
  *"/discussions"*) echo '[]'; exit 0 ;;
  *merge_requests/3*) cat "${mrFile}"; exit 0 ;;
  *) echo "неизвестная команда glab: $*" >&2; exit 2 ;;
esac
`,
    { mode: 0o755 },
  );
  const agentEnv = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ''}`, GIT_TERMINAL_PROMPT: '0' };
  const stand = await fixture(t, { project: { path: repo }, agentEnv });
  stand.core.kernel.store.writeProject(repo, { forge: { kind: 'gitlab', host } } as never);
  const run = finishedRun(stand, 'gitlab-result');
  assert.equal(await coreValue(stand.browser, stand.origin, 'prReady', [run.id]), null);
  const created = await dispatch(stand, { type: 'run.pr', runId: run.id, base: 'main' });
  assert.equal(created.response.status, 200);
  assert.deepEqual(created.reply, { ok: true, result: { runId: run.id } });
  assert.ok(git(remote, 'rev-parse', run.branch));
  const withMr = await stand.core.getRun(run.id);
  assert.deepEqual([withMr?.pr?.number, withMr?.pr?.kind, withMr?.pr?.host], [3, 'gitlab', host]);
  const merged = await dispatch(stand, { type: 'run.prMerge', runId: run.id });
  assert.equal(merged.response.status, 200);
  assert.deepEqual(merged.reply, { ok: true, result: { runId: run.id } });
  assert.equal((await stand.core.getRun(run.id))?.merged?.commit, 'mr-merge-commit');
  assert.equal(callLines(callsFile).filter((line) => line.includes('-X PUT') && line.endsWith('/merge')).length, 1);
  assert.ok(callLines(callsFile).every((line) => line.includes(`--hostname ${host}`)));
  const status = await coreValue<{ state: string }>(stand.browser, stand.origin, 'getPrStatus', [run.id]);
  assert.equal(status.state, 'MERGED');
});
