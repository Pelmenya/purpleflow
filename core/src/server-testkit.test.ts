import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TestContext } from 'node:test';
import { emptyUsage, type AgentResult } from './agents/common.js';
import { loadLoginShellEnv, prependPath } from './env.js';
import type { CoreSettings, GateId, RunFile } from './types.js';
import type { CoreCommand } from './model/protocol.js';
import type { Orchestrator } from './orchestrator.js';
import type { CoreOptions } from './runtime.js';
import type { ServerConfig, ServerProject } from './server/config.js';
import { CORE_CALLS, COMMAND_KINDS } from './server/call-registry.js';
import { startHost, type Host } from './server/host.js';
import { hashSecret } from './server/secret.js';
import { RunStore } from './store.js';

export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const PROMPTS = path.join(ROOT, 'core', 'prompts');
const env = prependPath(loadLoginShellEnv(), path.join(ROOT, 'node_modules', '.bin'));
export const PUBLIC_ORIGIN = 'https://purpleflow.example';
const SECRET = 'секрет владельца';

export function makeWebDir(t: TestContext): string {
  const webDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-web-'));
  t.after(() => fs.rmSync(webDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(webDir, 'index.html'), '<!doctype html><html><body><div id="root"></div></body></html>');
  fs.writeFileSync(path.join(webDir, 'login.html'), '<!doctype html><html><body>Вход веб-сборки</body></html>');
  return webDir;
}

export function configFor(t: TestContext, dataDir: string, project: ServerProject, settings?: CoreSettings): ServerConfig {
  const secretFile = path.join(dataDir, 'secret');
  if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, hashSecret(SECRET), { mode: 0o600 });
  return {
    dataDir,
    promptsDir: PROMPTS,
    projects: [project],
    publicOrigin: PUBLIC_ORIGIN,
    port: 0,
    secretFile,
    webDir: makeWebDir(t),
    settings: settings ?? {
      toolPaths: {},
      enabledAgents: ['claude'],
      proxy: { baseUrl: '', apiKey: '' },
      models: { planner: '', executor: '', reviewer: '' },
      agents: { planner: 'claude', executor: 'claude', reviewer: 'claude' },
      agentTimeoutMin: 1,
      testTimeoutMin: 1,
      maxParallel: 1,
    },
  };
}

export async function openServer(handler: http.RequestListener): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  let closing: Promise<void> | undefined;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close() {
      if (!server.listening) return Promise.resolve();
      closing ??= new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      });
      return closing;
    },
  };
}

export async function listen(t: TestContext, handler: http.RequestListener): Promise<string> {
  const server = await openServer(handler);
  t.after(server.close);
  return server.origin;
}

export function dropFirstCoreResponse(handler: http.RequestListener, method: string, onDrop?: () => void): http.RequestListener {
  let dropped = false;
  return (req, res) => {
    if (dropped || req.method !== 'POST' || (req.url ?? '').split('?', 1)[0] !== `/api/core/${method}`) {
      handler(req, res);
      return;
    }
    dropped = true;
    res.end = (() => {
      onDrop?.();
      res.destroy();
      return res;
    }) as typeof res.end;
    handler(req, res);
  };
}

export class Browser {
  private cookie = '';

  get sessionToken(): string {
    return this.cookie.replace(/^pf_session=/, '');
  }

  async request(origin: string, route: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookie) headers.set('Cookie', this.cookie);
    if ((init.method ?? 'GET').toUpperCase() === 'POST' && !headers.has('Origin')) headers.set('Origin', PUBLIC_ORIGIN);
    const response = await fetch(`${origin}${route}`, { redirect: 'manual', ...init, headers });
    const cookie = response.headers.get('set-cookie');
    if (cookie) this.cookie = cookie.split(';', 1)[0] ?? '';
    return response;
  }

  login(origin: string, returnTo = '/'): Promise<Response> {
    return this.request(origin, '/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret: SECRET, returnTo }),
    });
  }
}

