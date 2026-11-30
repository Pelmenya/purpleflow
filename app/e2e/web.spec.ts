import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  _electron as electron,
  expect,
  test,
  type Browser,
  type BrowserType,
  type ElectronApplication,
  type Page,
  type Route,
} from '@playwright/test';
import type { ChatFile, CoreEvent, ManagerMessage, PrDetails, RunFile } from '@purpleflow/core';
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

async function openWeb(
  box: Sandbox,
  service: WebService,
  url: string,
  errors: string[],
): Promise<{ app: ElectronApplication; browser?: undefined; page: Page }>;
async function openWeb(
  box: Sandbox,
  service: WebService,
  url: string,
  errors: string[],
  chromium: BrowserType,
  initScript?: string,
): Promise<{ app?: ElectronApplication; browser?: Browser; page: Page }>;
async function openWeb(box: Sandbox, service: WebService, url: string, errors: string[], chromium?: BrowserType, initScript?: string) {
  if (chromium && process.env.PURPLEFLOW_F8A_CHROMIUM === '1') {
    const browser = await chromium.launch({ headless: true });
    const context = await browser.newContext();
    const page = await context.newPage();
    page.on('pageerror', (error) => errors.push(error.message));
    if (initScript) await page.addInitScript(initScript);
    await page.goto(url);
    await page.getByLabel('Секрет').fill(service.secret);
    await page.getByRole('button', { name: 'Войти', exact: true }).click();
    await expect(page).toHaveURL(url);
    return { app: undefined, browser, page };
  }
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
  if (initScript) await page.addInitScript(initScript);
  await page.getByLabel('Секрет').fill(service.secret);
  await page.getByRole('button', { name: 'Войти', exact: true }).click();
  await expect(page).toHaveURL(url);
  return { app, browser: undefined, page };
}

async function openAdditionalWebPage(
  opened: { app?: ElectronApplication; page: Page },
  url: string,
  errors: string[],
  initScript: string,
): Promise<Page> {
  let page: Page;
  if (opened.app) {
    const app = opened.app;
    const previous = new Set(app.windows());
    await app.evaluate(({ BrowserWindow }) => {
      const state = globalThis as unknown as { f8aWindows?: Set<Electron.BrowserWindow> };
      const window = new BrowserWindow({
        show: Boolean(process.env.PURPLEFLOW_E2E_SHOW),
        width: 1280,
        height: 900,
        webPreferences: { sandbox: true, contextIsolation: true },
      });
      state.f8aWindows ??= new Set();
      state.f8aWindows.add(window);
      window.once('closed', () => state.f8aWindows?.delete(window));
      void window.loadURL('about:blank');
    });
    await expect.poll(() => app.windows().length).toBe(previous.size + 1);
    page = app.windows().find((candidate) => !previous.has(candidate))!;
  } else {
    page = await opened.page.context().newPage();
  }
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(initScript);
  await page.goto(url);
  await expect(page).toHaveURL(url);
  return page;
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

    const disabledSwitches = [
      page.getByRole('switch', { name: /^(Непрозрачное|Прозрачное)$/ }),
      page.getByRole('switch', { name: /^(Не отправлять|Отправлять)$/ }),
    ];
    for (const toggle of disabledSwitches) {
      await expect(toggle).toBeVisible();
      await expect(toggle).toBeDisabled();
      await expect(toggle).toHaveCSS('cursor', 'default');
      await expect(toggle).toHaveCSS('opacity', '0.4');
    }
    for (const name of ['Системные уведомления', 'Звук']) {
      const toggle = page.getByRole('switch', { name, exact: true });
      await expect(toggle).toBeEnabled();
      await expect(toggle).toHaveCSS('opacity', '1');
      await expect(toggle).toHaveAttribute('aria-checked', 'false');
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

const ATTENTION_INIT = String.raw`
(() => {
  const state = window.__f8a = {
    sources: [], notifications: [], audio: [], sound: 0,
    permission: 'granted', permissionRequests: 0,
    hidden: true, notificationError: null, audioError: null,
    staySuspended: false,
    permissionRequest: async () => state.permission,
    audioResume: async () => {},
  };
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.listeners = new Map();
      state.sources.push(this);
    }
    addEventListener(type, fn) {
      const listeners = this.listeners.get(type) || new Set();
      listeners.add(fn);
      this.listeners.set(type, listeners);
    }
    close() { this.readyState = 2; }
  }
  class FakeNotification {
    static get permission() { return state.permission; }
    static requestPermission() {
      state.permissionRequests++;
      return state.permissionRequest();
    }
    constructor(title, options) {
      if (state.notificationError) throw state.notificationError;
      this.title = title;
      this.options = options;
      this.closed = false;
      this.onclick = null;
      this.onclose = null;
      state.notifications.push(this);
    }
    close() {
      this.closed = true;
      if (this.onclose) this.onclose();
    }
  }
  const node = () => ({ connect: (target) => target });
  class FakeAudioContext {
    constructor() {
      if (state.audioError) throw state.audioError;
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = {};
      this.closes = 0;
      state.audio.push(this);
    }
    async resume() {
      await state.audioResume();
      this.state = state.staySuspended ? 'suspended' : 'running';
    }
    async close() { this.closes++; this.state = 'closed'; }
    createOscillator() {
      return {
        ...node(), type: 'sine', frequency: { value: 0 },
        start: () => { state.sound++; }, stop: () => {},
      };
    }
    createGain() {
      return {
        ...node(),
        gain: {
          setValueAtTime: () => {}, linearRampToValueAtTime: () => {},
          exponentialRampToValueAtTime: () => {},
        },
      };
    }
  }
  window.EventSource = FakeEventSource;
  window.Notification = FakeNotification;
  window.AudioContext = FakeAudioContext;
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => state.hidden });
  Object.defineProperty(document, 'hasFocus', { configurable: true, value: () => !state.hidden });
  state.emit = (event) => {
    for (const source of state.sources) {
      for (const fn of source.listeners.get(event.type) || []) fn({ data: JSON.stringify(event) });
    }
  };
})();
`;

const ATTENTION_INIT_WITHOUT_NOTIFICATION = ATTENTION_INIT.replace(
  'window.Notification = FakeNotification;',
  'window.Notification = undefined;',
);
const ATTENTION_INIT_WITHOUT_AUDIO = ATTENTION_INIT.replace('window.AudioContext = FakeAudioContext;', 'window.AudioContext = undefined;');

type AttentionPageState = {
  notifications: { title: string; options?: NotificationOptions; closed: boolean; onclick: (() => void) | null }[];
  audio: { state: AudioContextState; closes: number; close(): Promise<void> }[];
  sound: number;
  permission: NotificationPermission;
  permissionRequests: number;
  hidden: boolean;
  notificationError: Error | null;
  audioError: Error | null;
  staySuspended: boolean;
  permissionRequest: () => Promise<NotificationPermission>;
  audioResume: () => Promise<void>;
  emit(event: CoreEvent): void;
};

async function attentionState(page: Page): Promise<Pick<AttentionPageState, 'sound' | 'permissionRequests'>> {
  return page.evaluate(() => {
    const state = (window as unknown as { __f8a: AttentionPageState }).__f8a;
    return { sound: state.sound, permissionRequests: state.permissionRequests };
  });
}

test('Ф8a внимание: настройки, проба, переход и восстановление профиля', async ({ playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo, 'Проверка внимания открытой вкладки');
    await waitForGate(box, runId);
    const opened = await openWeb(box, service, `${service.origin}/settings/window`, errors, playwright.chromium, ATTENTION_INIT);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await page.setViewportSize({ width: 360, height: 740 });
    expect((await attentionState(page)).permissionRequests).toBe(0);

    await page.getByRole('switch', { name: 'Звук', exact: true }).click();
    await expect(page.getByRole('switch', { name: 'Звук', exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('switch', { name: 'Системные уведомления', exact: true }).click();
    await expect(page.getByRole('switch', { name: 'Системные уведомления', exact: true })).toHaveAttribute('aria-checked', 'true');
    expect((await attentionState(page)).permissionRequests).toBe(1);

    await page.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect.poll(async () => (await attentionState(page)).sound).toBe(2);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __f8a: AttentionPageState }).__f8a.notifications.length)).toBe(1);
    expect(
      await page.evaluate(() => {
        const notification = (window as unknown as { __f8a: AttentionPageState }).__f8a.notifications[0];
        return { title: notification.title, body: notification.options?.body };
      }),
    ).toEqual({ title: 'notify:test', body: 'notify:test' });

    const run = { ...readRun(box, runId), waitNeedsHuman: true };
    writeRun(box, run);
    await page.evaluate((event) => (window as unknown as { __f8a: AttentionPageState }).__f8a.emit(event), {
      type: 'run.updated',
      run,
    } as CoreEvent);
    await expect.poll(async () => (await attentionState(page)).sound).toBe(4);
    await expect.poll(() => page.evaluate(() => (window as unknown as { __f8a: AttentionPageState }).__f8a.notifications.length)).toBe(2);
    await page.evaluate(() => {
      const notification = (window as unknown as { __f8a: AttentionPageState }).__f8a.notifications.at(-1)!;
      notification.onclick?.();
    });
    await expect(page).toHaveURL(`${service.origin}/runs/${runId}`);

    await page.goto(`${service.origin}/settings/window`);
    await page.reload();
    await expect(page.getByRole('switch', { name: 'Звук', exact: true })).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByRole('switch', { name: 'Системные уведомления', exact: true })).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect.poll(async () => (await attentionState(page)).sound).toBe(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      'нет горизонтальной прокрутки на 360 px',
    ).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('f8a-notify-360.png'), fullPage: true });

    await page.setViewportSize({ width: 601, height: 740 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath('f8a-notify-601.png'), fullPage: true });

    const second = await openAdditionalWebPage(opened, `${service.origin}/settings/window`, errors, ATTENTION_INIT);
    await expect(second.getByRole('switch', { name: 'Звук', exact: true })).toHaveAttribute('aria-checked', 'true');
    await second.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect.poll(async () => (await attentionState(second)).sound).toBe(2);
    expect((await attentionState(page)).sound).toBe(2);
    await second.close();
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a внимание: дополнительная вкладка работает в Electron и Chromium', async ({ playwright }) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const opened = await openWeb(box, service, `${service.origin}/settings/window`, errors, playwright.chromium, ATTENTION_INIT);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await page.getByRole('switch', { name: 'Звук', exact: true }).click();

    const second = await openAdditionalWebPage(opened, `${service.origin}/settings/window`, errors, ATTENTION_INIT);
    await expect(second.getByRole('switch', { name: 'Звук', exact: true })).toHaveAttribute('aria-checked', 'true');
    await second.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect.poll(async () => (await attentionState(second)).sound).toBe(2);
    expect((await attentionState(page)).sound).toBe(0);
    await second.close();
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a внимание: отказ, ошибка запроса и повторное разрешение', async ({ playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const opened = await openWeb(box, service, `${service.origin}/settings/window`, errors, playwright.chromium, ATTENTION_INIT);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await page.setViewportSize({ width: 360, height: 740 });
    const notify = page.getByRole('switch', { name: 'Системные уведомления', exact: true });
    const sound = page.getByRole('switch', { name: 'Звук', exact: true });
    await sound.click();
    await expect(sound).toHaveAttribute('aria-checked', 'true');

    await page.evaluate(() => {
      const state = (window as unknown as { __f8a: AttentionPageState }).__f8a;
      state.permission = 'denied';
      state.permissionRequest = async () => 'denied';
    });
    await notify.click();
    await expect(notify).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText('Браузер запретил уведомления. Разрешите их в настройках этого сайта и включите снова.')).toBeVisible();
    await expect(sound).toHaveAttribute('aria-checked', 'true');
    await page.screenshot({ path: testInfo.outputPath('f8a-denied-360.png'), fullPage: true });

    await page.evaluate(() => {
      const state = (window as unknown as { __f8a: AttentionPageState }).__f8a;
      state.permission = 'granted';
      state.permissionRequest = async () => 'granted';
    });
    await notify.click();
    await expect(notify).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByText('Браузер запретил уведомления. Разрешите их в настройках этого сайта и включите снова.')).toHaveCount(0);

    await notify.click();
    await expect(notify).toHaveAttribute('aria-checked', 'false');
    await page.evaluate(() => {
      const state = (window as unknown as { __f8a: AttentionPageState }).__f8a;
      state.permission = 'default';
      state.permissionRequest = () => {
        throw new Error('Запрос запрещён платформой');
      };
    });
    await notify.click();
    await expect(notify).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByText('Недоступно в браузере', { exact: true })).toBeVisible();
    await expect(sound).toHaveAttribute('aria-checked', 'true');

    await page.evaluate(() => {
      const state = (window as unknown as { __f8a: AttentionPageState }).__f8a;
      state.permissionRequest = async () => {
        throw new Error('Запрос отклонён');
      };
    });
    await notify.click();
    await expect(notify).toHaveAttribute('aria-checked', 'false');
    await expect(sound).toHaveAttribute('aria-checked', 'true');

    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    const withoutNotification = await openAdditionalWebPage(
      opened,
      `${service.origin}/settings/window`,
      errors,
      ATTENTION_INIT_WITHOUT_NOTIFICATION,
    );
    const missingNotify = withoutNotification.getByRole('switch', { name: 'Системные уведомления', exact: true });
    await expect(withoutNotification.getByRole('switch', { name: 'Звук', exact: true })).toHaveAttribute('aria-checked', 'true');
    await missingNotify.click();
    await expect(missingNotify).toHaveAttribute('aria-checked', 'false');
    await withoutNotification.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect.poll(async () => (await attentionState(withoutNotification)).sound).toBeGreaterThan(0);
    await withoutNotification.close();
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a внимание: исключения платформы не ломают независимый канал', async ({ playwright }) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const opened = await openWeb(box, service, `${service.origin}/settings/window`, errors, playwright.chromium, ATTENTION_INIT);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    const notify = page.getByRole('switch', { name: 'Системные уведомления', exact: true });
    const sound = page.getByRole('switch', { name: 'Звук', exact: true });
    await sound.click();
    await notify.click();
    await expect(notify).toHaveAttribute('aria-checked', 'true');

    await page.evaluate(() => {
      (window as unknown as { __f8a: AttentionPageState }).__f8a.notificationError = new Error('Показ запрещён');
    });
    await page.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect(notify).toHaveAttribute('aria-checked', 'false');
    await expect.poll(async () => (await attentionState(page)).sound).toBe(2);
    await expect(page.getByText('Недоступно в браузере', { exact: true })).toBeVisible();

    await page.evaluate(async () => {
      const state = (window as unknown as { __f8a: AttentionPageState }).__f8a;
      state.notificationError = null;
      state.audioError = new Error('AudioContext недоступен');
      state.audioResume = async () => {};
      for (const context of state.audio) await context.close();
    });
    await notify.click();
    await expect(notify).toHaveAttribute('aria-checked', 'true');
    await page.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __f8a: AttentionPageState }).__f8a.notifications.length)).toBe(1);
    expect((await attentionState(page)).sound).toBe(2);

    await page.evaluate(() => {
      const state = (window as unknown as { __f8a: AttentionPageState }).__f8a;
      state.audioError = null;
      state.audioResume = async () => {
        throw new Error('resume отклонён');
      };
    });
    await page.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __f8a: AttentionPageState }).__f8a.notifications.length)).toBe(2);
    expect((await attentionState(page)).sound).toBe(2);

    await page.evaluate(() => {
      const state = (window as unknown as { __f8a: AttentionPageState }).__f8a;
      state.audioResume = async () => {};
      state.staySuspended = true;
    });
    await page.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __f8a: AttentionPageState }).__f8a.notifications.length)).toBe(3);
    expect((await attentionState(page)).sound).toBe(2);

    const withoutAudio = await openAdditionalWebPage(opened, `${service.origin}/settings/window`, errors, ATTENTION_INIT_WITHOUT_AUDIO);
    await expect(withoutAudio.getByRole('switch', { name: 'Системные уведомления', exact: true })).toHaveAttribute('aria-checked', 'true');
    await withoutAudio.getByRole('button', { name: 'Проверить', exact: true }).click();
    await expect
      .poll(() => withoutAudio.evaluate(() => (window as unknown as { __f8a: AttentionPageState }).__f8a.notifications.length))
      .toBe(1);
    expect((await attentionState(withoutAudio)).sound).toBe(0);
    await withoutAudio.close();
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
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

