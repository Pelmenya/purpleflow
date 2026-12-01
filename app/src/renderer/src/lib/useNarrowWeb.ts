import { useSyncExternalStore } from 'react';
import { bridge } from './api';

/** Порог телефона в браузере: тот же, что у правил `@media (max-width: 600px)` для `.os-web`. */
export const NARROW_WEB_QUERY = '(max-width: 600px)';

/** Элементы, которые принимают фокус с клавиатуры: ловушка фокуса меню и первый элемент нового экрана. */
export const FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

const isWeb = () => bridge.web === true;

function subscribe(onChange: () => void) {
  if (!isWeb()) return () => {};
  const query = window.matchMedia(NARROW_WEB_QUERY);
  query.addEventListener('change', onChange);
  return () => query.removeEventListener('change', onChange);
}

const snapshot = () => isWeb() && window.matchMedia(NARROW_WEB_QUERY).matches;

/**
 * Узкий браузер (до 600 CSS px включительно). В приложении всегда false.
 * Следит за шириной без перезагрузки: поворот телефона и смена размера окна меняют ответ сразу.
 */
export function useNarrowWeb(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
