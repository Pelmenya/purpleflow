// Вкладка «Приложение»: прозрачность окна, уведомления, обновления и место на диске.
import { useEffect, useState } from 'react';
import { Button } from '../../components/ui';
import { bridge } from '../../lib/api';
import { useStore } from '../../lib/store';
import { StoragePanel } from './StoragePanel';

export function AppTab() {
  const { state, saveSettings } = useStore();
  const s = state.settings!;
  const webAttention = bridge.webAttention;
  const [webState, setWebState] = useState(webAttention?.getState());
  const [testError, setTestError] = useState('');
  useEffect(() => webAttention?.onChange(setWebState), [webAttention]);
  const sound = webAttention ? (webState?.sound ?? false) : s.sound;
  const notify = webAttention ? (webState?.notify ?? false) : s.notify;
  const toggleValues = { sound, notify };

  async function test(): Promise<void> {
    setTestError('');
    try {
      await bridge.testNotification();
    } catch (error) {
      setTestError(error instanceof Error ? error.message : 'Недоступно в браузере');
    }
  }

  return (
    <>
      <section className="panel">
        <header className="panel-head">
          <div>
            <h2>Приложение</h2>
            <p>
              Прозрачный фон: сквозь окно размыто виден рабочий стол. Работает на macOS и Windows 11, на Windows 10 и Linux окно остаётся
              непрозрачным.
            </p>
          </div>
          <button
            role="switch"
            aria-checked={s.windowGlass}
            disabled={bridge.web === true}
            className={`switch ${s.windowGlass ? 'is-on' : ''}`}
            onClick={() => void saveSettings({ windowGlass: !s.windowGlass })}
          >
            <i />
            <span>{s.windowGlass ? 'Прозрачное' : 'Непрозрачное'}</span>
          </button>
        </header>
      </section>
      <section className="panel">
        <header className="panel-head">
          <div>
            <h2>Уведомления</h2>
            <p>
              Когда прогону нужно ваше решение (план, приёмка, исчерпанные попытки), он готов или остановился с ошибкой. Если окно в фокусе
              — только звук; если свёрнуто или в фоне — системное уведомление, клик по нему открывает прогон. Число прогонов, ждущих
              решения, — на значке в доке.
            </p>
          </div>
          <Button tone="quiet" onClick={() => void test()}>
            Проверить
          </Button>
        </header>
        <div className="notify-toggles">
          {(
            [
              { key: 'notify', label: 'Системные уведомления' },
              { key: 'sound', label: 'Звук' },
            ] as const
          ).map((t) => (
            <button
              key={t.key}
              role="switch"
              aria-checked={toggleValues[t.key]}
              className={`switch ${toggleValues[t.key] ? 'is-on' : ''}`}
              onClick={() => void saveSettings({ [t.key]: !toggleValues[t.key] })}
            >
              <i />
              <span>{t.label}</span>
            </button>
          ))}
        </div>
        {webState?.permission === 'denied' ? (
          <p role="status" className="muted">
            Браузер запретил уведомления. Разрешите их в настройках этого сайта и включите снова.
          </p>
        ) : null}
        {testError || webState?.permission === 'unavailable' ? (
          <p role="status" className="inline-error">
            {testError || 'Недоступно в браузере'}
          </p>
        ) : null}
      </section>
      <section className="panel">
        <header className="panel-head">
          <div>
            <h2>Обновления</h2>
            <p>Приложение само проверяет новые версии при запуске и раз в 6 часов. Скачивание и перезапуск — только по вашей кнопке.</p>
          </div>
          <Button tone="quiet" onClick={() => void bridge.update.check()}>
            Проверить обновления
          </Button>
        </header>
      </section>
      <section className="panel">
        <header className="panel-head">
          <div>
            <h2>Отчёты об ошибках и статистика</h2>
            <p>
              Когда приложение падает, разработчики получают тип ошибки, стек, версии приложения и системы. Вместе с этим — статистика
              шагов: как прошла настройка, какие стадии проходят задачи, какой агент и модель работали и чем закончились проверки, чтобы
              понять, где и как часто случаются ошибки. Код, задачи, пути и ключи не отправляются. Если вы вошли через PurpleSchool,
              статистика связана с вашим аккаунтом.
            </p>
          </div>
          <button
            role="switch"
            aria-checked={s.diagnostics}
            disabled={bridge.web === true}
            className={`switch ${s.diagnostics ? 'is-on' : ''}`}
            onClick={() => void saveSettings({ diagnostics: !s.diagnostics })}
          >
            <i />
            <span>{s.diagnostics ? 'Отправлять' : 'Не отправлять'}</span>
          </button>
        </header>
      </section>
      <StoragePanel />
    </>
  );
}