export type CoreReply<T = unknown> = { ok: true; result: T } | { ok: false; error: { code: string; message: string } };

function isWriteCall(method: string, body: unknown): boolean {
  if (method === 'dispatch') {
    const args = Array.isArray(body) ? body : body && typeof body === 'object' ? (body as { args?: unknown }).args : undefined;
    const type = Array.isArray(args) ? (args[0] as { type?: unknown } | undefined)?.type : undefined;
    if (typeof type === 'string' && Object.hasOwn(COMMAND_KINDS, type)) {
      return COMMAND_KINDS[type as keyof typeof COMMAND_KINDS] === 'write';
    }
    return true;
  }
  return Object.hasOwn(CORE_CALLS, method) && CORE_CALLS[method as keyof typeof CORE_CALLS].kind === 'write';
}

export function postCore(
  browser: Pick<Browser, 'request'>,
  origin: string,
  method: string,
  body: unknown = [],
  headers?: HeadersInit,
): Promise<Response> {
  let envelope = Array.isArray(body) ? { args: body } : body;
  if (isWriteCall(method, body) && envelope && typeof envelope === 'object' && !Array.isArray(envelope)) {
    if (!Object.hasOwn(envelope, 'requestId')) envelope = { ...envelope, requestId: crypto.randomUUID() };
  }
  return postCoreRaw(browser, origin, method, envelope, headers);
}

