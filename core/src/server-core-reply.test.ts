import assert from 'node:assert/strict';
import { test } from 'node:test';
import { coreError, coreSuccess, type CoreResponse } from './server/core-reply.js';

test('ответ ядра: успех содержит статус 200 и полный результат', () => {
  const result = { id: 'chat-1', values: [1, 'два'] };
  const expected: CoreResponse = { status: 200, reply: { ok: true, result } };

  assert.deepEqual(coreSuccess(result), expected);
});

test('ответ ядра: ошибка сохраняет точный статус, код и сообщение', () => {
  const expected: CoreResponse = {
    status: 409,
    reply: { ok: false, error: { code: 'outcome-unknown', message: 'Исход неизвестен' } },
  };

  assert.deepEqual(coreError(409, 'outcome-unknown', 'Исход неизвестен'), expected);
});
