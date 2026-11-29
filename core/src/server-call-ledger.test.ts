import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { CallLedgerReadError, openCallLedger, type CallLedger } from './server/call-ledger.js';
import type { CoreResponse } from './server/core-reply.js';

function fixture(t: TestContext): { dataDir: string; ledger: CallLedger } {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-call-ledger-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  return { dataDir, ledger: openCallLedger(dataDir) };
}

function requestFile(dataDir: string, requestId: string): string {
  return path.join(dataDir, 'server', 'calls', requestId);
}

test('журнал: pending и done сохраняют отпечаток, scope и полный публичный ответ', async (t) => {
  const { dataDir, ledger } = fixture(t);
  const requestId = crypto.randomUUID();
  const args = [{ text: 'секретный аргумент', bytes: new Uint8Array([4, 5]) }];
  const fingerprint = ledger.fingerprint('createChat', args, undefined);
  const scope = [path.join(dataDir, 'project')];
  await ledger.writePending(requestId, { fingerprint, scope });
  assert.deepEqual(await ledger.read(requestId), { fingerprint, scope, state: 'pending' });

  const response: CoreResponse = {
    status: 200,
    reply: {
      ok: true,
      result: {
        value: undefined,
        bytes: new Uint8Array([0, 255, 7]),
        date: new Date('2026-01-02T03:04:05.000Z'),
      },
    },
  };
  await ledger.writeDone(requestId, { fingerprint, scope, ...response });

  const reopened = openCallLedger(dataDir);
  assert.deepEqual(await reopened.read(requestId), { fingerprint, scope, state: 'done', ...response });
  const stored = await reopened.read(requestId);
  assert.ok(stored);
  assert.equal(stored.state, 'done');
  if (stored.state === 'done') assert.deepEqual(stored.reply, response.reply);
});

test('журнал: отпечаток различает операцию, аргументы и версию ожидания между экземплярами', (t) => {
  const { dataDir, ledger } = fixture(t);
  const reopened = openCallLedger(dataDir);
  const args = [{ text: 'один' }];
  const fingerprint = ledger.fingerprint('sendChat', args, 'wait-1');
  assert.equal(reopened.fingerprint('sendChat', args, 'wait-1'), fingerprint);
  assert.notEqual(ledger.fingerprint('createChat', args, 'wait-1'), fingerprint);
  assert.notEqual(ledger.fingerprint('sendChat', [{ text: 'другой' }], 'wait-1'), fingerprint);
  assert.notEqual(ledger.fingerprint('sendChat', args, 'wait-2'), fingerprint);
  assert.notEqual(ledger.fingerprint('sendChat', args, undefined), fingerprint);
});

test('журнал: сбой pending и done не оставляет временный файл и не маскирует ошибку', async (t) => {
  const { dataDir, ledger } = fixture(t);
  const call = { fingerprint: ledger.fingerprint('createChat', [{}], undefined), scope: 'owner' as const };

  const pendingId = crypto.randomUUID();
  fs.mkdirSync(path.join(requestFile(dataDir, pendingId), 'occupied'), { recursive: true });
  await assert.rejects(ledger.writePending(pendingId, call));
  assert.equal(fs.readdirSync(path.dirname(requestFile(dataDir, pendingId))).filter((file) => file.includes('.tmp')).length, 0);

  const doneId = crypto.randomUUID();
  await ledger.writePending(doneId, call);
  fs.rmSync(requestFile(dataDir, doneId));
  fs.mkdirSync(path.join(requestFile(dataDir, doneId), 'occupied'), { recursive: true });
  await assert.rejects(ledger.writeDone(doneId, { ...call, status: 200, reply: { ok: true, result: undefined } }));
  assert.equal(fs.readdirSync(path.dirname(requestFile(dataDir, doneId))).filter((file) => file.includes('.tmp')).length, 0);
});

test('журнал: битый и нечитаемый файл отличаются от отсутствующего', async (t) => {
  const { dataDir, ledger } = fixture(t);
  assert.equal(await ledger.read(crypto.randomUUID()), undefined);

  for (const content of ['{', '"не запись"']) {
    const requestId = crypto.randomUUID();
    fs.writeFileSync(requestFile(dataDir, requestId), content);
    await assert.rejects(ledger.read(requestId), CallLedgerReadError);
  }

  const unreadableId = crypto.randomUUID();
  fs.mkdirSync(requestFile(dataDir, unreadableId));
  await assert.rejects(ledger.read(unreadableId), CallLedgerReadError);
});

test('журнал: HTTP-статус done конечный, целый и находится в диапазоне 100–599', async (t) => {
  const { ledger } = fixture(t);
  const call = { fingerprint: ledger.fingerprint('createChat', [{}], undefined), scope: 'owner' as const };

  for (const status of [NaN, Infinity, -Infinity, 200.5, 99, 600]) {
    const requestId = crypto.randomUUID();
    await ledger.writeDone(requestId, { ...call, status, reply: { ok: true, result: undefined } });
    await assert.rejects(ledger.read(requestId), CallLedgerReadError, `HTTP-статус ${status}`);
  }

  for (const status of [100, 599]) {
    const requestId = crypto.randomUUID();
    await ledger.writeDone(requestId, { ...call, status, reply: { ok: true, result: undefined } });
    const stored = await ledger.read(requestId);
    assert.equal(stored?.state, 'done');
    if (stored?.state === 'done') assert.equal(stored.status, status);
  }
});

test('журнал: потеря ключа восстановима только в действительно пустом журнале', async (t) => {
  const { dataDir, ledger } = fixture(t);
  const keyFile = path.join(dataDir, 'server', 'calls.key');
  const originalKey = fs.readFileSync(keyFile);

  fs.rmSync(keyFile);
  const recovered = openCallLedger(dataDir);
  const replacementKey = fs.readFileSync(keyFile);
  assert.equal(replacementKey.length, 32);
  assert.notDeepEqual(replacementKey, originalKey);
  if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);

  await recovered.writePending(crypto.randomUUID(), {
    fingerprint: ledger.fingerprint('createChat', [{}], undefined),
    scope: 'owner',
  });
  fs.rmSync(keyFile);
  assert.throws(() => openCallLedger(dataDir));
  assert.equal(fs.existsSync(keyFile), false);
});

test('журнал: существующий журнал без читаемого ключа не получает новый ключ', (t) => {
  const { dataDir } = fixture(t);
  const keyFile = path.join(dataDir, 'server', 'calls.key');
  fs.rmSync(keyFile);
  fs.mkdirSync(keyFile);

  assert.throws(() => openCallLedger(dataDir));
  assert.equal(fs.statSync(keyFile).isDirectory(), true);
});

test('журнал: каталог и файлы закрыты правами, аргументы и cookie не записываются', async (t) => {
  const { dataDir, ledger } = fixture(t);
  const requestId = crypto.randomUUID();
  const secret = 'значение-аргумента-и-cookie';
  const call = { fingerprint: ledger.fingerprint('sendChat', ['chat', secret], undefined), scope: 'owner' as const };
  await ledger.writePending(requestId, call);
  await ledger.writeDone(requestId, { ...call, status: 200, reply: { ok: true, result: undefined } });

  const callsDir = path.join(dataDir, 'server', 'calls');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(callsDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(dataDir, 'server', 'calls.key')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(requestFile(dataDir, requestId)).mode & 0o777, 0o600);
  }
  assert.equal(fs.readFileSync(requestFile(dataDir, requestId), 'utf8').includes(secret), false);
  assert.equal(fs.readFileSync(requestFile(dataDir, requestId), 'utf8').includes('pf_session'), false);
});