export async function postCoreRaw(
  browser: Pick<Browser, 'request'>,
  origin: string,
  method: string,
  body: unknown = [],
  headers?: HeadersInit,
  signal?: AbortSignal,
): Promise<Response> {
  return browser.request(origin, `/api/core/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain; charset=utf-8', Origin: PUBLIC_ORIGIN, ...headers },
    body: await (await import('devalue')).stringify(body),
    signal,
  });
}

export async function readCore<T>(response: Response): Promise<CoreReply<T>> {
  return (await import('devalue')).parse(await response.text()) as CoreReply<T>;
}

export async function coreValue<T>(browser: Pick<Browser, 'request'>, origin: string, method: string, args: unknown[] = []): Promise<T> {
  const response = await postCore(browser, origin, method, { args });
  assert.equal(response.status, 200);
  const reply = await readCore<T>(response);
  if (!reply.ok) assert.fail(`Мост ${method}: ${reply.error.code}: ${reply.error.message}`);
  return reply.result;
}

export function postDecision(
  browser: Pick<Browser, 'request'>,
  origin: string,
  runId: string,
  fields: Record<string, string>,
): Promise<Response> {
  const answers: { q: string; a: string }[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const match = /^answers\[(\d+)]\[(q|a)]$/.exec(key);
    if (!match) continue;
    const index = Number(match[1]);
    answers[index] ??= { q: '', a: '' };
    answers[index][match[2] as 'q' | 'a'] = value;
  }
  let command: CoreCommand;
  if (fields.action === 'answer' || fields.action === 'skip') {
    command = { type: 'gate.answer', runId, answers: fields.action === 'answer' ? answers : [] };
  } else if (fields.action === 'approve') {
    command = { type: 'gate.approve', runId, comment: fields.comment };
  } else if (fields.action === 'reject') {
    command = { type: 'gate.reject', runId, comment: fields.comment ?? '' };
  } else if (fields.action === 'cancel') {
    command = { type: 'gate.cancel', runId };
  } else {
    throw new Error(`Неизвестное действие: ${fields.action}`);
  }
  assert.ok(fields.expectedWaitId);
  return postCore(browser, origin, 'dispatch', { args: [command], expectedWaitId: fields.expectedWaitId });
}

export const hasOpenspec = (() => {
  try {
    execFileSync('openspec', ['--version'], { env, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

export const serverTestsSkip = process.platform !== 'linux' || !hasOpenspec;

export function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-pipe-'));
  const g = (...a: string[]) => execFileSync('git', a, { cwd: dir });
  g('init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.mkdirSync(path.join(dir, 'test'));
  fs.writeFileSync(path.join(dir, 'package.json'), '{ "name": "p", "type": "module" }\n');
  fs.writeFileSync(path.join(dir, 'src/math.js'), 'export const add = (a, b) => a + b;\n');
  fs.writeFileSync(
    path.join(dir, 'test/math.test.js'),
    "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/math.js';\ntest('add', () => assert.equal(add(2, 3), 5));\n",
  );
  g('add', '-A');
  g('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init');
  return dir;
}

export const ok = (text: string): AgentResult => ({ ok: true, text, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } });

/** Фейковый claude: отвечает по роли (видно по промпту) и пишет файлы, как настоящий агент. */
export function fakeClaude(script: {
  implement: (n: number, cwd: string, prompt: string) => void;
  review: (n: number) => object;
  manager?: (prompt: string) => string;
  checks?: string;
  questions?: { q: string; options?: string[]; why?: string }[];
  proposal?: string;
}) {
  let impl = 0;
  let rev = 0;
  const prompts: string[] = [];
  const plans: string[] = [];
  const codeReviews: string[] = [];
  const fn = async (o: { prompt: string; cwd: string; systemPrompt?: string }): Promise<AgentResult> => {
    const p = o.prompt;
    const sys = o.systemPrompt ?? '';
    if (/Ты — менеджер прогона/.test(p)) return ok(script.manager?.(p) ?? '{"reply": "Всё идёт по плану.", "action": null}');
    if (/Перед планом проверь/.test(p)) return ok(JSON.stringify({ questions: script.questions ?? [] }));
    if (/второй, независимый ревьюер/.test(p)) return ok('{"items":[{"index":1,"verdict":"confirmed","reason":"сценарий есть"}]}');
    if (/ревьюер кода в PurpleFlow/.test(p)) {
      codeReviews.push(p);
      rev++;
      return ok(JSON.stringify(script.review(rev)));
    }
    if (/ревьюер в конвейере PurpleFlow/.test(p)) {
      rev++;
      return ok(JSON.stringify(script.review(rev)));
    }
    if (/планировщик/.test(sys)) {
      plans.push(p);
      const id = p.match(/используй ровно его\): `([^`]+)`/)![1];
      const d = path.join(o.cwd, 'openspec', 'changes', id);
      fs.mkdirSync(path.join(d, 'specs', 'calc'), { recursive: true });
      fs.writeFileSync(
        path.join(d, 'proposal.md'),
        script.proposal ??
          '# Умножение\n\n## Why\nНужно умножать два числа, сейчас есть только сложение, и это неудобно.\n\n## What Changes\n- mul\n\n## Impact\n- `src/math.js`\n\n## Invariants\n- add работает\n' +
            (script.checks ? `\n## Checks\n- \`${script.checks}\`\n` : ''),
      );
      fs.writeFileSync(path.join(d, 'tasks.md'), '## 1. Код\n- [ ] 1.1 mul в src/math.js\n- [ ] 1.2 тест\n');
      fs.writeFileSync(
        path.join(d, 'specs', 'calc', 'spec.md'),
        '## ADDED Requirements\n### Requirement: Умножение\nКалькулятор SHALL умножать.\n\n#### Scenario: Два числа\n- **WHEN** mul(2, 3)\n- **THEN** 6\n',
      );
      return ok('План готов.');
    }
    if (/исполнитель/.test(sys) || /Реализуй изменение|Продолжаем то же изменение/.test(p)) {
      impl++;
      prompts.push(p);
      script.implement(impl, o.cwd, p);
      return ok(`Попытка ${impl} сделана.`);
    }
    return ok('{}');
  };
  return { fn, prompts: () => prompts, plans: () => plans, reviews: () => rev, codeReviews: () => codeReviews };
}