test('Ф8a прогон: версия ожидания — конфликт показывает новый план и не утверждает прогон', async () => {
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
    await setWidth(page, 360);
    await emulateTouch(page);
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

const SIDEBAR_KEY = 'purpleflow.sidebarCollapsed';

/** Узкий браузер телефона: ширина в CSS px, высота как у мокапов. */
async function setWidth(page: Page, width: number, height = 740) {
  await page.setViewportSize({ width, height });
  await expect.poll(() => page.evaluate(() => window.innerWidth)).toBe(width);
}

/** Режим без наведения, как на телефоне: сочетания клавиш в подсказках скрыты. */
async function emulateTouch(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  return cdp;
}

/** Горизонтальной прокрутки нет ни у страницы, ни у областей прокрутки экрана. */
async function expectNoHorizontalScroll(page: Page) {
  const wide = await page.evaluate(() => {
    const out: string[] = [];
    const doc = document.scrollingElement!;
    if (doc.scrollWidth > window.innerWidth) out.push(`страница ${doc.scrollWidth} > ${window.innerWidth}`);
    for (const el of document.querySelectorAll<HTMLElement>('.scroll, .main, .app'))
      if (el.scrollWidth > el.offsetWidth + 1) out.push(`${el.className} ${el.scrollWidth} > ${el.offsetWidth}`);
    return out;
  });
  expect(wide).toEqual([]);
}

async function collapseManager(page: Page) {
  const collapse = page.getByRole('button', { name: 'Свернуть чат', exact: true });
  if (await collapse.count()) await collapse.click();
  await expect(page.locator('.manager')).toHaveClass(/is-collapsed/);
}

async function waitForGate(box: Sandbox, runId: string) {
  await expect
    .poll(
      () => {
        const run = readRun(box, runId);
        return run.status === 'waiting' && run.next === 'gate1';
      },
      { timeout: 60_000 },
    )
    .toBe(true);
}

test('Ф8a прогон: план', async ({ playwright: _playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  const shot = (name: string) => testInfo.outputPath(`${name}.png`);
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const approve = page.getByRole('button', { name: /^Принять план/ });
    await expect(approve).toBeEnabled({ timeout: 60_000 });
    await expect(page.locator('.plan').getByRole('heading', { name: 'Умножение', exact: true })).toBeVisible();
    await collapseManager(page);
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = 0));

    const main = page.locator('.run-main');
    const gate = page.locator('.run-main > .gatebar');
    await expect(main).toHaveClass(/is-gate-pinned/);
    await expect(main).toHaveCSS('opacity', '1');
    await expect(page.locator('.tab-body')).toHaveAttribute('data-run-tab', 'timeline');
    await expect(gate).toHaveCSS('position', 'sticky');
    await expect(gate.locator('.gate-text')).toHaveCount(0);
    await expect(gate.locator('.gate-sign')).toBeHidden();
    await expect(gate.locator('.kbd-mini')).toBeHidden();
    for (const button of await gate.locator('.gate-actions .btn').all()) {
      expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    const actionsBox = (await gate.locator('.gate-actions').boundingBox())!;
    expect((await approve.boundingBox())!.width).toBeGreaterThanOrEqual(actionsBox.width - 2);
    const add = page.locator('.cm-add').first();
    await expect(add).toBeVisible();
    const hit = await add.evaluate((el) => {
      const style = getComputedStyle(el, '::after');
      return { width: parseFloat(style.width), height: parseFloat(style.height), opacity: getComputedStyle(el).opacity };
    });
    expect(hit).toEqual({ width: 44, height: 30, opacity: '1' });
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: shot('04-run-plan') });
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: shot('05-run-plan-details') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: shot('04-run-plan-end') });
    await page.screenshot({ path: shot('05-run-plan-details-end') });

    // 06 → 06b: редактор замечания, затем счётчик и защита принятия.
    await add.click();
    const draft = page.getByPlaceholder('Что изменить в этом пункте');
    await draft.fill('Добавь умножение дробей');
    await page.screenshot({ path: shot('06-run-plan-comment') });
    await page.getByRole('button', { name: 'Добавить', exact: true }).click();
    await expect(page.locator('.cm-note')).toContainText('Добавь умножение дробей');
    await expect(approve).toBeDisabled();
    await expect(gate.locator('.gate-text')).toContainText('Замечаний к плану: 1');
    await expect(gate.locator('.gate-text strong')).toBeHidden();
    await page.screenshot({ path: shot('06b-run-plan-noted') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: shot('06b-run-plan-noted-end') });
    await page.locator('.cm-note').getByTitle('Удалить', { exact: true }).click();
    await expect(approve).toBeEnabled();

    // 17c: общий черновик тоже защищает план; поле переживает поворот, на широком окне правила прежние.
    await page.getByRole('button', { name: /^Вернуть с комментарием/ }).click();
    const comment = page.locator('.gate-comment');
    await comment.fill('Раздели план на две части: сначала умножение, потом дроби');
    await expect(approve).toBeDisabled();
    expect((await comment.boundingBox())!.height).toBe(84);
    await page.screenshot({ path: shot('17c-run-plan-comment-open') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: shot('17c-run-plan-comment-open-end') });
    await setWidth(page, 601);
    await expect(comment).toHaveValue('Раздели план на две части: сначала умножение, потом дроби');
    await expect(approve).toBeEnabled();
    await setWidth(page, 600);
    await expect(comment).toHaveValue('Раздели план на две части: сначала умножение, потом дроби');
    await expect(approve).toBeDisabled();
    await setWidth(page, 360, 420);
    await comment.focus();
    await gate.scrollIntoViewIfNeeded();
    await expect(comment).toBeInViewport();
    await expect(approve).toBeInViewport();
    await expect(page.getByRole('button', { name: /^Вернуть/ })).toBeInViewport();
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop += 140));
    await expect(comment).toBeInViewport();
    await expect(approve).toBeInViewport();
    await page.screenshot({ path: shot('17c-run-plan-comment-open-keyboard') });
    await comment.fill('');
    await expect(approve).toBeEnabled();
    await setWidth(page, 360);

    // Закрытие деталей возвращает таймлайн и панель в обычный поток.
    await page.getByTitle('Свернуть детали (Esc)', { exact: true }).click();
    await expect(page.locator('.details')).toHaveCount(0);
    await expect(main).not.toHaveClass(/is-gate-pinned/);
    await expect(gate).toHaveCSS('position', 'static');
    await expect(gate.locator('.gate-text strong')).toBeVisible();
    await expect(page.locator('.gantt.is-large')).toBeVisible();
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(gate).toBeInViewport();
    await expectNoHorizontalScroll(page);

    // 17b: длинный документ прокручивается внешним скроллом, а решение остаётся доступно в начале и в конце.
    const current = readRun(box, runId);
    const docsDir = path.join(current.worktreePath, 'openspec', 'changes', current.changeId);
    fs.writeFileSync(
      path.join(docsDir, 'proposal.md'),
      `# Умножение и дроби\n\n## Why\nСейчас модуль умеет только складывать целые числа. Отчётам нужны умножение и дроби.\n\n${Array.from(
        { length: 5 },
        (_, i) => `## Раздел ${i + 1}\n\nНужно разобрать числа, граничные случаи и единое поведение для целых и дробных значений.`,
      ).join('\n\n')}\n`,
    );
    fs.writeFileSync(
      path.join(docsDir, 'tasks.md'),
      Array.from(
        { length: 5 },
        (_, i) =>
          `## ${i + 1}. ${i === 4 ? 'Документация' : 'Реализация'}\n- [ ] ${i + 1}.1 Описать поведение и граничные случаи\n- [ ] ${i + 1}.2 Изменить функции в src/math.js\n- [ ] ${i + 1}.3 Добавить проверки`,
      ).join('\n'),
    );
    await page.reload();
    await expect(approve).toBeEnabled({ timeout: 60_000 });
    await expect(page.locator('.plan').getByRole('heading', { name: 'Умножение и дроби', exact: true })).toBeVisible();
    await expect(main).toHaveClass(/is-gate-pinned/);
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = 0));
    expect(await page.locator('.run-v3').evaluate((el) => el.scrollHeight > el.clientHeight * 3)).toBe(true);
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: shot('17b-run-plan-long-pinned') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(page.locator('.plan').getByText('5.3 Добавить проверки', { exact: true })).toBeInViewport();
    await expect(approve).toBeInViewport();
    await page.screenshot({ path: shot('17b-run-plan-long-pinned-end') });
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a прогон: лимит и уточнение', async ({ playwright: _playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const clarifyId = await startRun(service, box.repo, 'Уточнение перед планом');
    const limitId = await startRun(service, box.repo, 'Лимит после ревью');
    await waitForGate(box, clarifyId);
    await waitForGate(box, limitId);
    const clarify = readRun(box, clarifyId);
    writeRun(box, {
      ...clarify,
      next: 'gate0',
      waitId: 'вопросы-мобильные',
      clarify: { questions: [{ q: 'В каком формате нужен отчёт?' }, { q: 'Нужна ли сортировка по дате?' }] },
    });
    const limit = readRun(box, limitId);
    const planAttempt = limit.attempts.find((a) => a.stage === 'plan')!;
    const item = { file: 'src/math.js', line: 1, message: 'mul не проверяет аргументы', origin: 'unfixed' as const };
    writeRun(box, {
      ...limit,
      next: 'limit',
      waitId: 'лимит-мобильный',
      reviews: [{ at: new Date().toISOString(), blocking: [item], notes: [] }],
      stuck: { items: [item] },
      attempts: [
        ...limit.attempts,
        { ...planAttempt, stage: 'review', attempt: 1, summary: 'Блокирующих: 1' },
        { ...planAttempt, stage: 'review', attempt: 2, summary: 'Блокирующих: 1' },
      ],
    });

    const opened = await openWeb(box, service, `${service.origin}/runs/${clarifyId}`, errors);
    app = opened.app;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const clarifyButton = page.getByRole('button', { name: 'Ответить и продолжить' });
    await expect(clarifyButton).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.run-main')).toHaveCSS('opacity', '1');
    const hintBox = (await page.locator('.clarify-actions .muted').boundingBox())!;
    const clarifyBox = (await clarifyButton.boundingBox())!;
    expect(clarifyBox.y).toBeGreaterThanOrEqual(hintBox.y + hintBox.height - 1);
    expect(clarifyBox.width).toBeGreaterThanOrEqual((await page.locator('.clarify-actions').boundingBox())!.width - 2);
    expect(clarifyBox.height).toBeGreaterThanOrEqual(44);
    await expect(page.locator('.run-main')).not.toHaveClass(/is-gate-pinned/);
    await collapseManager(page);
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: testInfo.outputPath('08-run-clarify.png') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: testInfo.outputPath('08-run-clarify-end.png') });

    await page.goto(`${service.origin}/runs/${limitId}`);
    const comment = page.locator('.gate-comment');
    await expect(comment).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.drawer-head .attempts .tab')).toHaveCount(2);
    const titleBox = (await page.locator('.drawer-title').boundingBox())!;
    const attemptsBox = (await page.locator('.drawer-head .attempts').boundingBox())!;
    expect(attemptsBox.y).toBeGreaterThanOrEqual(titleBox.y + titleBox.height - 1);
    const verdict = page.locator('.verdict');
    await expect(verdict).toHaveCSS('flex-wrap', 'wrap');
    await expect(verdict.locator(':scope > .mono')).toHaveCSS('flex-basis', '100%');
    expect((await comment.boundingBox())!.height).toBeGreaterThan(84);
    expect((await page.locator('.gate-actions').boundingBox())!.y).toBeGreaterThanOrEqual(
      (await comment.boundingBox())!.y + (await comment.boundingBox())!.height - 1,
    );
    await expect(page.locator('.gate-text')).toContainText('Ревьюер вернул те же замечания');
    await expect(page.locator('.gate-text strong')).toBeVisible();
    await expect(page.locator('.run-main')).not.toHaveClass(/is-gate-pinned/);
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: testInfo.outputPath('09-run-limit.png') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: testInfo.outputPath('09-run-limit-end.png') });
    await expectNoHorizontalScroll(page);
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a прогон: главное действие лимита на 600 px', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo, 'Лимит на ширине 600 px');
    await waitForGate(box, runId);
    const limit = readRun(box, runId);
    const planAttempt = limit.attempts.find((a) => a.stage === 'plan')!;
    const item = { file: 'src/math.js', line: 1, message: 'mul не проверяет аргументы', origin: 'unfixed' as const };
    writeRun(box, {
      ...limit,
      next: 'limit',
      waitId: 'лимит-600',
      reviews: [{ at: new Date().toISOString(), blocking: [item], notes: [] }],
      stuck: { items: [item] },
      attempts: [...limit.attempts, { ...planAttempt, stage: 'review', attempt: 1, summary: 'Блокирующих: 1' }],
    });

    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    await setWidth(page, 600);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const retry = page.getByRole('button', { name: /^Уточнить и ещё попытка/ });
    await expect(retry).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => (await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const actions = page.locator('.gate-actions');
    const actionsBox = (await actions.boundingBox())!;
    const retryBox = (await retry.boundingBox())!;
    expect(retryBox.width).toBeGreaterThanOrEqual(actionsBox.width - 2);
    for (const button of await actions.locator('.btn:not(.btn-primary)').all()) {
      const buttonBox = (await button.boundingBox())!;
      expect(retryBox.y).toBeGreaterThanOrEqual(buttonBox.y + buttonBox.height - 1);
    }
    await expectNoHorizontalScroll(page);
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a прогон: общая раскладка', async ({ playwright: _playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    const reviewId = await startRun(service, box.repo, 'Разбор ревью кода');
    await waitForGate(box, runId);
    await waitForGate(box, reviewId);
    const run = readRun(box, runId);
    const planAttempt = run.attempts.find((a) => a.stage === 'plan')!;
    writeRun(box, {
      ...run,
      visual: true,
      pr: { url: 'https://example.test/pull/1', number: 1, base: 'main', createdAt: new Date().toISOString() },
      attempts: [
        ...run.attempts,
        { ...planAttempt, stage: 'implement', attempt: 1, output: 'Реализация завершена' },
        { ...planAttempt, stage: 'visual', attempt: 1, output: 'Визуальная проверка завершена' },
      ],
      visuals: [{ at: new Date().toISOString(), url: 'http://example.test', blocking: [], notes: [], shots: [] }],
    });
    const review = readRun(box, reviewId);
    const reviewAttempt = review.attempts.find((a) => a.stage === 'plan')!;
    writeRun(box, {
      ...review,
      mode: 'review',
      next: 'gate2',
      waitId: 'разбор-мобильный',
      review: { target: { kind: 'uncommitted' }, tip: review.baseCommit, label: 'Незакоммиченные изменения' },
      reviews: [
        {
          at: new Date().toISOString(),
          blocking: [{ file: 'src/math.js', line: 1, message: 'sub складывает вместо вычитания' }],
          notes: [],
        },
      ],
      attempts: [...review.attempts, { ...reviewAttempt, stage: 'review', attempt: 1 }],
    });

    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors);
    app = opened.app;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.getByRole('button', { name: /^Принять план/ })).toBeEnabled({ timeout: 60_000 });
    await collapseManager(page);
    await page.getByTitle('Свернуть детали (Esc)', { exact: true }).click();
    await expect(page.locator('.details')).toHaveCount(0);
    await expect(page.locator('.run-main')).not.toHaveClass(/is-gate-pinned/);
    await expect(page.locator('.gantt.is-large .gantt-track').first()).toHaveCSS('height', '8px');
    await expect(page.locator('.gantt.is-large .gantt-name > span').first()).toHaveCSS('white-space', 'normal');
    await expect(page.locator('.gantt.is-large .gantt-grid')).toBeHidden();
    await expect(page.locator('.gantt.is-large .gantt-go span').first()).toBeHidden();
    if (await page.locator('.gantt.is-large .gantt-bar b').count())
      await expect(page.locator('.gantt.is-large .gantt-bar b').first()).toBeHidden();
    const outer = page.locator('.run-v3');
    expect(await outer.evaluate((el) => getComputedStyle(el).overflowY)).toBe('auto');
    expect(await outer.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await outer.evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: testInfo.outputPath('07-run-timeline.png') });
    await outer.evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: testInfo.outputPath('07-run-timeline-end.png') });

    for (const [tab, pane] of [
      ['Лог', '.tab-body > .pane:not(.is-hidden) .term'],
      ['Браузер', '.tab-body > .pane-browser:not(.is-hidden)'],
      ['Код', '.tab-body > .pane-code'],
      ['Файлы', '.tab-body > .run-files'],
      ['Git', '.tab-body > .run-files'],
      ['Pull Request', '.tab-body > .pane:not(.is-hidden)'],
    ] as const) {
      await page.getByRole('tab', { name: tab === 'Код' ? /^Код/ : tab, exact: tab !== 'Код' }).click();
      await expect(page.locator('.tab-body')).toHaveAttribute(
        'data-run-tab',
        tab === 'Pull Request'
          ? 'pr'
          : tab === 'Лог'
            ? 'log'
            : tab === 'Браузер'
              ? 'browser'
              : tab === 'Код'
                ? 'code'
                : tab === 'Файлы'
                  ? 'files'
                  : 'git',
      );
      const box = await page.locator(pane).boundingBox();
      expect(box!.height).toBeGreaterThan(100);
      await expectNoHorizontalScroll(page);
    }

    // Соседняя карточка «План» не скрывает заголовок решения; итог агента и визуальная проверка имеют высоту.
    await page.getByRole('tab', { name: 'Таймлайн', exact: true }).click();
    await setWidth(page, 1280, 900);
    if (await page.locator('.details').count()) {
      await page.getByTitle('Свернуть детали (Esc)', { exact: true }).click();
      await expect(page.locator('.details')).toHaveCount(0);
    }
    await page.getByTitle('Открыть детали «План»', { exact: true }).click();
    await expect(page.locator('.details .drawer-title strong')).toHaveText('План');
    await setWidth(page, 360);
    await expect(page.locator('.details .drawer-title strong')).toHaveText('План');
    await expect(page.locator('.run-main > .gatebar .gate-text strong')).toBeVisible();
    expect((await page.locator('.details .plan').boundingBox())!.height).toBeGreaterThan(100);
    await page.getByTitle('Свернуть детали (Esc)', { exact: true }).click();
    await expect(page.locator('.details')).toHaveCount(0);
    await expect(page.getByTitle('Открыть детали «План»', { exact: true })).toBeFocused();
    await setWidth(page, 1280, 900);
    await page.getByTitle('Открыть детали «Реализация»', { exact: true }).click();
    await setWidth(page, 360);
    await expect(page.locator('.details .agent-out')).toBeVisible();
    expect((await page.locator('.details .agent-out').boundingBox())!.height).toBeGreaterThan(100);
    await setWidth(page, 1280, 900);
    await page.getByTitle('Свернуть детали (Esc)', { exact: true }).click();
    await expect(page.locator('.details')).toHaveCount(0);
    await page.getByTitle('Открыть детали «Визуальная проверка»', { exact: true }).click();
    await setWidth(page, 360);
    await expect(page.locator('.details .agent-result')).toBeVisible();
    expect((await page.locator('.details .agent-result').boundingBox())!.height).toBeGreaterThan(100);
    await setWidth(page, 1280, 900);
    await expect(page.locator('.run-v3')).toHaveCSS('overflow', 'hidden');
    await page.screenshot({ path: testInfo.outputPath('wide-run.png') });

    await setWidth(page, 360);
    await page.goto(`${service.origin}/runs/${reviewId}`);
    await expect(page.locator('.gate-text strong')).toHaveText('Разбор', { timeout: 60_000 });
    await expect(page.locator('.tab-body')).toHaveAttribute('data-run-tab', 'notes');
    await expect(page.locator('.run-main')).not.toHaveClass(/is-gate-pinned/);
    await expect.poll(async () => (await page.locator('.tab-body > .pane-code').boundingBox())!.height).toBeGreaterThan(100);
    await page.getByRole('tab', { name: /^Код/ }).click();
    await expect(page.locator('.tab-body')).toHaveAttribute('data-run-tab', 'code');
    expect((await page.locator('.tab-body > .pane-code').boundingBox())!.height).toBeGreaterThan(100);
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: testInfo.outputPath('code-review-mobile.png') });
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a вкладки: дифф', async ({ playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  const shot = (name: string) => testInfo.outputPath(`${name}.png`);
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    const run = readRun(box, runId);
    writeRun(box, {
      ...run,
      next: 'gate2',
      waitId: 'приёмка-вкладки',
      reviews: [
        {
          at: new Date().toISOString(),
          blocking: [{ file: 'src/math.js', line: 1, message: 'mul не проверяет аргументы', origin: 'unfixed' }],
          notes: [],
        },
      ],
    });
    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors, playwright.chromium);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await collapseManager(page);
    await page.route('**/api/core/mergeCheck', (route) =>
      route.fulfill({
        status: 200,
        body: stringify({
          ok: true,
          result: {
            target: 'main',
            behind: 0,
            conflicts: [],
            exact: false,
            overlaps: [{ runId: 'другой-прогон', title: 'Умножение', files: ['src/math.js'] }],
          },
        }),
      }),
    );
    await page.reload();
    await page.getByRole('tab', { name: /^Код/ }).click();
    await expect(page.locator('.diff-files')).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.merge-check')).toContainText('те же файлы правит');
    await expect(page.locator('.merge-check')).toHaveCSS('display', 'block');
    await expect(page.locator('.diff-files-resize')).toBeHidden();
    const filesBox = (await page.locator('.diff-files').boundingBox())!;
    const mainBox = (await page.locator('.diff-main').boundingBox())!;
    expect(mainBox.y).toBeGreaterThanOrEqual(filesBox.y + filesBox.height - 1);
    expect((await page.locator('.diff').evaluate((el) => getComputedStyle(el).gridTemplateColumns)).split(' ')).toHaveLength(1);
    await expect(page.locator('.diff-file-path')).toHaveCSS('text-overflow', 'ellipsis');
    await expect(page.getByRole('button', { name: 'Просмотрено', exact: true })).toBeVisible();
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: shot('10-run-accept') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(page.locator('.run-main > .gatebar')).toBeInViewport();
    await page.screenshot({ path: shot('10-run-accept-end') });
    await expectNoHorizontalScroll(page);

    await page.getByRole('tab', { name: /^Замечания/ }).click();
    await expect(page.locator('.diff-notes-page')).toBeVisible();
    expect((await page.locator('.tab-body').boundingBox())!.height).toBeLessThan(600);
    await expect(page.locator('.tab-body > .pane-code')).toHaveCSS('position', 'static');
    expect((await page.locator('.tab-body > .pane-code').boundingBox())!.height).toBeGreaterThanOrEqual(
      (await page.locator('.diff-notes-page').boundingBox())!.height - 1,
    );
    const noteHit = await page
      .locator('.diff-notes-page .note-loc')
      .first()
      .evaluate((el) => {
        const style = getComputedStyle(el, '::after');
        return { top: style.top, right: style.right, bottom: style.bottom, left: style.left };
      });
    expect(noteHit).toEqual({ top: '-8px', right: '-4px', bottom: '-8px', left: '-4px' });
    const picked = page.locator('.diff-notes-page .note').getByRole('switch').first();
    const wasPicked = await picked.getAttribute('aria-checked');
    await picked.click();
    await page.locator('.diff-notes-page .note-loc').first().click();
    await expect(page.locator('.tab-body')).toHaveAttribute('data-run-tab', 'code');
    await page.getByRole('tab', { name: /^Замечания/ }).click();
    await expect(picked).toHaveAttribute('aria-checked', wasPicked === 'true' ? 'false' : 'true');
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: shot('19-run-notes') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await expect(page.locator('.run-main > .gatebar')).toBeInViewport();
    await page.screenshot({ path: shot('19-run-notes-end') });

    await page.getByRole('tab', { name: /^Код/ }).click();
    await setWidth(page, 601);
    await expect(page.locator('.diff-files-resize')).toHaveCSS('display', 'block');
    expect((await page.locator('.diff').evaluate((el) => getComputedStyle(el).gridTemplateColumns)).split(' ')).toHaveLength(2);
    await setWidth(page, 1280, 900);
    await expectNoHorizontalScroll(page);
    await setWidth(page, 360);

    let decisions = 0;
    await page.route('**/api/core/dispatch', (route) => {
      decisions++;
      return route.continue();
    });
    await page.route('**/api/core/runSnapshot', (route) =>
      route.fulfill({ status: 500, body: stringify({ ok: false, error: { code: 'failed', message: 'Снимок недоступен' } }) }),
    );
    const failedSnapshot = page.waitForResponse(
      (response) => response.url().includes('/api/core/runSnapshot') && response.status() === 500,
    );
    await page.getByRole('button', { name: 'Обновить', exact: true }).click();
    await failedSnapshot;
    expect(decisions).toBe(0);
    expect(readRun(box, runId).status).toBe('waiting');
    await page.unroute('**/api/core/runSnapshot');
    await page.route('**/api/core/runSnapshot', (route) =>
      route.fulfill({
        status: 200,
        body: stringify({ ok: true, result: { run: readRun(box, runId), docs: null, diff: [] } }),
      }),
    );
    await page.reload();
    await expect(page.getByText('Изменений пока нет', { exact: true })).toBeVisible();
    expect((await page.locator('.tab-body').boundingBox())!.height).toBeLessThan(600);
    await expectNoHorizontalScroll(page);
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a вкладки: файлы и Git', async ({ playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  const shot = (name: string) => testInfo.outputPath(`${name}.png`);
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    const run = readRun(box, runId);
    writeRun(box, { ...run, next: 'gate2', waitId: 'файлы-git-вкладки' });
    for (let i = 0; i < 28; i++)
      fs.writeFileSync(path.join(run.worktreePath, `mobile-file-${String(i).padStart(2, '0')}.txt`), `файл ${i}`);
    fs.writeFileSync(path.join(run.worktreePath, 'run-file.txt'), 'содержимое сохранённого прогона');
    for (const name of ['purpleflow/mobile-long-branch-name', 'purpleflow/another-long-branch-name'])
      execFileSync('git', ['branch', name], { cwd: box.repo, stdio: 'ignore' });

    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors, playwright.chromium);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await collapseManager(page);
    await page.getByRole('tab', { name: 'Файлы', exact: true }).click();
    await expect(page.getByRole('treeitem', { name: 'mobile-file-00.txt', exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.tab-body > .run-files')).toHaveCSS('position', 'static');
    await expect(page.locator('.run-main')).toHaveCSS('opacity', '1');
    expect((await page.locator('.chat-tree-row').first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
    const tree = page.locator('.chat-tree');
    expect(await tree.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await page.getByRole('treeitem', { name: 'mobile-file-27.txt', exact: true }).scrollIntoViewIfNeeded();
    await expect(page.getByRole('treeitem', { name: 'mobile-file-27.txt', exact: true })).toBeInViewport();
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: shot('20-run-files-long') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: shot('20-run-files-long-end') });

    await page.getByLabel('Найти файл').fill('run-file.txt');
    await expect(page.getByRole('listitem', { name: 'run-file.txt', exact: true })).toBeVisible();
    expect((await page.locator('.tab-body > .run-files').boundingBox())!.height).toBeLessThan(300);
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: shot('20-run-files') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: shot('20-run-files-end') });
    const searchBox = (await page.locator('.chat-tree-search').boundingBox())!;
    const refreshBox = (await page.locator('.chat-code-bar .btn').boundingBox())!;
    expect(searchBox.x + searchBox.width).toBeLessThanOrEqual(refreshBox.x + 1);
    await page.getByRole('listitem', { name: 'run-file.txt', exact: true }).getByRole('button').click();
    await expect(page.locator('.chat-file-path')).toHaveText('run-file.txt');
    await expect(page.locator('.view-lines')).toContainText('содержимое сохранённого прогона');
    await page.getByRole('button', { name: 'Файлы', exact: true }).click();

    await page.route('**/api/core/listChatFiles', (route) =>
      route.fulfill({ status: 403, body: stringify({ ok: false, error: { code: 'forbidden', message: 'Нет доступа' } }) }),
    );
    await page.locator('.chat-code-bar').getByRole('button', { name: 'Обновить', exact: true }).click();
    await expect(page.getByText('Не удалось получить файлы', { exact: true })).toBeVisible();
    await expect(page.getByText('Нет доступа', { exact: true })).toBeVisible();
    await expectNoHorizontalScroll(page);
    await page.unroute('**/api/core/listChatFiles');
    await page.locator('.chat-code-bar').getByRole('button', { name: 'Обновить', exact: true }).click();
    await expect(page.getByLabel('Найти файл')).toBeVisible();

    await page.getByRole('tab', { name: 'Git', exact: true }).click();
    await expect(page.locator('.git-row').first()).toBeVisible({ timeout: 60_000 });
    await expect(page.locator('.git-bar')).toHaveCSS('flex-wrap', 'nowrap');
    await expect(page.locator('.git-row .git-meta').first()).toBeHidden();
    await expect(page.locator('.git-row .git-msg').first()).toHaveCSS('order', '-1');
    expect((await page.locator('.git-row').first().boundingBox())!.height).toBe(30);
    expect((await page.locator('.git-graph').first().boundingBox())!.height).toBe(30);
    expect((await page.locator('.tab-body > .run-files').boundingBox())!.height).toBeLessThan(400);
    await page.locator('.git-branches-toggle').click();
    await expect(page.locator('.git-branches').getByText('purpleflow/mobile-long-branch-name', { exact: true })).toBeVisible();
    await page.locator('.git-branches-toggle').click();
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: shot('21-run-git') });
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: shot('21-run-git-end') });
    await expectNoHorizontalScroll(page);
    const author = execFileSync('git', ['log', '-1', '--format=%an'], { cwd: box.repo, encoding: 'utf8' }).trim();
    await page.locator('.git-row').first().click();
    await expect(page.locator('.git-commit-meta')).toContainText(author);
    await expect(page.locator('.git-commit-meta')).toContainText('сегодня');
    await page.getByRole('button', { name: 'История', exact: true }).click();
    await setWidth(page, 601);
    await expect(page.locator('.git-row .git-meta').first()).toBeVisible();
    await setWidth(page, 1280, 900);
    await expectNoHorizontalScroll(page);
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a вкладки: текущая длинная ветка Git остаётся видимой', async ({ playwright }) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    const branchName = 'purpleflow/mobile-current-long-branch-name';
    execFileSync('git', ['checkout', '-b', branchName], { cwd: box.repo, stdio: 'ignore' });

    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors, playwright.chromium);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await collapseManager(page);
    await page.getByRole('tab', { name: 'Git', exact: true }).click();

    const currentBranch = page.locator('.git-branches-toggle > .mono');
    await expect(currentBranch).toHaveText(branchName, { timeout: 60_000 });
    await expect(currentBranch).toHaveCSS('text-overflow', 'ellipsis');
    const branchBox = (await currentBranch.boundingBox())!;
    expect(branchBox.width).toBeGreaterThan(0);
    expect(await currentBranch.evaluate((el) => el.scrollWidth)).toBeGreaterThan(branchBox.width);
    await expectNoHorizontalScroll(page);
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a вкладки: Pull Request', async ({ playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  const shot = (name: string) => testInfo.outputPath(`${name}.png`);
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    const run = readRun(box, runId);
    writeRun(box, {
      ...run,
      status: 'finished',
      pr: { url: 'https://example.test/pull/42', number: 42, base: 'main', createdAt: new Date().toISOString() },
    });
    let failed = false;
    let details: PrDetails = {
      title: 'Отчёты с результатами вычислений',
      fetchedAt: new Date().toISOString(),
      status: {
        url: 'https://example.test/pull/42',
        number: 42,
        state: 'OPEN',
        draft: false,
        mergeable: true,
        conflicts: false,
        blocked: false,
        behind: true,
        review: 'CHANGES_REQUESTED',
        checks: { total: 3, passed: 1, failed: 1, pending: 1 },
        mergeCommit: null,
      },
      comments: [
        {
          id: 'thread-mobile',
          kind: 'thread',
          author: 'reviewer',
          body: 'Проверьте аргументы перед вычислением.',
          at: new Date().toISOString(),
          path: 'src/reports/daily/calculations/totals.js',
          line: 8,
        },
      ],
    };
    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors, playwright.chromium);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await collapseManager(page);
    await page.route('**/api/core/getPrDetails', (route) =>
      route.fulfill(
        failed
          ? { status: 500, body: stringify({ ok: false, error: { code: 'failed', message: 'GitHub временно недоступен' } }) }
          : { status: 200, body: stringify({ ok: true, result: details }) },
      ),
    );
    await page.getByRole('tab', { name: 'Pull Request', exact: true }).click();
    await expect(page.locator('.pr-loc')).toContainText('src/reports/daily/calculations/totals.js:8');
    await expect(page.locator('.pr-head')).toHaveCSS('flex-direction', 'column');
    await expect(page.locator('.pr-action-row')).toHaveCSS('flex-direction', 'column');
    await expect(page.locator('.pr-loc')).toHaveCSS('overflow-wrap', 'anywhere');
    expect((await page.locator('.pr-loc').boundingBox())!.height).toBeGreaterThan(20);
    for (const button of await page.locator('.pr-action-row .btn, .pr-refresh .btn').all()) {
      const buttonBox = (await button.boundingBox())!;
      await expect.poll(async () => (await button.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(360);
    }
    await expect(page.getByRole('button', { name: 'Обновить ветку', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Отработать (1)', exact: true })).toBeVisible();
    await page.locator('.run-v3').evaluate((el) => {
      const main = el.querySelector('.run-main');
      if (main) el.scrollTop += main.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: shot('22-run-pr') });
    await page.locator(".tab-body[data-run-tab='pr'] .scroll").evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.getByRole('button', { name: 'Отработать (1)', exact: true }).scrollIntoViewIfNeeded();
    await expect(page.getByRole('button', { name: 'Обновить ветку', exact: true })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Отработать (1)', exact: true })).toBeInViewport();
    await page.screenshot({ path: shot('22-run-pr-end') });
    await expectNoHorizontalScroll(page);

    await setWidth(page, 601);
    await expect(page.locator('.pr-head')).toHaveCSS('flex-direction', 'row');
    await expect(page.locator('.pr-action-row')).toHaveCSS('flex-direction', 'row');
    await setWidth(page, 1280, 900);
    await expectNoHorizontalScroll(page);
    await setWidth(page, 360);

    const dispatches: { type: string; runId: string; items?: unknown[]; note?: string }[] = [];
    await page.route('**/api/core/dispatch', async (route) => {
      const body = parse(route.request().postData()!) as { args: (typeof dispatches)[number][] };
      dispatches.push(body.args[0]);
      await route.fulfill({ status: 200, body: stringify({ ok: true, result: {} }) });
    });
    await page.getByRole('button', { name: 'Обновить ветку', exact: true }).click();
    await expect.poll(() => dispatches.length).toBe(1);
    expect(dispatches[0]).toEqual({ type: 'run.updateBranch', runId });
    await page.getByRole('tab', { name: 'Pull Request', exact: true }).click();
    await page.getByPlaceholder(/Ваш комментарий к доработке/).fill('Проверьте граничные случаи');
    await page.getByRole('button', { name: 'Отработать (1)', exact: true }).click();
    await expect.poll(() => dispatches.length).toBe(2);
    expect(dispatches[1]).toMatchObject({
      type: 'run.prFollowup',
      runId,
      note: 'Проверьте граничные случаи',
      items: [{ id: 'thread-mobile', path: 'src/reports/daily/calculations/totals.js', line: 8 }],
    });

    await page.getByRole('tab', { name: 'Pull Request', exact: true }).click();
    failed = true;
    await page.locator('.pr-refresh').getByRole('button', { name: 'Обновить', exact: true }).click();
    await expect(page.locator('.inline-error')).toContainText('GitHub временно недоступен');
    await expectNoHorizontalScroll(page);
    failed = false;
    details = { ...details, status: { ...details.status, state: 'CLOSED' }, comments: [] };
    await page.locator('.pr-refresh').getByRole('button', { name: 'Обновить', exact: true }).click();
    await expect(page.getByText('Закрыт', { exact: true })).toBeVisible();
    await expect(page.locator('.pr-action')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /^Отработать/ })).toHaveCount(0);
    expect(dispatches).toHaveLength(2);
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a каркас: меню', async () => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    for (let i = 0; i < 24; i++) await createProjectChat(service, box.repo);
    const projectUrl = `${service.origin}/projects/${encodeURIComponent(box.repo)}`;
    const opened = await openWeb(box, service, projectUrl, errors);
    app = opened.app;
    const page = opened.page;
    // Широкое сохранённое значение — панель развёрнута. На телефоне при первом открытии она всё равно свёрнута.
    await page.evaluate((key) => localStorage.setItem(key, '0'), SIDEBAR_KEY);
    await setWidth(page, 360);
    await page.reload();
    const mini = page.locator('.side-mini .side-icon').first();
    const panel = page.getByRole('dialog', { name: 'Меню' });
    await expect(mini).toBeVisible();
    await expect(page.locator('aside.side')).toHaveCount(0);
    await expect(mini).toHaveAttribute('aria-expanded', 'false');
    const miniBox = (await mini.boundingBox())!;
    expect(miniBox.width).toBeGreaterThanOrEqual(44);
    expect(miniBox.height).toBeGreaterThanOrEqual(44);

    // Открытие: фокус на кнопке сворачивания внутри панели, фон недоступен.
    await mini.click();
    await expect(panel).toBeVisible();
    const close = panel.locator('.side-top .side-icon');
    await expect(close).toBeFocused();
    await expect(close).toHaveAttribute('aria-expanded', 'true');
    await expect(page.locator('main.main')).toHaveAttribute('inert', '');
    // Tab и Shift+Tab не выходят из панели.
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('aside.side')))).toBe(true);
    }
    for (let i = 0; i < 5; i++) {
      await page.keyboard.press('Shift+Tab');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('aside.side')))).toBe(true);
    }
    // Длинная история прокручивается внутри панели.
    const list = panel.locator('.side-list');
    const scroll = await list.evaluate((el) => {
      el.scrollTop = 10_000;
      return { top: el.scrollTop, overflow: el.scrollHeight > el.clientHeight };
    });
    expect(scroll.overflow).toBe(true);
    expect(scroll.top).toBeGreaterThan(0);

    // Esc закрывает, фокус возвращается на кнопку свёрнутой панели.
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(mini).toBeFocused();
    await expect(page.locator('main.main')).not.toHaveAttribute('inert', '');

    // Касание затемнения.
    await mini.click();
    await expect(panel).toBeVisible();
    await page.mouse.click(345, 400);
    await expect(panel).toHaveCount(0);
    await expect(mini).toBeFocused();

    // Вложенные меню: открытие одного закрывает другое, первый Esc закрывает вложенное, второй — панель.
    await mini.click();
    const create = panel.getByRole('button', { name: /Создать/ });
    const projects = panel.getByRole('button', { name: /^Проекты/ });
    await create.click();
    await expect(panel.getByRole('menuitem', { name: /Задача/ })).toBeVisible();
    await projects.focus();
    await page.keyboard.press('Enter');
    await expect(panel.getByRole('menu', { name: 'Последние проекты' })).toBeVisible();
    await expect(panel.getByRole('menuitem', { name: /Задача/ })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(panel.getByRole('menu', { name: 'Последние проекты' })).toHaveCount(0);
    await expect(projects).toBeFocused();
    await expect(panel).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await expect(mini).toBeFocused();
    // Закрытие панели сбрасывает вложенные меню.
    await mini.click();
    await create.click();
    await page.mouse.click(345, 700);
    await expect(panel).toHaveCount(0);
    await mini.click();
    await expect(panel.getByRole('menuitem', { name: /Задача/ })).toHaveCount(0);

    // Переход к текущему проекту через пункт меню закрывает панель.
    await projects.click();
    await panel.getByRole('menu', { name: 'Последние проекты' }).getByRole('menuitem', { name: /demo/ }).click();
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(projectUrl);
    await expect(mini).toBeFocused();

    // «Что нового»: панель закрыта, фокус на «Закрыть», Esc возвращает его на кнопку панели.
    await mini.click();
    await panel.getByRole('button', { name: 'Что нового' }).click();
    await expect(panel).toHaveCount(0);
    const whatsNew = page.getByRole('dialog', { name: /Что нового|Обновились/ });
    await expect(whatsNew).toBeVisible();
    await expect(whatsNew.getByRole('button', { name: 'Закрыть' })).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(whatsNew).toHaveCount(0);
    await expect(mini).toBeFocused();

    // Переход из «Ждут вас», затем Back и Forward при открытой панели.
    await mini.click();
    await panel.locator('.side-group.is-attention .side-run').first().click();
    await expect(panel).toHaveCount(0);
    await expect(page).toHaveURL(`${service.origin}/runs/${runId}`);
    await expect(mini).toBeFocused();
    await mini.click();
    await page.goBack();
    await expect(page).toHaveURL(projectUrl);
    await expect(panel).toHaveCount(0);
    await mini.click();
    await page.goForward();
    await expect(page).toHaveURL(`${service.origin}/runs/${runId}`);
    await expect(panel).toHaveCount(0);

    // Пока меню открыто, Ctrl+Enter не решает гейт; после закрытия — одно решение.
    const approve = page.getByRole('button', { name: /^Принять план/ });
    await expect(approve).toBeEnabled({ timeout: 60_000 });
    let decisions = 0;
    await page.route('**/api/core/dispatch', (route) => {
      decisions++;
      return route.continue();
    });
    await mini.click();
    await expect(panel).toBeVisible();
    await page.keyboard.press('Control+Enter');
    await page.keyboard.press('Control+Shift+Enter');
    await page.waitForTimeout(300);
    expect(decisions).toBe(0);
    await page.keyboard.press('Escape');
    await expect(panel).toHaveCount(0);
    await page.keyboard.press('Control+Enter');
    await expect.poll(() => decisions).toBe(1);
    await page.waitForTimeout(300);
    expect(decisions).toBe(1);
    await page.unroute('**/api/core/dispatch');

    // Ctrl+B сразу после переходов 600 ↔ 601: в узком режиме — временное меню, широкая запись прежняя.
    const saved = () => page.evaluate((key) => localStorage.getItem(key), SIDEBAR_KEY);
    await page.goto(`${service.origin}/`);
    const task = page.getByLabel('Что сделать');
    await task.fill('Черновик, который переживёт смену ширины');
    await setWidth(page, 601);
    await expect(page.locator('aside.side')).toBeVisible();
    await page.keyboard.press('Control+b');
    await expect(page.locator('aside.side')).toHaveCount(0);
    expect(await saved()).toBe('1');
    await setWidth(page, 600);
    await expect(panel).toHaveCount(0);
    await page.keyboard.press('Control+b');
    await expect(panel).toBeVisible();
    expect(await saved()).toBe('1');
    await page.keyboard.press('Control+b');
    await expect(panel).toHaveCount(0);
    expect(await saved()).toBe('1');
    await page.keyboard.press('Control+b');
    await expect(panel).toBeVisible();
    await setWidth(page, 601);
    await expect(page.getByRole('dialog', { name: 'Меню' })).toHaveCount(0);
    await expect(page.locator('aside.side')).toHaveCount(0);
    await expect(page.locator('main.main')).not.toHaveAttribute('inert', '');
    await page.keyboard.press('Control+b');
    await expect(page.locator('aside.side')).toBeVisible();
    expect(await saved()).toBe('0');
    await setWidth(page, 600);
    await expect(page.locator('aside.side')).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expect(task).toHaveValue('Черновик, который переживёт смену ширины');
    await mini.click();
    await page.keyboard.press('Escape');
    await expect(task).toHaveValue('Черновик, который переживёт смену ширины');
    expect(await saved()).toBe('0');

    // Перезагрузка закрывает мобильное меню.
    await mini.click();
    await expect(panel).toBeVisible();
    await page.reload();
    await expect(mini).toBeVisible();
    await expect(panel).toHaveCount(0);
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a каркас: проекты и новая задача', async ({ playwright: _playwright }, testInfo) => {
  // Длинный неразрывный путь и длинная ветка: «Репозиторий» обязан показать их целиком.
  const longRoot = fs.mkdtempSync(path.join(os.tmpdir(), `pf-${'verylongdirectorynamewithoutbreaks'.repeat(3)}-`));
  const box = makeSandbox({ tmpRoot: longRoot });
  const branch = `feature/${'very-long-branch-name-without-spaces'.repeat(3)}`;
  box.git('checkout', '-qb', branch);
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  const shot = (name: string) => testInfo.outputPath(`${name}.png`);
  try {
    service = await startWebService(box);
    const opened = await openWeb(box, service, `${service.origin}/projects`, errors);
    app = opened.app;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });

    // Пустой список: подсказка читается в одну колонку без горизонтальной прокрутки.
    await expect(page.getByText('Проектов пока нет')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: shot('01-projects-empty') });

    // 01: проекты в одну колонку.
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    await page.reload();
    await expect(page.locator('.project-card').first()).toBeVisible();
    const cols = await page.locator('.project-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length);
    expect(cols).toBe(1);
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: shot('01-projects') });
    await setWidth(page, 1280, 900);
    await page.screenshot({ path: shot('wide-projects') });
    await setWidth(page, 360);

    // 02: меню поверх экрана.
    await page.locator('.side-mini .side-icon').first().click();
    await expect(page.getByRole('dialog', { name: 'Меню' })).toBeVisible();
    const side = (await page.locator('aside.side').boundingBox())!;
    expect(side.x).toBe(0);
    expect(side.width).toBeLessThanOrEqual(304);
    await page.screenshot({ path: shot('02-menu') });
    await page.keyboard.press('Escape');

    // 03: обзор проекта, длинные значения переносятся, «Открыть» под путём.
    await page.goto(`${service.origin}/projects/${encodeURIComponent(box.repo)}`);
    const repoCard = page.locator('.overview-card').filter({ has: page.getByRole('heading', { name: 'Репозиторий' }) });
    await expect(repoCard.locator('.facts')).toContainText(branch);
    const folder = repoCard.locator('.facts dd').first();
    const pathText = folder.locator('.mono');
    expect(await pathText.evaluate((el) => el.scrollWidth <= el.clientWidth && el.textContent!.length > 60)).toBe(true);
    expect(await pathText.evaluate((el) => getComputedStyle(el).textOverflow)).toBe('clip');
    const branchText = repoCard.locator('.facts dd').nth(1).locator('.mono');
    await expect(branchText).toHaveText(branch);
    // Прямоугольники строк текста — внутри карточки.
    const outside = await repoCard.evaluate((card) => {
      const c = card.getBoundingClientRect();
      const out: string[] = [];
      for (const el of card.querySelectorAll('.facts dd .mono')) {
        const range = document.createRange();
        range.selectNodeContents(el);
        for (const r of range.getClientRects())
          if (r.left < c.left - 0.5 || r.right > c.right + 0.5) out.push(`${el.textContent} ${r.left}–${r.right} вне ${c.left}–${c.right}`);
      }
      return out;
    });
    expect(outside).toEqual([]);
    const open = folder.getByRole('button', { name: 'Открыть' });
    const openBox = (await open.boundingBox())!;
    const pathBox = (await pathText.boundingBox())!;
    expect(openBox.y).toBeGreaterThanOrEqual(pathBox.y + pathBox.height - 1);
    // Вкладки переносятся, фон — у активной вкладки.
    const tabs = page.locator('.page-tabs .pilltabs');
    const onTab = tabs.locator('.tab.is-on');
    expect(await onTab.evaluate((el) => getComputedStyle(el).backgroundColor)).not.toBe('rgba(0, 0, 0, 0)');
    expect(await tabs.locator('.pill-indicator').evaluate((el) => getComputedStyle(el).display)).toBe('none');
    expect((await tabs.boundingBox())!.width).toBeLessThanOrEqual(360);
    expect(await page.locator('.overview-grid').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(1);
    await expectNoHorizontalScroll(page);
    await page.evaluate(() => document.querySelectorAll('.scroll').forEach((el) => (el.scrollTop = 0)));
    await page.screenshot({ path: shot('03-project') });
    await setWidth(page, 1280, 900);
    await page.screenshot({ path: shot('wide-project') });
    await setWidth(page, 360);

    // 18: новая задача в одну колонку, маршрут под описанием, кнопки от 44 px.
    await page.goto(`${service.origin}/?project=${encodeURIComponent(box.repo)}`);
    const task = page.getByLabel('Что сделать');
    await expect(task).toBeVisible();
    await task.fill('Добавить экспорт отчёта в CSV');
    const sheet = (await page.locator('.task-sheet').boundingBox())!;
    const aside = page.locator('.newtask-aside');
    const asideBox = (await aside.boundingBox())!;
    expect(asideBox.y).toBeGreaterThanOrEqual(sheet.y + sheet.height);
    expect(Math.abs(asideBox.width - sheet.width)).toBeLessThanOrEqual(1);
    const pick = (await page.locator('.project-pick').boundingBox())!;
    const topbar = (await page.locator('.topbar').boundingBox())!;
    expect(pick.width).toBeGreaterThanOrEqual(topbar.width - 2 * 16 - 1);
    const startBtn = page.getByRole('button', { name: 'Запустить прогон' });
    expect((await startBtn.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await expect(page.locator('.task-foot .kbd-hint')).toBeHidden();
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: shot('18-new-task') });
    await aside.getByText('Где работать').scrollIntoViewIfNeeded();
    await expect(aside.getByText('Где работать')).toBeInViewport();
    await page.locator('.screen > .scroll').evaluate((el) => (el.scrollTop = el.scrollHeight));
    await page.screenshot({ path: shot('18-new-task-end') });

    // Ошибка запуска видна и не расширяет страницу.
    await page.route('**/api/core/dispatch', (route) =>
      route.fulfill({
        status: 400,
        body: stringify({ ok: false, error: { code: 'start-failed', message: `Не удалось запустить: ${'длинная-причина-'.repeat(8)}` } }),
      }),
    );
    await startBtn.click();
    await expect(page.locator('.actionbar-error')).toBeVisible();
    await expectNoHorizontalScroll(page);
    await expect(task).toHaveValue('Добавить экспорт отчёта в CSV');
    await page.unroute('**/api/core/dispatch');

    // Широкий браузер: прежняя раскладка.
    await setWidth(page, 1280, 900);
    await expect(page.locator('aside.side')).toBeVisible();
    expect(await page.locator('.side-mini').count()).toBe(0);
    await page.locator('.screen > .scroll').evaluate((el) => (el.scrollTop = 0));
    await page.screenshot({ path: shot('wide-new-task') });
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
    fs.rmSync(longRoot, { recursive: true, force: true });
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a каркас: статистика и неразрывная ошибка не расширяют страницу', async ({ playwright: _playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    const opened = await openWeb(box, service, `${service.origin}/projects/${encodeURIComponent(box.repo)}`, errors);
    app = opened.app;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });

    const stats = page.locator('.stats-cols');
    await expect(stats).toBeVisible();
    expect(await stats.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)).toBe(1);
    expect(await stats.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: testInfo.outputPath('03-project-stats.png') });

    await page.goto(`${service.origin}/?project=${encodeURIComponent(box.repo)}`);
    const task = page.getByLabel('Что сделать');
    await expect(task).toBeVisible();
    await task.fill('Добавить экспорт отчёта в CSV');
    const token = 'x'.repeat(400);
    await page.route('**/api/core/dispatch', (route) =>
      route.fulfill({
        status: 400,
        body: stringify({ ok: false, error: { code: 'start-failed', message: `Не удалось запустить: ${token}` } }),
      }),
    );
    await page.getByRole('button', { name: 'Запустить прогон' }).click();
    const error = page.locator('.actionbar-error');
    await expect(error).toContainText(token);
    expect(await error.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await expectNoHorizontalScroll(page);
    await expect(task).toHaveValue('Добавить экспорт отчёта в CSV');
    await page.screenshot({ path: testInfo.outputPath('18-new-task-unbroken-error.png') });
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a каркас: ревью коммита помещается на телефоне', async ({ playwright: _playwright }, testInfo) => {
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  const errors: string[] = [];
  try {
    service = await startWebService(box);
    const opened = await openWeb(box, service, `${service.origin}/?project=${encodeURIComponent(box.repo)}`, errors);
    app = opened.app;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });

    await page.getByRole('radio', { name: 'Ревью кода', exact: true }).click();
    const target = page.locator('.review-target');
    await expect(target).toBeVisible();
    await page.getByRole('radio', { name: 'Коммит', exact: true }).click();
    const commit = page.getByRole('button', { name: 'Коммит', exact: true });
    await expect(commit).toBeEnabled();

    const targetBox = (await target.boundingBox())!;
    const filesBox = (await page.getByRole('radio', { name: 'Файлы', exact: true }).boundingBox())!;
    expect(filesBox.x).toBeGreaterThanOrEqual(targetBox.x);
    expect(filesBox.x + filesBox.width).toBeLessThanOrEqual(targetBox.x + targetBox.width + 1);
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: testInfo.outputPath('18-review-commit.png') });

    await commit.click();
    const popup = page.getByRole('listbox');
    await expect(popup).toBeVisible();
    const firstLabel = popup.locator('.dd-opt-label').first();
    await expect(firstLabel).toBeVisible();
    const popupBox = (await popup.boundingBox())!;
    const labelBox = (await firstLabel.boundingBox())!;
    expect(popupBox.x).toBeGreaterThanOrEqual(0);
    expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(360);
    expect(labelBox.x).toBeGreaterThanOrEqual(popupBox.x);
    expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(popupBox.x + popupBox.width);
    await expectNoHorizontalScroll(page);
    await page.screenshot({ path: testInfo.outputPath('18-review-commit-popup.png') });
  } finally {
    if (app) await app.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a панели: менеджер', async ({ playwright }, testInfo) => {
  test.setTimeout(120_000);
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  const layoutKey = 'purpleflow.manager';
  try {
    service = await startWebService(box);
    const runId = await startRun(service, box.repo);
    await waitForGate(box, runId);
    const opened = await openWeb(box, service, `${service.origin}/runs/${runId}`, errors, playwright.chromium);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await expect(page.getByRole('button', { name: /^Принять план/ })).toBeEnabled({ timeout: 60_000 });

    const manager = page.locator('.manager');
    await expect(manager).toHaveClass(/is-collapsed/);
    expect(await page.evaluate((key) => localStorage.getItem(key), layoutKey)).toBeNull();
    await page.getByTitle('Развернуть чат с менеджером', { exact: true }).click();
    await expect(manager).not.toHaveClass(/is-collapsed/);
    await expect(manager).toHaveCSS('opacity', '1');
    await page.locator('.run-v3').evaluate((el) => (el.scrollTop = 0));
    await page.screenshot({ path: testInfo.outputPath('11-run-manager.png'), animations: 'disabled' });
    const input = page.locator('.manager-compose textarea');
    await input.fill('Черновик с вложением');
    await page.locator('.manager-compose input[type=file]').setInputFiles({
      name: 'screen.png',
      mimeType: 'image/png',
      buffer: Buffer.from('png'),
    });
    await expect(page.locator('.manager-images img')).toHaveCount(1);
    expect(await page.evaluate((key) => localStorage.getItem(key), layoutKey)).toBeNull();

    await setWidth(page, 601);
    await expect(manager).not.toHaveClass(/is-collapsed/);
    await expect(input).toHaveValue('Черновик с вложением');
    await expect(page.locator('.manager-images img')).toHaveCount(1);
    await collapseManager(page);
    expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).collapsed, layoutKey)).toBe(true);
    await setWidth(page, 600);
    await expect(manager).not.toHaveClass(/is-collapsed/);
    await expect(input).toHaveValue('Черновик с вложением');
    await collapseManager(page);
    expect(await page.evaluate((key) => JSON.parse(localStorage.getItem(key)!).collapsed, layoutKey)).toBe(true);
    await page.reload();
    await expect(manager).toHaveClass(/is-collapsed/);
    await setWidth(page, 601);
    await expect(manager).toHaveClass(/is-collapsed/);

    const at = new Date().toISOString();
    const messages: ManagerMessage[] = Array.from({ length: 12 }, (_, i) => ({
      id: `manager-${i}`,
      at,
      role: i % 2 ? 'manager' : 'user',
      text:
        i === 3
          ? 'Не удалось получить ответ. Повторите вопрос после проверки соединения.'
          : i === 11
            ? 'Можно оставить заметку агенту перед следующим запуском.'
            : `${i % 2 ? 'Всё идёт по плану' : 'Что сейчас мешает?'} — длинная строка ${'с подробностями '.repeat(8)}`,
      ...(i === 3 ? { error: true } : {}),
      ...(i === 11 ? { action: { kind: 'note' as const, text: 'Проверить мобильную раскладку' }, actionState: 'proposed' as const } : {}),
    }));
    await page.route('**/api/core/getManagerChat', (route) =>
      route.fulfill({ status: 200, body: stringify({ ok: true, result: { messages, thinking: false } }) }),
    );
    await setWidth(page, 360);
    await page.reload();
    await page.getByTitle('Развернуть чат с менеджером', { exact: true }).click();
    await expect(page.locator('.manager-list .msg')).toHaveCount(12);
    await expect(manager).toHaveCSS('opacity', '1');
    await input.fill('Черновик с вложением');
    await page.locator('.manager-compose input[type=file]').setInputFiles({
      name: 'screen.png',
      mimeType: 'image/png',
      buffer: Buffer.from('png'),
    });
    await page.locator('.run-v3').evaluate((el) => {
      const manager = el.querySelector('.manager');
      if (manager) el.scrollTop += manager.getBoundingClientRect().top - 56;
    });
    await page.screenshot({ path: testInfo.outputPath('16-run-manager-long.png'), animations: 'disabled' });
    await setWidth(page, 360, 420);
    expect((await manager.boundingBox())!.height).toBeLessThanOrEqual(420 * 0.6 + 1);
    const list = page.locator('.manager-list');
    const scroll = await list.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
      return { overflow: el.scrollHeight > el.clientHeight, top: el.scrollTop };
    });
    expect(scroll.overflow).toBe(true);
    expect(scroll.top).toBeGreaterThan(0);
    await expect(page.getByRole('button', { name: 'Применить', exact: true })).toBeVisible();
    const collapse = page.getByRole('button', { name: 'Свернуть чат', exact: true });
    await collapse.scrollIntoViewIfNeeded();
    await expect(collapse).toBeInViewport();
    await input.scrollIntoViewIfNeeded();
    await expect(input).toBeInViewport();
    await expect(input).toHaveValue('Черновик с вложением');
    await expectNoHorizontalScroll(page);
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});

