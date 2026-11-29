import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { removeTree } from './cleanup-testkit.test.js';

const failure = (code: string) => Object.assign(new Error(code), { code });

test('очистка: каждая попытка удаляет дерево заново, включая появившиеся файлы', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-cleanup-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  await removeTree(root, {
    delayMs: 1,
    rm: (dir) => {
      calls++;
      if (calls < 3) {
        fs.writeFileSync(path.join(dir, `новый-${calls}`), '');
        throw failure('ENOTEMPTY');
      }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  });
  assert.equal(calls, 3);
  assert.equal(fs.existsSync(root), false);
});

test('очистка: каталог занят дольше срока — ошибка не скрывается', async () => {
  let calls = 0;
  const rm = () => {
    calls++;
    throw failure('ENOTEMPTY');
  };
  await assert.rejects(removeTree('занятый-каталог', { timeoutMs: 20, delayMs: 5, rm }), { code: 'ENOTEMPTY' });
  assert.ok(calls > 1);
});

test('очистка: другая ошибка — отказ без повтора', async () => {
  let calls = 0;
  const rm = () => {
    calls++;
    throw failure('EACCES');
  };
  await assert.rejects(removeTree('закрытый-каталог', { rm }), { code: 'EACCES' });
  assert.equal(calls, 1);
});