export async function untilGate(core: Orchestrator, runId: string, gate: string, timeoutMs = 60_000): Promise<RunFile> {
  const t0 = Date.now();
  for (;;) {
    const r = (await core.getRun(runId))!;
    if (r.status === 'waiting' && r.next === gate) return r;
    if (r.status === 'stopped' || r.status === 'finished' || r.status === 'cancelled')
      throw new Error(`прогон остановился: ${r.message ?? r.status} (next=${r.next})`);
    if (Date.now() - t0 > timeoutMs) throw new Error(`не дождались ${gate}, сейчас ${r.next}/${r.status}`);
    await new Promise((res) => setTimeout(res, 100));
  }
}

export function waitingRunFixture(dataDir: string, projectPath: string, partial: Partial<RunFile> & { next: GateId }): RunFile {
  const id = partial.id ?? crypto.randomUUID();
  const startedAt = new Date().toISOString();
  const run: RunFile = {
    version: 2,
    id,
    changeId: `server-${id}`,
    title: 'Ожидающий прогон',
    task: 'Сделай задачу',
    projectPath,
    worktreePath: projectPath,
    branch: 'main',
    baseCommit: 'base',
    testCommand: 'node --test',
    mode: 'task',
    workspace: 'worktree',
    models: { planner: '', executor: '', reviewer: '' },
    agents: { planner: 'claude', executor: 'claude', reviewer: 'claude' },
    status: 'waiting',
    waitId: crypto.randomUUID(),
    attempts: [{ stage: partial.next, attempt: 1, status: 'running', startedAt }],
    planRetries: 0,
    implAttemptsUsed: 0,
    implAttemptsLimit: 3,
    tests: [],
    reviews: [],
    gates: [],
    totals: emptyUsage(),
    createdAt: startedAt,
    updatedAt: startedAt,
    ...partial,
    next: partial.next,
  };
  new RunStore(dataDir).save(run);
  return run;
}

export function makeServerStand(t: TestContext, opts: { testCommand?: string } = {}) {
  const sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-server-')));
  const root = path.join(sandbox, 'checkout');
  const dataDir = path.join(sandbox, 'data');
  const bin = path.join(sandbox, 'bin');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(bin, { recursive: true });

  const delayFile = path.join(sandbox, 'delay-ms');
  const fakeLog = path.join(sandbox, 'fake-claude.jsonl');
  fs.writeFileSync(delayFile, '0');
  const claude = path.join(bin, 'claude');
  const fake = fileURLToPath(new URL('../../app/e2e/fake-claude.mjs', import.meta.url));
  fs.writeFileSync(
    claude,
    `#!/bin/sh\nFAKE_CLAUDE_DELAY_MS="$(cat "${delayFile}")" FAKE_CLAUDE_LOG="${fakeLog}" exec "${process.execPath}" "${fake}" "$@"\n`,
    { mode: 0o755 },
  );

  const git = (...args: string[]) => execFileSync('git', args, { cwd: root });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'server@example.test');
  git('config', 'user.name', 'Server test');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src/math.js'), 'export const add = (a, b) => a + b;\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{ "name": "server-stand", "type": "module" }\n');
  git('add', '-A');
  git('commit', '-qm', 'Начало');

  const project: ServerProject = { id: 'p1', path: root, testCommand: opts.testCommand ?? 'node --version' };
  const secretFile = path.join(dataDir, 'secret');
  if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, hashSecret(SECRET), { mode: 0o600 });
  const configFile = path.join(sandbox, 'server.json');
  fs.writeFileSync(
    configFile,
    JSON.stringify({
      dataDir,
      promptsDir: PROMPTS,
      projects: [project],
      publicOrigin: PUBLIC_ORIGIN,
      port: 43_210,
      secretFile,
      webDir: makeWebDir(t),
      settings: {
        toolPaths: { claude, openspec: path.join(ROOT, 'node_modules', '.bin', 'openspec') },
        agents: { planner: 'claude', executor: 'claude', reviewer: 'claude' },
        enabledAgents: ['claude'],
        agentTimeoutMin: 1,
        testTimeoutMin: 1,
      },
    }),
  );
  return { root, dataDir, configFile, project, delayFile, fakeLog };
}