test('Ф8a панели: чат', async ({ playwright }, testInfo) => {
  test.setTimeout(120_000);
  const box = makeSandbox();
  let service: WebService | undefined;
  let app: ElectronApplication | undefined;
  let browser: Browser | undefined;
  const errors: string[] = [];
  const paneKey = 'purpleflow.chatPane';
  try {
    service = await startWebService(box);
    const chatId = await createProjectChat(service, box.repo);
    const chatFile = path.join(box.profile, 'data', 'chats', `${chatId}.json`);
    const stored = JSON.parse(fs.readFileSync(chatFile, 'utf8')) as ChatFile;
    stored.title = 'Расскажи, как устроен модуль математики';
    stored.messages = [
      { id: 'user-1', role: 'user', at: stored.createdAt, text: 'Расскажи, как устроен модуль математики' },
      {
        id: 'answer-1',
        role: 'assistant',
        at: stored.createdAt,
        text: '| Механизм | Зачем |\n| --- | --- |\n| cgroups | ресурсы |\n\n```ts\nconst a: number = 1;\n```\n\nОченьДлинныйИдентификаторБезПробеловКоторыйДолженПереноситьсяВнутриЛенты',
      },
      { id: 'answer-error', role: 'assistant', at: stored.createdAt, text: '', error: 'Ответ оборвался. Повторите сообщение.' },
    ];
    fs.writeFileSync(chatFile, JSON.stringify(stored, null, 2));
    const opened = await openWeb(box, service, `${service.origin}/chats/${chatId}`, errors, playwright.chromium);
    app = opened.app;
    browser = opened.browser;
    const page = opened.page;
    await page.evaluate((key) => localStorage.setItem(key, 'session'), paneKey);
    await setWidth(page, 360);
    await emulateTouch(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload();
    const rail = page.locator('.chat-side.is-collapsed');
    const side = page.locator('.chat-side:not(.is-collapsed)');
    const main = page.locator('.chat-main');
    const input = page.locator('.chat-compose textarea');
    await expect(rail).toBeVisible();
    await expect(side).toHaveCount(0);
    await expect(page.locator('.chat-list')).toContainText('ОченьДлинныйИдентификатор');
    await input.fill('Черновик мобильного чата');
    await page.screenshot({ path: testInfo.outputPath('12-chat.png') });
    await expectNoHorizontalScroll(page);

    const sessionRail = rail.getByRole('button', { name: 'Сессия', exact: true });
    await sessionRail.click();
    await expect(side).toBeVisible();
    const close = side.getByRole('button', { name: 'Скрыть панель', exact: true });
    await expect(close).toBeFocused();
    await expect(main).toHaveAttribute('inert', '');
    await page.screenshot({ path: testInfo.outputPath('13-chat-panel.png') });
    for (let i = 0; i < 12; i++) {
      await page.keyboard.press('Tab');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.chat-side:not(.is-collapsed)')))).toBe(true);
    }
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press('Shift+Tab');
      expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.chat-side:not(.is-collapsed)')))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(side).toBeHidden();
    await expect(main).not.toHaveAttribute('inert', '');
    await expect(sessionRail).toBeFocused();
    expect(await page.evaluate((key) => localStorage.getItem(key), paneKey)).toBe('session');

    const browserRail = rail.getByRole('button', { name: 'Браузер', exact: true });
    await browserRail.click();
    await page.getByLabel('Адрес', { exact: true }).fill(`${service.origin}/login`);
    await page.getByRole('button', { name: 'Открыть адрес', exact: true }).click();
    const view = side.locator('webview');
    await expect(view).toBeVisible();
    await view.evaluate((el) => ((el as HTMLElement).dataset.f8aIdentity = 'один-экземпляр'));
    await expect(view).toHaveAttribute('src', `${service.origin}/login`);
    expect(await page.evaluate((key) => localStorage.getItem(key), paneKey)).toBe('session');

    await side.getByRole('tab', { name: 'Запуск', exact: true }).click();
    expect((await page.locator('.chat-run').boundingBox())!.height).toBeGreaterThan(100);
    await side.getByRole('tab', { name: 'Сессия', exact: true }).click();
    await side.getByRole('tab', { name: 'Браузер', exact: true }).click();
    await expect(view).toHaveAttribute('data-f8a-identity', 'один-экземпляр');
    await expect(view).toHaveAttribute('src', `${service.origin}/login`);

    await setWidth(page, 601);
    await expect(side.getByRole('tab', { name: 'Сессия', exact: true })).toHaveAttribute('aria-selected', 'true');
    await expect(view).toHaveAttribute('data-f8a-identity', 'один-экземпляр');
    await expect(input).toHaveValue('Черновик мобильного чата');
    await close.click();
    expect(await page.evaluate((key) => localStorage.getItem(key), paneKey)).toBe('');
    await expect(side).toBeHidden();
    await setWidth(page, 600);
    await expect(side).toBeVisible();
    await expect(view).toHaveAttribute('data-f8a-identity', 'один-экземпляр');
    await expect(view).toHaveAttribute('src', `${service.origin}/login`);
    expect(await page.evaluate((key) => localStorage.getItem(key), paneKey)).toBe('');
    await setWidth(page, 601);
    await expect(side).toBeHidden();
    await setWidth(page, 600);
    await expect(side).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(browserRail).toBeFocused();

    await browserRail.click();
    await page.keyboard.press('Control+b');
    const menu = page.getByRole('dialog', { name: 'Меню' });
    await expect(menu).toBeVisible();
    await menu.getByRole('button', { name: /Создать/ }).click();
    await expect(menu.getByRole('menuitem', { name: /Задача/ })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu.getByRole('menu')).toHaveCount(0);
    await expect(side).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(side).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(side).toBeHidden();

    await browserRail.click();
    await page.keyboard.press('Control+b');
    await menu.getByRole('button', { name: 'Что нового' }).click();
    const dialog = page.getByRole('dialog', { name: /Что нового|Обновились/ });
    await expect(dialog).toBeVisible();
    await expect(side).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(side).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(side).toBeHidden();

    await browserRail.click();
    await close.focus();
    await setWidth(page, 601);
    await expect(side).toBeHidden();
    await expect(rail).toBeVisible();
    expect(await page.evaluate(() => Boolean(document.activeElement?.closest('.chat-side.is-collapsed')))).toBe(true);
    await setWidth(page, 600);
    await expect(side).toBeVisible();
    await expect(view).toHaveAttribute('data-f8a-identity', 'один-экземпляр');
    await expect(view).toHaveAttribute('src', `${service.origin}/login`);
    await expect(input).toHaveValue('Черновик мобильного чата');
    await expect(page.locator('.chat-list')).toContainText('Ответ оборвался');
    expect(await page.evaluate((key) => localStorage.getItem(key), paneKey)).toBe('');
    await expectNoHorizontalScroll(page);
  } finally {
    if (app) await app.close();
    if (browser) await browser.close();
    if (service) await service.stop();
    box.cleanup();
  }
  expect(errors, 'необработанные ошибки страницы').toEqual([]);
});
