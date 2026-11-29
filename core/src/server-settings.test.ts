import assert from 'node:assert/strict';
import { createDecipheriv, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { SERVER_DEFAULTS } from './server/config.js';
import {
  InvalidSettingsPatchError,
  SettingsKeyUnavailableError,
  openSettingsStore,
  projectPublicSettings,
} from './server/settings-store.js';
import type { CoreSettings } from './types.js';

const linux = { skip: process.platform !== 'linux' };

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pf-server-settings-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dataDir = path.join(root, 'data');
  const keyFile = path.join(root, 'settings-key');
  fs.mkdirSync(dataDir);
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  return { root, dataDir, keyFile, snapshot: path.join(dataDir, 'server', 'settings.enc') };
}

function defaults(): CoreSettings {
  return structuredClone(SERVER_DEFAULTS);
}

function decrypt(file: string, keyFile: string): { container: Record<string, unknown>; settings: CoreSettings } {
  const container = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    version: number;
    nonce: string;
    tag: string;
    data: string;
  };
  const decipher = createDecipheriv('aes-256-gcm', fs.readFileSync(keyFile), Buffer.from(container.nonce, 'base64'));
  decipher.setAAD(Buffer.from('purpleflow-settings-v1'));
  decipher.setAuthTag(Buffer.from(container.tag, 'base64'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(container.data, 'base64')), decipher.final()]).toString('utf8');
  return { container, settings: JSON.parse(plaintext) as CoreSettings };
}

test('хранилище: чистая установка без ключа работает на настройках оператора, запись отклонена', linux, (t) => {
  const { dataDir, snapshot } = fixture(t);
  const initial = defaults();
  const store = openSettingsStore(dataDir, initial);

  assert.deepEqual(store.getSettings(), initial);
  assert.equal(store.encryptionAvailable(), false);
  assert.equal(store.unreadable(), false);
  assert.throws(() => store.applyPatch({ maxParallel: 3 }), SettingsKeyUnavailableError);
  assert.equal(fs.existsSync(snapshot), false);
  assert.deepEqual(store.getSettings(), initial);
});

