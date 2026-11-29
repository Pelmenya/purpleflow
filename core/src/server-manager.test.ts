import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  Browser,
  configFor,
  listen,
  makeRepo,
  postCoreRaw,
  readCore,
  serverTestsSkip,
  startTestHost,
  waitingRunFixture,
} from './server-testkit.test.js';
import { createServerApp } from './server/main.js';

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
