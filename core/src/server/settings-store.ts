import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { CoreSettings } from '../model/settings.js';
import { canonicalPath, mergeSettings, SERVER_DEFAULTS } from './config.js';

const VERSION = 1;
const AAD = Buffer.from('purpleflow-settings-v1');
const SNAPSHOT_NAME = 'settings.enc';
const OPEN_FLAGS = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

export type ServerPublicSettings = Omit<CoreSettings, 'proxy'> & {
  proxy: {
    baseUrl: string;
    codexBaseUrl: string;
    hasKey: boolean;
    enabled: boolean;
  };
  unreadable: boolean;
};

export interface SettingsStore {
  getSettings(): CoreSettings;
  encryptionAvailable(): boolean;
  applyPatch(value: unknown): CoreSettings;
  unreadable(): boolean;
}

export class InvalidSettingsPatchError extends Error {
  constructor() {
    super('Некорректный патч настроек');
    this.name = 'InvalidSettingsPatchError';
  }
}

export class SettingsKeyUnavailableError extends Error {
  constructor() {
    super('Ключ шифрования настроек недоступен');
    this.name = 'SettingsKeyUnavailableError';
  }
}

interface Container {
  version: 1;
  nonce: string;
  tag: string;
  data: string;
}

function openError(): Error {
  return new Error('Не удалось открыть зашифрованные настройки');
}

function saveError(): Error {
  return new Error('Не удалось сохранить настройки');
}

function plainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value) as object | null;
  return prototype === Object.prototype || prototype === null;
}

function mergePatch(value: unknown, settings: CoreSettings): void {
  try {
    if (!plainObject(value)) throw new Error('ожидался объект');
    for (const key of ['toolPaths', 'models', 'efforts', 'agents']) {
      const nested = (value as Record<string, unknown>)[key];
      if (nested !== undefined && !plainObject(nested)) throw new Error('ожидался объект');
    }
    mergeSettings('патч настроек', value, settings);
  } catch {
    throw new InvalidSettingsPatchError();
  }
}

export function validateSettingsPatch(value: unknown): void {
  mergePatch(value, structuredClone(SERVER_DEFAULTS));
}

function decodeBase64(value: unknown, bytes: number): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) throw openError();
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== bytes || decoded.toString('base64') !== value) throw openError();
  return decoded;
}

function parseContainer(value: unknown): Container {
  if (!plainObject(value) || value.version !== VERSION) throw openError();
  if (Object.keys(value).some((key) => !['version', 'nonce', 'tag', 'data'].includes(key))) throw openError();
  const nonce = decodeBase64(value.nonce, 12);
  const tag = decodeBase64(value.tag, 16);
  if (typeof value.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value.data)) throw openError();
  const data = Buffer.from(value.data, 'base64');
  if (data.toString('base64') !== value.data) throw openError();
  return { version: VERSION, nonce: nonce.toString('base64'), tag: tag.toString('base64'), data: value.data };
}

function requiredString(record: Record<string, unknown>, key: string): void {
  if (!Object.hasOwn(record, key) || typeof record[key] !== 'string') throw openError();
}

function validateSnapshot(value: unknown): CoreSettings {
  try {
    if (!plainObject(value)) throw openError();
    const allowed = new Set([
      'toolPaths',
      'proxy',
      'models',
      'efforts',
      'agents',
      'enabledAgents',
      'claudeAuth',
      'userConfig',
      'maxParallel',
      'agentTimeoutMin',
      'testTimeoutMin',
    ]);
    if (Object.keys(value).some((key) => !allowed.has(key))) throw openError();
    for (const key of ['toolPaths', 'proxy', 'models', 'agentTimeoutMin', 'testTimeoutMin']) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) throw openError();
    }
    if (!plainObject(value.models) || !plainObject(value.proxy)) throw openError();
    for (const key of ['planner', 'executor', 'reviewer']) requiredString(value.models, key);
    if (Object.keys(value.proxy).some((key) => !['baseUrl', 'codexBaseUrl', 'apiKey'].includes(key))) throw openError();
    requiredString(value.proxy, 'baseUrl');
    requiredString(value.proxy, 'apiKey');
    if (value.proxy.codexBaseUrl !== undefined && typeof value.proxy.codexBaseUrl !== 'string') throw openError();

    const { proxy, ...patch } = value;
    const settings = structuredClone(SERVER_DEFAULTS);
    mergeSettings('снимок настроек', patch, settings);
    settings.proxy = {
      baseUrl: proxy.baseUrl,
      apiKey: proxy.apiKey,
      ...(proxy.codexBaseUrl === undefined ? {} : { codexBaseUrl: proxy.codexBaseUrl }),
    } as CoreSettings['proxy'];
    return settings;
  } catch (error) {
    if (error instanceof InvalidSettingsPatchError) throw openError();
    if (error instanceof Error && error.message === openError().message) throw error;
    throw openError();
  }
}

