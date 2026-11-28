// Настройки: вкладки аккаунта, расхода, инструментов, моделей и приложения; черновик правок — в useSettingsDraft.
import { useEffect, useState } from 'react';
import { TriangleAlert } from 'lucide-react';
import { AccountStats } from '../../components/AccountStats';
import { PillTabs } from '../../components/PillTabs';
import { Mark } from '../../components/Sidebar';
import { Button, Topbar } from '../../components/ui';
import { bridge } from '../../lib/api';
import { setupStep } from '../../lib/setupUsage';
import { useStore, type SettingsTab } from '../../lib/store';
import { AccountTab } from './AccountTab';
import { AppTab } from './AppTab';
import { ModelsTab } from './ModelsTab';
import { SetupDialog } from './SetupDialog';
import { ToolsTab } from './ToolsTab';
import { useSettingsDraft } from './useSettingsDraft';
import { useToolSetup } from './useToolSetup';

export function SettingsScreen() {
  const { state, saveSettings, reloadSettings, go } = useStore();
  const s = state.settings;
  const draft = useSettingsDraft();
  const { saving, saved, error, save, allFound } = draft;
  const setup = useToolSetup(draft);
  const [setupClosed, setSetupClosed] = useState(false);
  // Первый запуск идёт после экрана входа — начинаем с инструментов; дальше первой открывается вкладка аккаунта.
  const view = state.view;
  const wanted = view.name === 'settings' ? view.tab : undefined;
  // Файл настроек не читается — onboarded в нём неизвестен: не принимаем это за первый запуск.
  const defaultTab: SettingsTab = s && ((!s.onboarded && !s.unreadable) || !s.accountEnabled) ? 'tools' : 'account';
  const [tab, setTab] = useState<SettingsTab>(() => wanted ?? defaultTab);
  // Переход с вкладкой, пока настройки уже открыты (например, из выбора модели на «Моделях» — во вход на «Аккаунт»).
  useEffect(() => {
    setTab(wanted ?? defaultTab);
  }, [view, wanted, defaultTab]);
  const selectTab = (next: SettingsTab) => {
    setTab(next);
    go({ name: 'settings', tab: next });
  };

  // Имя и аватар могли поменяться на сайте — обновляем при открытии вкладки аккаунта.
  const accountEmail = s?.account?.email;
  useEffect(() => {
    if (tab !== 'account' || !accountEmail) return;
    void bridge.account.profile().then((r) => {
      if (r.ok || r.code === 'unauthorized') void reloadSettings();
    });
  }, [tab, accountEmail, reloadSettings]);

  const firstRun = Boolean(s && !s.onboarded && !s.unreadable);
  const toolsKnown = Boolean(state.tools);
  // Первая настройка открыта; агенты не найдены — отдельным сбоем: на этом месте настройку и бросают.
  useEffect(() => {
    if (firstRun) setupStep('settings');
  }, [firstRun]);
  useEffect(() => {
    if (firstRun && toolsKnown && !allFound) setupStep('settings', 'tools');
  }, [firstRun, toolsKnown, allFound]);

  if (!s) return null;
  const first = firstRun;
  const tools = state.tools;

  const finish = async () => {
    await save();
    await saveSettings({ onboarded: true });
    // Проектов ещё нет — ведём к первому: выбор папки, сканирование, подключение.
    const projects = await bridge.core.listProjects().catch(() => null);
    go(projects && projects.length === 0 ? { name: 'start' } : { name: 'new' });
  };

  return (
    <div className="screen">
      {first ? (
        <div className="welcome drag">
          <Mark size={46} />
          <div>
            <h1>Настроим PurpleFlow</h1>
            <p>
              Задача пройдёт по стадиям: план, реализация, тесты, ревью другой моделью и ваша приёмка. Работают уже установленные агенты —
              claude, codex или opencode: проверим, что они найдены, и выберем модели.
            </p>
            <p>
              Мы получаем статистику шагов и отчёты об ошибках — без кода, задач и путей к проектам; при входе через PurpleSchool статистика
              связана с аккаунтом. Отключить можно на вкладке «Приложение».
            </p>
          </div>
        </div>
      ) : (
        <Topbar
          title="Настройки"
          sub={s.accountEnabled ? 'Аккаунт, статистика, инструменты, модели и вид приложения' : 'Инструменты, модели и вид приложения'}
        />
      )}

      {s.unreadable && (
        <div className="banner b-amber">
          <TriangleAlert size={18} />
          <div>
            <strong>Файл настроек не читается</strong>
            <p>
              Скорее всего, у приложения нет к нему доступа. Пока показаны значения по умолчанию, а сохранить изменения нельзя — сам файл не
              тронут. Как только доступ появится, настройки подхватятся сами.
            </p>
          </div>
        </div>
      )}

      <div className="settings-tabs">
        <PillTabs<SettingsTab>
          className="tabs"
          value={tab}
          onChange={selectTab}
          items={[
            ...(s.accountEnabled
              ? [
                  { id: 'account' as const, label: 'Аккаунт' },
                  { id: 'stats' as const, label: 'Статистика' },
                ]
              : []),
            { id: 'tools', label: 'Инструменты', extra: tools && !allFound ? <span className="tab-badge b-coral">!</span> : undefined },
            { id: 'models', label: 'Модели' },
            { id: 'window', label: 'Приложение' },
          ]}
        />
      </div>

      <div className="scroll">
        <div className="settings tab-enter" key={tab}>
          {tab === 'account' && <AccountTab draft={draft} />}
          {tab === 'stats' && <AccountStats onSignIn={() => selectTab('account')} />}
          {tab === 'tools' && <ToolsTab draft={draft} setup={setup} />}
          {tab === 'models' && <ModelsTab draft={draft} />}
          {tab === 'window' && <AppTab />}
        </div>
      </div>

      {/* На «Аккаунте» и «Статистике» всё применяется сразу — сохранять нечего. */}
      {(first || (tab !== 'account' && tab !== 'stats')) && (
        <footer className="actionbar">
          {error && <span className="actionbar-error">{error}</span>}
          {saved && <span className="actionbar-ok">Сохранено</span>}
          <span className="grow" />
          {first ? (
            <Button tone="primary" busy={saving} onClick={() => void finish()}>
              {allFound ? 'Готово, к задаче' : 'Сохранить и продолжить'}
            </Button>
          ) : (
            <Button tone="primary" busy={saving} onClick={() => void save()}>
              Сохранить
            </Button>
          )}
        </footer>
      )}

      {first && !setupClosed && (
        <SetupDialog draft={draft} setup={setup} onClose={() => setSetupClosed(true)} onFinish={() => void finish()} />
      )}
    </div>
  );
}
