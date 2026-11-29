import fs from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const BUSY = new Set(['ENOTEMPTY', 'EBUSY', 'EPERM', 'EMFILE', 'ENFILE']);

/**
 * Удаляет временный каталог теста. Фоновый git ещё может дописывать в .git, а `maxRetries` в Node 22
 * повторяет только rmdir и новых файлов не видит. Поэтому каждая попытка удаляет дерево заново.
 * Если запись так и не закончилась, после срока ошибка остаётся видна.
 */
export async function removeTree(
  dir: string,
  { timeoutMs = 5_000, delayMs = 100, rm = (path: string) => fs.rmSync(path, { recursive: true, force: true }) } = {},
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      rm(dir);
      return;
    } catch (error) {
      if (!BUSY.has((error as NodeJS.ErrnoException).code ?? '') || Date.now() >= deadline) throw error;
    }
    await wait(delayMs);
  }
}