test('хранилище: частичные патчи атомарно сохраняются, объединяются и переживают открытие заново', linux, (t) => {
  const { dataDir, keyFile, snapshot } = fixture(t);
  const store = openSettingsStore(dataDir, defaults(), keyFile);
  const first = store.applyPatch({ models: { planner: 'custom' }, userConfig: false, maxParallel: 4 });
  const firstBytes = fs.readFileSync(snapshot);

  assert.equal(first.models.planner, 'custom');
  assert.equal(first.models.executor, SERVER_DEFAULTS.models.executor);
  assert.equal(first.userConfig, false);
  assert.equal(first.maxParallel, 4);
  assert.equal(first.proxy.apiKey, '');
  assert.equal(fs.statSync(path.dirname(snapshot)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(snapshot).mode & 0o777, 0o600);
  assert.equal(decrypt(snapshot, keyFile).settings.models.planner, 'custom');
  assert.doesNotMatch(fs.readFileSync(snapshot, 'utf8'), /custom/);

  const second = store.applyPatch({ models: { reviewer: '' }, enabledAgents: ['codex'], efforts: { executor: 'high' } });
  assert.equal(second.models.planner, 'custom');
  assert.equal(second.models.reviewer, '');
  assert.equal(second.userConfig, false);
  assert.deepEqual(second.enabledAgents, ['codex']);
  assert.notDeepEqual(fs.readFileSync(snapshot), firstBytes);
  assert.notEqual(
    (JSON.parse(fs.readFileSync(snapshot, 'utf8')) as { nonce: string }).nonce,
    (JSON.parse(firstBytes.toString('utf8')) as { nonce: string }).nonce,
  );

  const reopened = openSettingsStore(dataDir, defaults(), keyFile);
  assert.deepEqual(reopened.getSettings(), second);
});

test('хранилище: неизвестные поля, proxy, null и неверные значения отклонены без записи', linux, (t) => {
  const { dataDir, keyFile, snapshot } = fixture(t);
  const store = openSettingsStore(dataDir, defaults(), keyFile);
  const current = store.applyPatch({ maxParallel: 3 });
  const before = fs.readFileSync(snapshot);
  const cases: unknown[] = [
    null,
    [],
    { unknown: true },
    { proxy: { baseUrl: 'https://proxy.example' } },
    { maxParallel: null },
    { maxParallel: 0 },
    { userConfig: 'false' },
    { models: null },
    { models: { planner: null } },
    { models: { unknown: 'opus' } },
    { enabledAgents: ['claude', 'claude'] },
  ];

  for (const value of cases) assert.throws(() => store.applyPatch(value), InvalidSettingsPatchError);
  assert.deepEqual(store.getSettings(), current);
  assert.deepEqual(fs.readFileSync(snapshot), before);
});

test('хранилище: непригодный ключ на чистой установке не мешает чтению, годный ключ подхватывается без рестарта', linux, (t) => {
  const { root, dataDir, keyFile } = fixture(t);
  const cases = ['missing', 'short', 'insecure', 'symlink', 'special', 'inside'] as const;
  for (const kind of cases) {
    fs.rmSync(keyFile, { force: true });
    if (kind === 'short') fs.writeFileSync(keyFile, randomBytes(31), { mode: 0o600 });
    if (kind === 'insecure') fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o644 });
    if (kind === 'symlink') {
      const target = path.join(root, 'actual-key');
      fs.writeFileSync(target, randomBytes(32), { mode: 0o600 });
      fs.symlinkSync(target, keyFile);
    }
    if (kind === 'special') {
      fs.rmSync(keyFile, { force: true });
      const store = openSettingsStore(dataDir, defaults(), '/dev/null');
      assert.equal(store.encryptionAvailable(), false);
      continue;
    }
    if (kind === 'inside') {
      const inside = path.join(dataDir, 'key');
      fs.writeFileSync(inside, randomBytes(32), { mode: 0o600 });
      const store = openSettingsStore(dataDir, defaults(), inside);
      assert.equal(store.encryptionAvailable(), false);
      continue;
    }
    const store = openSettingsStore(dataDir, defaults(), kind === 'missing' ? keyFile : keyFile);
    assert.equal(store.encryptionAvailable(), false);
  }

  fs.rmSync(keyFile, { force: true });
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const store = openSettingsStore(dataDir, defaults(), keyFile);
  assert.equal(store.encryptionAvailable(), true);
  fs.rmSync(keyFile);
  assert.equal(store.encryptionAvailable(), false);
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  assert.equal(store.encryptionAvailable(), true);
  store.applyPatch({ maxParallel: 5 });
  assert.equal(openSettingsStore(dataDir, defaults(), keyFile).getSettings().maxParallel, 5);
});

test('хранилище: потерянный или подменённый ключ запрещает запись до возврата исходного', linux, (t) => {
  const { dataDir, keyFile, snapshot } = fixture(t);
  const original = fs.readFileSync(keyFile);
  const store = openSettingsStore(dataDir, defaults(), keyFile);
  const current = store.applyPatch({ maxParallel: 3 });
  const before = fs.readFileSync(snapshot);

  fs.rmSync(keyFile);
  assert.equal(store.encryptionAvailable(), false);
  assert.equal(store.unreadable(), true);
  assert.throws(() => store.applyPatch({ maxParallel: 6 }), SettingsKeyUnavailableError);
  assert.deepEqual(store.getSettings(), current);

  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  assert.equal(store.encryptionAvailable(), false);
  assert.equal(store.unreadable(), true);
  assert.throws(() => store.applyPatch({ maxParallel: 6 }), SettingsKeyUnavailableError);
  assert.deepEqual(fs.readFileSync(snapshot), before);

  fs.writeFileSync(keyFile, original, { mode: 0o600 });
  assert.equal(store.encryptionAvailable(), true);
  assert.equal(store.unreadable(), false);
  assert.equal(store.applyPatch({ maxParallel: 6 }).maxParallel, 6);
});