function decryptSnapshot(text: string, key: Buffer): CoreSettings {
  try {
    const container = parseContainer(JSON.parse(text) as unknown);
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(container.nonce, 'base64'));
    decipher.setAAD(AAD);
    decipher.setAuthTag(Buffer.from(container.tag, 'base64'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(container.data, 'base64')), decipher.final()]).toString('utf8');
    return validateSnapshot(JSON.parse(plaintext) as unknown);
  } catch {
    throw openError();
  }
}

function encryptSnapshot(settings: CoreSettings, key: Buffer): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(AAD);
  const data = Buffer.concat([cipher.update(JSON.stringify(settings), 'utf8'), cipher.final()]);
  const container: Container = {
    version: VERSION,
    nonce: nonce.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return JSON.stringify(container);
}

function inside(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function readKey(dataDir: string, keyFile: string | undefined): Buffer | undefined {
  if (keyFile === undefined) return undefined;
  let fd: number | undefined;
  try {
    if (inside(canonicalPath(dataDir), canonicalPath(keyFile))) return undefined;
    fd = fs.openSync(keyFile, OPEN_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size !== 32) return undefined;
    const key = fs.readFileSync(fd);
    return key.length === 32 ? key : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Открытый файл ключа не используется после проверки.
      }
    }
  }
}

function sameKey(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

function readSnapshot(file: string): string | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, OPEN_FLAGS);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) throw openError();
    return fs.readFileSync(fd, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw openError();
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Содержимое уже прочитано; ошибка закрытия не раскрывает исходную ошибку.
      }
    }
  }
}

function writeSnapshot(file: string, settings: CoreSettings, key: Buffer): void {
  const temporary = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let renamed = false;
  try {
    let fd: number | undefined;
    try {
      fd = fs.openSync(temporary, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      fs.writeFileSync(fd, encryptSnapshot(settings, key), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
    fs.renameSync(temporary, file);
    renamed = true;
  } catch {
    throw saveError();
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(temporary, { force: true });
      } catch {
        // Основная безопасная ошибка сохранения важнее ошибки уборки.
      }
    }
  }
}

function publicUrl(value: string): string {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return '';
    return `${url.origin}${url.pathname === '/' ? '' : url.pathname}`;
  } catch {
    return '';
  }
}

export function projectPublicSettings(settings: CoreSettings, unreadable: boolean): ServerPublicSettings {
  return {
    toolPaths: settings.toolPaths,
    models: settings.models,
    efforts: settings.efforts,
    agents: settings.agents,
    enabledAgents: settings.enabledAgents,
    agentTimeoutMin: settings.agentTimeoutMin,
    testTimeoutMin: settings.testTimeoutMin,
    maxParallel: settings.maxParallel,
    claudeAuth: settings.claudeAuth,
    userConfig: settings.userConfig,
    proxy: {
      baseUrl: publicUrl(settings.proxy.baseUrl),
      codexBaseUrl: publicUrl(settings.proxy.codexBaseUrl ?? ''),
      hasKey: settings.proxy.apiKey.length > 0,
      enabled: Boolean(settings.proxy.baseUrl),
    },
    unreadable,
  };
}

export function openSettingsStore(dataDir: string, defaults: CoreSettings, keyFile?: string): SettingsStore {
  const directory = path.join(dataDir, 'server');
  const snapshotFile = path.join(directory, SNAPSHOT_NAME);
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fs.chmodSync(directory, 0o700);
  } catch {
    throw openError();
  }

  let current = structuredClone(defaults);
  let boundKey: Buffer | undefined;
  let hasSnapshot = false;
  const snapshot = readSnapshot(snapshotFile);
  if (snapshot !== undefined) {
    hasSnapshot = true;
    const key = readKey(dataDir, keyFile);
    if (!key) throw new SettingsKeyUnavailableError();
    current = decryptSnapshot(snapshot, key);
    boundKey = key;
  }

  const availableKey = (): Buffer | undefined => {
    const key = readKey(dataDir, keyFile);
    if (!key || (boundKey && !sameKey(key, boundKey))) return undefined;
    return key;
  };

  return {
    getSettings: () => current,
    encryptionAvailable: () => availableKey() !== undefined,
    unreadable: () => hasSnapshot && availableKey() === undefined,
    applyPatch(value: unknown): CoreSettings {
      const next = structuredClone(current);
      mergePatch(value, next);
      const key = availableKey();
      if (!key) throw new SettingsKeyUnavailableError();
      writeSnapshot(snapshotFile, next, key);
      current = next;
      boundKey = key;
      hasSnapshot = true;
      return current;
    },
  };
}