export async function startTestHost(
  opts: {
    dataDir?: string;
    runners?: CoreOptions['runners'];
    settings?: CoreSettings;
    settingsKeyFile?: string;
    project?: Partial<ServerProject>;
    projects?: ServerProject[];
    agentEnv?: NodeJS.ProcessEnv;
    onCore?: (core: Orchestrator) => void;
  } = {},
): Promise<{
  host: Host;
  core: Orchestrator;
  dataDir: string;
  project: ServerProject;
  settings: CoreSettings;
  close: () => Promise<void>;
}> {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-bin-'));
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\necho "claude 1.0.0"\n', { mode: 0o755 });
  const settings: CoreSettings = {
    toolPaths: { claude: path.join(bin, 'claude') },
    proxy: { baseUrl: '', apiKey: '' },
    models: { planner: '', executor: '', reviewer: '' },
    agents: { planner: 'claude', executor: 'claude', reviewer: 'claude' },
    enabledAgents: ['claude'],
    agentTimeoutMin: 5,
    testTimeoutMin: 2,
    maxParallel: 2,
    ...opts.settings,
  };
  const dataDir = opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-data-'));
  const project: ServerProject = {
    id: opts.project?.id ?? 'p1',
    path: opts.project?.path ?? makeRepo(),
    testCommand: opts.project?.testCommand ?? 'node --test',
    setupCommand: opts.project?.setupCommand,
    lintCommand: opts.project?.lintCommand,
  };
  let core!: Orchestrator;
  const host = await startHost({
    dataDir,
    promptsDir: PROMPTS,
    projects: opts.projects ?? [project],
    settings,
    settingsKeyFile: opts.settingsKeyFile,
    agentEnv: opts.agentEnv ?? env,
    runners: opts.runners,
    onCore: (value) => {
      core = value;
      opts.onCore?.(value);
    },
  });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closing ??= host.close();
    return closing;
  };
  return { host, core, dataDir, project, settings, close };
}

export async function spawnService(stand: ReturnType<typeof makeServerStand>): Promise<{
  proc: ChildProcess;
  origin: string;
  stop: () => Promise<void>;
}> {
  const config = JSON.parse(fs.readFileSync(stand.configFile, 'utf8')) as ServerConfig;
  const reservation = http.createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const address = reservation.address();
  assert.ok(address && typeof address === 'object');
  config.port = address.port;
  await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())));
  fs.writeFileSync(stand.configFile, JSON.stringify(config));
  const proc = spawn(process.execPath, [path.join(ROOT, 'core', 'dist', 'server', 'main.js'), '--config', stand.configFile], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const origin = `http://127.0.0.1:${config.port}`;
  let output = '';
  proc.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  proc.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = once(proc, 'exit').then(() => undefined);
  const deadline = Date.now() + 30_000;
  for (;;) {
    if (proc.exitCode !== null || proc.signalCode !== null) throw new Error(`Служба завершилась при запуске:\n${output}`);
    try {
      const response = await fetch(`${origin}/login`, { signal: AbortSignal.timeout(1000) });
      if (response.status === 200) break;
    } catch {
      // Служба ещё не слушает порт или восстанавливает прогоны.
    }
    if (Date.now() > deadline) {
      proc.kill('SIGKILL');
      await exited;
      throw new Error(`Служба не открыла /login:\n${output}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return exited;
      proc.kill('SIGTERM');
      const timeout = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      }, 10_000);
      try {
        await exited;
      } finally {
        clearTimeout(timeout);
      }
    })();
    return stopping;
  };
  return { proc, origin, stop };
}
