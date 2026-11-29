import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Route } from '@playwright/test';
import type { RunFile } from '@purpleflow/core';
import { parse, stringify } from 'devalue';
import { makeSandbox, type Sandbox } from './harness';
import { startWebService, type WebService } from './web-service';

test.skip(process.platform !== 'linux', 'Веб-служба поддерживается только на Linux');

type CoreReply = { ok: true; result: { runId: string } } | { ok: false; error: { message: string } };

async function login(service: WebService): Promise<string> {
  const response = await fetch(`${service.origin}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: service.origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ secret: service.secret, returnTo: '/' }),
  });
  expect(response.status).toBe(303);
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  expect(cookie).toMatch(/^pf_session=/);
  return cookie!;
}

async function readServiceSettings(service: WebService): Promise<{ maxParallel: number }> {
  const response = await fetch(`${service.origin}/api/settings`, { headers: { Cookie: await login(service) } });
  expect(response.status).toBe(200);
  return JSON.parse(await response.text()) as { maxParallel: number };
}

function readRun(box: Sandbox, runId: string): RunFile {
  const file = path.join(box.profile, 'data', 'runs', `${runId}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as RunFile;
}

function writeRun(box: Sandbox, run: RunFile): void {
  const index = JSON.parse(fs.readFileSync(path.join(box.profile, 'data', 'runs.json'), 'utf8')) as {
    id: string;
    runJsonPath: string;
  }[];
  const entry = index.find((item) => item.id === run.id);
  if (!entry) throw new Error(`Нет записи прогона ${run.id}`);
  const json = JSON.stringify(run, null, 2);
  fs.writeFileSync(path.join(box.profile, 'data', 'runs', `${run.id}.json`), json);
  fs.writeFileSync(entry.runJsonPath, json);
}

async function startRun(service: WebService, projectPath: string, task = 'Проверка адреса окна'): Promise<string> {
  const cookie = await login(service);
  const response = await fetch(`${service.origin}/api/core/dispatch`, {
    method: 'POST',
    headers: { Origin: service.origin, Cookie: cookie },
    body: stringify({
      args: [
        {
          type: 'run.start',
          input: { projectPath, task, testCommand: 'npm test', mode: 'task' },
        },
      ],
      requestId: crypto.randomUUID(),
    }),
  });
  expect(response.status).toBe(200);
  const reply = parse(await response.text()) as CoreReply;
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.result.runId;
}

async function createProjectChat(service: WebService, projectPath: string): Promise<string> {
  const response = await fetch(`${service.origin}/api/core/createChat`, {
    method: 'POST',
    headers: { Origin: service.origin, Cookie: await login(service) },
    body: stringify({ args: [{ projectPath }], requestId: crypto.randomUUID() }),
  });
  expect(response.status).toBe(200);
  const reply = parse(await response.text()) as { ok: true; result: { id: string } } | { ok: false; error: { message: string } };
  if (!reply.ok) throw new Error(reply.error.message);
  return reply.result.id;
}

async function openWeb(box: Sandbox, service: WebService, url: string, errors: string[]) {
  const app = await electron.launch({
    cwd: path.dirname(__dirname),
    args: [...(process.platform === 'linux' ? ['--no-sandbox', '--password-store=basic'] : []), path.join(__dirname, 'web-main.cjs')],
    env: {
      ...process.env,
      PURPLEFLOW_WEB_URL: url,
      PURPLEFLOW_USER_DATA: path.join(box.profile, 'web'),
      PURPLEFLOW_MUTE: '1',
      ELECTRON_DISABLE_SECURITY_WARNINGS: '1',
    } as Record<string, string>,
  });
  const page = await app.firstWindow();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.getByLabel('Секрет').fill(service.secret);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page).toHaveURL(url);
  return { app, page };
}

