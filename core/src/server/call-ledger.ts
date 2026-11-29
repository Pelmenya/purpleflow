import { createHmac, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse, stringify } from 'devalue';
import type { CallScope } from './access.js';
import type { HostCall } from './call-registry.js';
import type { CoreReply, CoreResponse } from './core-reply.js';

export interface PendingCall {
  fingerprint: string;
  scope: CallScope;
  state: 'pending';
}

export interface DoneCall extends CoreResponse {
  fingerprint: string;
  scope: CallScope;
  state: 'done';
}

export type CallLedgerEntry = PendingCall | DoneCall;

export class CallLedgerReadError extends Error {
  constructor(options: { cause?: unknown } = {}) {
    super('Не удалось прочитать запись журнала исходов', options);
    this.name = 'CallLedgerReadError';
  }
}

export interface CallLedger {
  fingerprint(method: HostCall, args: unknown[], expectedWaitId: string | undefined): string;
  read(requestId: string): Promise<CallLedgerEntry | undefined>;
  writePending(requestId: string, call: { fingerprint: string; scope: CallScope }): Promise<void>;
  writeDone(requestId: string, call: { fingerprint: string; scope: CallScope } & CoreResponse): Promise<void>;
}

const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isValidRequestId(value: unknown): value is string {
  return typeof value === 'string' && requestIdPattern.test(value);
}

function openKey(keyFile: string, replaceMissing: boolean): Buffer {
  try {
    const key = fs.readFileSync(keyFile);
    if (key.length !== 32) throw new Error('Некорректный ключ журнала исходов');
    fs.chmodSync(keyFile, 0o600);
    return key;
  } catch (error) {
    if (!replaceMissing || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Не удалось открыть ключ журнала исходов', { cause: error });
    }
  }
  const key = randomBytes(32);
  fs.writeFileSync(keyFile, key, { flag: 'wx', mode: 0o600 });
  return key;
}

function validScope(value: unknown): value is CallScope {
  return value === 'owner' || (Array.isArray(value) && value.every((entry) => typeof entry === 'string'));
}

function validReply(value: unknown): value is CoreReply {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const reply = value as Record<string, unknown>;
  if (reply.ok === true) return Object.hasOwn(reply, 'result');
  if (reply.ok !== false || !reply.error || typeof reply.error !== 'object' || Array.isArray(reply.error)) return false;
  const error = reply.error as Record<string, unknown>;
  return typeof error.code === 'string' && typeof error.message === 'string';
}

function parseEntry(text: string): CallLedgerEntry {
  const value: unknown = parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Некорректная запись');
  const entry = value as Record<string, unknown>;
  if (typeof entry.fingerprint !== 'string' || !/^[0-9a-f]{64}$/.test(entry.fingerprint) || !validScope(entry.scope)) {
    throw new Error('Некорректная запись');
  }
  if (entry.state === 'pending') return value as PendingCall;
  if (
    entry.state === 'done' &&
    typeof entry.status === 'number' &&
    Number.isInteger(entry.status) &&
    entry.status >= 100 &&
    entry.status <= 599 &&
    validReply(entry.reply)
  ) {
    return value as DoneCall;
  }
  throw new Error('Некорректная запись');
}

async function writeEntry(file: string, entry: CallLedgerEntry): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(temporary, 'wx', 0o600);
    await handle.writeFile(stringify(entry), 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.promises.rename(temporary, file);
  } finally {
    await handle?.close().catch(() => {});
    await fs.promises.rm(temporary, { force: true }).catch(() => {});
  }
}

export function openCallLedger(dataDir: string): CallLedger {
  const serverDir = path.join(dataDir, 'server');
  const callsDir = path.join(serverDir, 'calls');
  const keyFile = path.join(serverDir, 'calls.key');
  fs.mkdirSync(callsDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(callsDir, 0o700);
  const replaceMissing = fs.readdirSync(callsDir).length === 0;
  const key = openKey(keyFile, replaceMissing);
  const fileFor = (requestId: string): string => {
    if (!requestIdPattern.test(requestId)) throw new Error('Некорректный идентификатор запроса');
    return path.join(callsDir, requestId);
  };

  return {
    fingerprint(method, args, expectedWaitId) {
      return createHmac('sha256', key).update(method).update('\0').update(stringify({ args, expectedWaitId })).digest('hex');
    },
    async read(requestId) {
      let text: string;
      try {
        text = await fs.promises.readFile(fileFor(requestId), 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw new CallLedgerReadError({ cause: error });
      }
      try {
        return parseEntry(text);
      } catch (error) {
        throw new CallLedgerReadError({ cause: error });
      }
    },
    async writePending(requestId, call) {
      await writeEntry(fileFor(requestId), { ...call, state: 'pending' });
    },
    async writeDone(requestId, call) {
      await writeEntry(fileFor(requestId), { ...call, state: 'done' });
    },
  };
}