test('хранилище: существующий снимок без ключа, с неверным ключом или повреждённым tag отклоняет открытие безопасно', linux, (t) => {
  const { dataDir, keyFile, snapshot } = fixture(t);
  const secret = 'секретная-метка-не-показывать';
  const initial = defaults();
  initial.proxy.apiKey = secret;
  openSettingsStore(dataDir, initial, keyFile).applyPatch({ maxParallel: 3 });
  const before = fs.readFileSync(snapshot);
  const assertSafeFailure = (action: () => unknown) => {
    assert.throws(action, (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, new RegExp(secret));
      assert.equal('cause' in error, false);
      return true;
    });
  };

  assertSafeFailure(() => openSettingsStore(dataDir, defaults()));
  assertSafeFailure(() => openSettingsStore(dataDir, defaults(), path.join(path.dirname(keyFile), 'missing')));

  const wrongKey = path.join(path.dirname(keyFile), 'wrong-key');
  fs.writeFileSync(wrongKey, randomBytes(32), { mode: 0o600 });
  assertSafeFailure(() => openSettingsStore(dataDir, defaults(), wrongKey));

  const container = JSON.parse(fs.readFileSync(snapshot, 'utf8')) as { tag: string };
  const tag = Buffer.from(container.tag, 'base64');
  tag[0]! ^= 1;
  container.tag = tag.toString('base64');
  fs.writeFileSync(snapshot, JSON.stringify(container), { mode: 0o600 });
  assertSafeFailure(() => openSettingsStore(dataDir, defaults(), keyFile));
  assert.notDeepEqual(fs.readFileSync(snapshot), before);
});

test('хранилище: сбой rename оставляет прежний снимок и память, временный файл удалён', linux, (t) => {
  const { dataDir, keyFile, snapshot } = fixture(t);
  const store = openSettingsStore(dataDir, defaults(), keyFile);
  const current = store.applyPatch({ maxParallel: 3 });
  const before = fs.readFileSync(snapshot);
  const renameSync = fs.renameSync;
  const marker = 'секрет-из-ошибки-файловой-системы';
  t.mock.method(fs, 'renameSync', (oldPath: fs.PathLike, newPath: fs.PathLike) => {
    if (newPath === snapshot) throw new Error(marker);
    return renameSync(oldPath, newPath);
  });

  assert.throws(
    () => store.applyPatch({ maxParallel: 7 }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.doesNotMatch(error.message, new RegExp(marker));
      assert.equal('cause' in error, false);
      return true;
    },
  );
  assert.deepEqual(store.getSettings(), current);
  assert.deepEqual(fs.readFileSync(snapshot), before);
  assert.deepEqual(
    fs.readdirSync(path.dirname(snapshot)).filter((file) => file.includes('.tmp')),
    [],
  );
});

test('проекция: ключ не раскрывается, адреса очищаются, enabled отражает подстановку прокси', () => {
  const settings = defaults();
  settings.proxy = {
    baseUrl: 'https://user:password@proxy.example/path?secret=query#fragment',
    codexBaseUrl: 'https://codex.example/v1?secret=query#fragment',
    apiKey: 'proxy-secret-123',
  };
  const projected = projectPublicSettings(settings, true);

  assert.deepEqual(projected.proxy, {
    baseUrl: 'https://proxy.example/path',
    codexBaseUrl: 'https://codex.example/v1',
    hasKey: true,
    enabled: true,
  });
  assert.equal(projected.unreadable, true);
  assert.equal('apiKey' in projected, false);
  assert.equal('agentEnv' in projected, false);
  assert.equal(projectPublicSettings({ ...settings, proxy: { ...settings.proxy, baseUrl: '' } }, false).proxy.enabled, false);
});