test('окно в браузере: вход с возвратом, перезагрузка, журнал и история экранов', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const runUrl = `${service.origin}/runs/${runId}`;
    const opened = await openWeb(box, service, runUrl, errors);
    app = opened.app;
    const page = opened.page;
    await expect(page).toHaveURL(runUrl);
    await expect(page.getByRole('button', { name: /^Принять план/ })).toBeVisible({ timeout: 60_000 });

    await page.reload();
    await expect(page).toHaveURL(runUrl);
    await expect(page.getByRole('button', { name: /^Принять план/ })).toBeVisible({ timeout: 60_000 });

    await page.goto(`${runUrl}/log`);
    await expect(page.getByRole('tab', { name: 'Лог', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByRole('button', { name: /^Принять план/ })).toBeVisible({ timeout: 60_000 });
    await page.goBack();
    await expect(page).toHaveURL(runUrl);
    await expect(page.getByRole('tab', { name: 'Таймлайн', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.goForward();
    await expect(page).toHaveURL(`${runUrl}/log`);
    await expect(page.getByRole('tab', { name: 'Лог', exact: true })).toHaveAttribute('aria-selected', 'true');

    await page.getByRole('button', { name: /^Принять план/ }).click();
    await expect(page.getByRole('tab', { name: /^Код/ })).toHaveAttribute('aria-selected', 'true', { timeout: 60_000 });

    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await expect(page).toHaveURL(`${service.origin}/settings`);
    await expect(page.getByRole('heading', { name: 'Настройки', level: 1 })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(`${runUrl}/log`);
    await expect(page.getByRole('tab', { name: 'Лог', exact: true })).toHaveAttribute('aria-selected', 'true');
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('окно в браузере: клик по журналу сохраняется в адресе, перезагрузке и истории', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const runUrl = `${service.origin}/runs/${runId}`;
    const opened = await openWeb(box, service, runUrl, errors);
    app = opened.app;
    const page = opened.page;
    await expect(page.getByRole('button', { name: /^Принять план/ })).toBeVisible({ timeout: 60_000 });

    await page.getByRole('tab', { name: 'Лог', exact: true }).click();
    await expect(page).toHaveURL(`${runUrl}/log`);
    await expect(page.getByRole('tab', { name: 'Лог', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.reload();
    await expect(page).toHaveURL(`${runUrl}/log`);
    await expect(page.getByRole('tab', { name: 'Лог', exact: true })).toHaveAttribute('aria-selected', 'true');

    await page.getByRole('tab', { name: 'Таймлайн', exact: true }).click();
    await expect(page).toHaveURL(runUrl);
    await expect(page.getByRole('tab', { name: 'Таймлайн', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.goBack();
    await expect(page).toHaveURL(`${runUrl}/log`);
    await expect(page.getByRole('tab', { name: 'Лог', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.goForward();
    await expect(page).toHaveURL(runUrl);
    await expect(page.getByRole('tab', { name: 'Таймлайн', exact: true })).toHaveAttribute('aria-selected', 'true');
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('окно в браузере: вкладки настроек и проекта восстанавливаются по адресу', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const opened = await openWeb(box, service, `${service.origin}/`, errors);
    app = opened.app;
    const page = opened.page;

    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await expect(page).toHaveURL(`${service.origin}/settings`);
    await expect(page.getByRole('tab', { name: 'Инструменты', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: 'Модели', exact: true }).click();
    await expect(page).toHaveURL(`${service.origin}/settings/models`);
    await page.getByRole('tab', { name: 'Приложение', exact: true }).click();
    await expect(page).toHaveURL(`${service.origin}/settings/window`);
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Приложение', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: 'Инструменты', exact: true }).click();
    await expect(page).toHaveURL(`${service.origin}/settings/tools`);
    await page.goBack();
    await expect(page.getByRole('tab', { name: 'Приложение', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.goBack();
    await expect(page.getByRole('tab', { name: 'Модели', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.goBack();
    await expect(page).toHaveURL(`${service.origin}/settings`);
    await expect(page.getByRole('tab', { name: 'Инструменты', exact: true })).toHaveAttribute('aria-selected', 'true');

    const projectUrl = `${service.origin}/projects/${encodeURIComponent(box.repo)}`;
    await page.goto(projectUrl);
    const commands = page.getByRole('tab', { name: /^Команды и окружение/ });
    await expect(commands).toBeEnabled();
    await page.locator('.overview-row').filter({ hasText: 'Команды и окружение' }).click();
    await expect(page).toHaveURL(`${projectUrl}/commands`);
    await expect(commands).toHaveAttribute('aria-selected', 'true');
    await page.getByRole('tab', { name: 'Знания о проекте', exact: true }).click();
    await expect(page).toHaveURL(`${projectUrl}/knowledge`);
    await page.getByRole('tab', { name: 'Git', exact: true }).click();
    await expect(page).toHaveURL(`${projectUrl}/git`);
    await page.reload();
    await expect(page.getByRole('tab', { name: 'Git', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.goBack();
    await expect(page.getByRole('tab', { name: 'Знания о проекте', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.goBack();
    await expect(commands).toHaveAttribute('aria-selected', 'true');
    await page.goBack();
    await expect(page).toHaveURL(projectUrl);
    await expect(page.getByRole('tab', { name: 'Обзор', exact: true })).toHaveAttribute('aria-selected', 'true');
    await page.locator('.overview-row').filter({ hasText: 'Знания о проекте' }).click();
    await expect(page).toHaveURL(`${projectUrl}/knowledge`);
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('настройки службы в браузере: сохранение и перезапуск', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  const webDir = path.join(box.root, 'web');
  const settingsKeyFile = path.join(box.root, 'settings-key');
  try {
    execFileSync('npm', ['run', 'build:web', '-w', '@purpleflow/app', '--', '--outDir', webDir], {
      cwd: path.join(__dirname, '..', '..'),
      stdio: 'inherit',
    });
    fs.writeFileSync(settingsKeyFile, Buffer.alloc(32, 7), { mode: 0o600 });
    service = await startWebService(box, { webDir, settingsKeyFile });
    const opened = await openWeb(box, service, `${service.origin}/settings/window`, errors);
    app = opened.app;
    let page = opened.page;

    const switches = [
      page.getByRole('switch', { name: /^(Непрозрачное|Прозрачное)$/ }),
      page.getByRole('switch', { name: 'Системные уведомления', exact: true }),
      page.getByRole('switch', { name: 'Звук', exact: true }),
      page.getByRole('switch', { name: /^(Не отправлять|Отправлять)$/ }),
    ];
    for (const toggle of switches) {
      await expect(toggle).toBeVisible();
      await expect(toggle).toBeDisabled();
      await expect(toggle).toHaveCSS('cursor', 'default');
      await expect(toggle).toHaveCSS('opacity', '0.4');
    }
    await expect(page.getByRole('button', { name: 'Проверить', exact: true })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Проверить обновления', exact: true })).toBeEnabled();

    await page.getByRole('tab', { name: 'Модели', exact: true }).click();
    const parallel = page.getByLabel('Одновременно прогонов');
    await parallel.fill('6');
    await page.getByRole('button', { name: 'Сохранить', exact: true }).click();
    await expect(page.getByText('Сохранено', { exact: true })).toBeVisible();
    expect((await readServiceSettings(service)).maxParallel).toBe(6);

    await app.close();
    app = undefined;
    await service.stop();
    service = undefined;
    service = await startWebService(box, { webDir, settingsKeyFile });
    const restarted = await openWeb(box, service, `${service.origin}/settings/models`, errors);
    app = restarted.app;
    page = restarted.page;
    await expect(page.getByLabel('Одновременно прогонов')).toHaveValue('6');
    expect((await readServiceSettings(service)).maxParallel).toBe(6);
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('окно в браузере: канонизация испорченного адреса не зацикливает историю', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const runUrl = `${service.origin}/runs/${runId}`;
    const opened = await openWeb(box, service, runUrl, errors);
    app = opened.app;
    const page = opened.page;
    await expect(page.getByRole('button', { name: /^Принять план/ })).toBeVisible({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await expect(page).toHaveURL(`${service.origin}/settings`);

    await page.evaluate(() => {
      history.pushState(null, '', '/?project=%E0%A4%A');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await expect(page).toHaveURL(`${service.origin}/`);
    await page.goBack();
    await expect(page).toHaveURL(`${service.origin}/settings`);
    await expect(page.getByRole('heading', { name: 'Настройки', level: 1 })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(runUrl);
    await expect(page.getByRole('tab', { name: 'Таймлайн', exact: true })).toHaveAttribute('aria-selected', 'true');
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('версия ожидания: конфликт показывает новый план и не утверждает прогон', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  const held: Route[] = [];
  let holding = false;
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    const approve = page.getByRole('button', { name: /^Принять план/ });
    await expect(approve).toBeEnabled({ timeout: 60_000 });
    await expect(page.locator('.plan').getByRole('heading', { name: 'Умножение', exact: true })).toBeVisible();
    const first = readRun(box, runId);

    await page.route('**/api/core/runSnapshot', async (route) => {
      if (holding) held.push(route);
      else await route.continue();
    });
    holding = true;
    const cookie = await login(service);
    const rejected = await fetch(`${service.origin}/api/core/dispatch`, {
      method: 'POST',
      headers: { Origin: service.origin, Cookie: cookie },
      body: stringify({
        args: [{ type: 'gate.reject', runId, comment: 'Перепиши план во второй сессии' }],
        expectedWaitId: first.waitId,
        requestId: crypto.randomUUID(),
      }),
    });
    expect(rejected.status).toBe(200);
    const rejectedReply = parse(await rejected.text()) as CoreReply;
    expect(rejectedReply.ok).toBe(true);
    await expect
      .poll(
        () => {
          const run = readRun(box, runId);
          return run.status === 'waiting' && run.next === 'gate1' && run.waitId !== first.waitId;
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    await expect.poll(() => held.length).toBeGreaterThan(0);

    const second = readRun(box, runId);
    fs.writeFileSync(
      path.join(second.worktreePath, 'openspec', 'changes', second.changeId, 'proposal.md'),
      '# Новый план после конфликта\n\n## Why\nПлан возвращён из второй сессии.\n',
    );
    await approve.click();
    await expect(page.locator('.actionbar-error').filter({ hasText: 'Ожидание изменилось' })).toBeVisible();
    expect(readRun(box, runId).gates).toHaveLength(second.gates.length);
    await expect(page.getByRole('heading', { name: 'Новый план после конфликта', exact: true })).toHaveCount(0);

    holding = false;
    await Promise.all(held.splice(0).map((route) => route.continue()));
    await expect(page.getByRole('heading', { name: 'Новый план после конфликта', exact: true })).toBeVisible();
    expect(readRun(box, runId).gates).toHaveLength(second.gates.length);
  } finally {
    holding = false;
    await Promise.all(held.splice(0).map((route) => route.continue().catch(() => {})));
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('версия ожидания: конфликт через стадию «План» не смешивает документы и решение', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  const held: Route[] = [];
  let holding = false;
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    const approve = page.getByRole('button', { name: /^Принять план/ });
    await expect(approve).toBeEnabled({ timeout: 60_000 });
    const first = readRun(box, runId);
    fs.writeFileSync(
      path.join(first.worktreePath, 'openspec', 'changes', first.changeId, 'proposal.md'),
      '# Новый план через стадию\n\n## Why\nПлан изменился независимо от показанного снимка.\n',
    );
    await page.getByTitle('Открыть детали «План»', { exact: true }).click();
    await expect(page.locator('.drawer-title strong')).toHaveText('План');
    await expect(page.locator('.plan').getByRole('heading', { name: 'Умножение', exact: true })).toBeVisible();

    await page.route('**/api/core/runSnapshot', async (route) => {
      if (holding) held.push(route);
      else await route.continue();
    });
    holding = true;
    const cookie = await login(service);
    const rejected = await fetch(`${service.origin}/api/core/dispatch`, {
      method: 'POST',
      headers: { Origin: service.origin, Cookie: cookie },
      body: stringify({
        args: [{ type: 'gate.reject', runId, comment: 'Перепиши план во второй сессии' }],
        expectedWaitId: first.waitId,
        requestId: crypto.randomUUID(),
      }),
    });
    expect(rejected.status).toBe(200);
    const rejectedReply = parse(await rejected.text()) as CoreReply;
    expect(rejectedReply.ok).toBe(true);
    await expect
      .poll(
        () => {
          const run = readRun(box, runId);
          return run.status === 'waiting' && run.next === 'gate1' && run.waitId !== first.waitId;
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    await expect.poll(() => held.length).toBeGreaterThan(0);

    const second = readRun(box, runId);
    fs.writeFileSync(
      path.join(second.worktreePath, 'openspec', 'changes', second.changeId, 'proposal.md'),
      '# Новый план через стадию\n\n## Why\nПлан возвращён из второй сессии.\n',
    );
    await approve.click();
    await expect(page.locator('.actionbar-error').filter({ hasText: 'Ожидание изменилось' })).toBeVisible();
    expect(readRun(box, runId).gates).toHaveLength(second.gates.length);
    await expect(page.getByRole('heading', { name: 'Новый план через стадию', exact: true })).toHaveCount(0);

    holding = false;
    await Promise.all(held.splice(0).map((route) => route.continue()));
    await expect(page.getByRole('heading', { name: 'Новый план через стадию', exact: true })).toBeVisible();
    expect(readRun(box, runId).gates).toHaveLength(second.gates.length);
  } finally {
    holding = false;
    await Promise.all(held.splice(0).map((route) => route.continue().catch(() => {})));
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('версия ожидания: новый набор вопросов очищает форму после конфликта', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await expect
      .poll(
        () => {
          const run = readRun(box, runId);
          return run.status === 'waiting' && run.next === 'gate1';
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    const waiting = readRun(box, runId);
    writeRun(box, {
      ...waiting,
      next: 'gate0',
      waitId: 'вопросы-1',
      clarify: { questions: [{ q: 'Какой формат нужен?' }] },
    });

    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    const input = page.getByPlaceholder('Ваш ответ');
    const answer = page.getByRole('button', { name: 'Ответить и продолжить' });
    await expect(input).toBeVisible({ timeout: 60_000 });
    await input.fill('Черновик ответа');
    await expect(answer).toBeEnabled();

    await page.route('**/api/core/dispatch', (route) =>
      route.fulfill({
        status: 409,
        body: stringify({ ok: false, error: { code: 'wait-conflict', message: 'Ожидание изменилось, обновите снимок' } }),
      }),
    );
    await page.route('**/api/core/runSnapshot', (route) =>
      route.fulfill({
        status: 200,
        body: stringify({
          ok: true,
          result: { run: { ...readRun(box, runId), waitId: 'вопросы-2' }, docs: null, diff: null },
        }),
      }),
    );
    await answer.click();
    await expect(input).toHaveValue('');
    await expect(page.locator('.clarify-actions .actionbar-error')).toHaveCount(0);
    await expect(answer).toBeDisabled();
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('версия ожидания: после трёх сбоев снимка кнопка и Ctrl+Enter не решают', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    const approve = page.getByRole('button', { name: /^Принять план/ });
    await expect(approve).toBeEnabled({ timeout: 60_000 });
    let snapshots = 0;
    let decisions = 0;
    await page.route('**/api/core/runSnapshot', (route) => {
      snapshots++;
      return route.fulfill({
        status: 409,
        body: stringify({ ok: false, error: { code: 'snapshot-changed', message: 'Прогон изменился во время чтения снимка' } }),
      });
    });
    await page.route('**/api/core/dispatch', (route) => {
      decisions++;
      return route.continue();
    });
    await page.reload();
    await expect.poll(() => snapshots).toBe(3);
    await expect(approve).toBeDisabled();
    await page.keyboard.press('Control+Enter');
    expect(decisions).toBe(0);
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф7c файлы прогона', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const chatId = await createProjectChat(service, box.repo);
    await expect
      .poll(
        () => {
          const run = readRun(box, runId);
          return run.status === 'waiting' && run.next === 'gate1';
        },
        { timeout: 60_000 },
      )
      .toBe(true);
    const run = readRun(box, runId);
    fs.writeFileSync(path.join(run.worktreePath, 'run-file.txt'), 'содержимое сохранённого прогона');

    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
    await page.getByLabel('Найти файл').fill('run-file.txt');
    await page.getByRole('listitem', { name: 'run-file.txt', exact: true }).getByRole('button').click();
    await expect(page.locator('.chat-file-path')).toHaveText('run-file.txt');
    await expect(page.locator('.view-lines')).toContainText('содержимое сохранённого прогона');
    await expect(page.getByText('Нет доступа', { exact: true })).toHaveCount(0);

    await page.goto(`${service.origin}/chats/${chatId}`);
    await page.getByRole('button', { name: 'Файлы проекта', exact: true }).click();
    await page.getByLabel('Найти файл').fill('package.json');
    await page
      .getByRole('listitem', { name: 'package.json', exact: true })
      .getByRole('button', { name: 'package.json', exact: true })
      .click();
    await expect(page.locator('.chat-file-path')).toHaveText('package.json');
    await expect(page.locator('.view-lines')).toContainText('"name": "demo"');
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('версия ожидания: вкладка «Код» у работающего прогона грузит обычный дифф', async () => {
  const box = makeSandbox({ delayMs: 5_000 });
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    await expect(page.getByRole('button', { name: /^Принять план/ })).toBeEnabled({ timeout: 60_000 });
    const requests: string[] = [];
    page.on('request', (request) => requests.push(new URL(request.url()).pathname));
    await page.getByRole('button', { name: /^Принять план/ }).click();
    await page.getByRole('tab', { name: /^Код/ }).click();
    await expect(page.locator('.code-live')).toBeVisible();
    await expect(page.locator('.diff-files')).toContainText('proposal.md');
    expect(requests).toContain('/api/core/getDiff');
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});
