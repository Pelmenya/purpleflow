import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Sidebar } from './components/Sidebar';
import { WhatsNewHost } from './components/WhatsNew';
import { useActions, useStore } from './lib/store';
import { NewTaskScreen } from './screens/NewTask';
import { ProjectScreen } from './screens/projects/ProjectScreen';
import { ProjectsScreen } from './screens/projects/ProjectsScreen';
import { RunScreen } from './screens/Run';
import { SettingsScreen } from './screens/settings/SettingsScreen';
import { WelcomeScreen } from './screens/Welcome';
import { ChatScreen } from './screens/Chat';
import { FirstProjectScreen } from './screens/FirstProject';
import { bridge } from './lib/api';
import { openWhatsNew, useWhatsNewOpen } from './lib/update';
import { FOCUSABLE, NARROW_WEB_QUERY, useNarrowWeb } from './lib/useNarrowWeb';

const SIDEBAR_KEY = 'purpleflow.sidebarCollapsed';

export function App() {
  const { state } = useStore();
  const v = state.view;
  const viewKey =
    v.name === 'chat'
      ? // Новый чат из разных проектов — разные экраны: иначе проект первого так и останется выбранным.
        `chat:${v.chatId ?? `new:${v.project ?? ''}`}`
      : v.name === 'run'
        ? `run:${v.runId}`
        : v.name === 'project'
          ? `project:${v.path}`
          : v.name === 'new'
            ? `new:${v.project ?? ''}`
            : v.name;
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_KEY) === '1';
    } catch {
      return false;
    }
  });
  const toggleWide = () =>
    setCollapsed((c) => {
      try {
        localStorage.setItem(SIDEBAR_KEY, c ? '0' : '1');
      } catch {
        /* без памяти о панели */
      }
      return !c;
    });

  // Телефон в браузере: панель — временное меню поверх экрана. Оно всегда начинается закрытым
  // и не трогает сохранённый выбор широкой панели.
  const narrow = useNarrowWeb();
  const [menuOpen, setMenuOpen] = useState(false);
  const mobileOpen = narrow && menuOpen;
  const mobileOpenRef = useRef(mobileOpen);
  mobileOpenRef.current = mobileOpen;
  // Кнопка панели: в свёрнутом виде — «показать», в открытом меню — «скрыть». На экране всегда одна из них.
  const toggleRef = useRef<HTMLButtonElement>(null);
  const onboardRef = useRef<HTMLDivElement>(null);
  // Фокус переводится только после действия человека: смена ширины его не трогает.
  const focusAfter = useRef<'toggle' | 'whatsnew' | null>(null);
  const whatsNewFromMenu = useRef(false);
  const setMenu = (open: boolean, then: 'toggle' | 'whatsnew' = 'toggle') => {
    if (open === mobileOpenRef.current) return;
    focusAfter.current = then;
    setMenuOpen(open);
  };
  const closeMenu = (then?: 'whatsnew') => setMenu(false, then);
  const toggleAction = useRef((narrowNow: boolean) => {
    if (narrowNow) setMenu(!mobileOpenRef.current);
    else toggleWide();
  });
  toggleAction.current = (narrowNow) => {
    if (narrowNow) setMenu(!mobileOpenRef.current);
    else toggleWide();
  };
  const toggle = () => toggleAction.current(narrow);

  // Вышли из узкого режима — меню закрыто; вернулись — оно снова начинается закрытым.
  useEffect(() => {
    if (!narrow) setMenuOpen(false);
  }, [narrow]);
  // Любой переход (пункт меню, тот же экран, Back и Forward) закрывает меню.
  useEffect(() => {
    if (mobileOpenRef.current) closeMenu();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [v]);
  useEffect(() => {
    const then = focusAfter.current;
    focusAfter.current = null;
    if (!then || !narrow) return;
    if (then === 'whatsnew' && !mobileOpen) {
      // Панель уже снята вместе с inert и ловушкой фокуса — теперь открываем диалог.
      whatsNewFromMenu.current = true;
      openWhatsNew();
      return;
    }
    if (toggleRef.current) toggleRef.current.focus();
    // Ушли на полнооконный онбординг: фокус получает новый экран.
    else onboardRef.current?.querySelector<HTMLElement>(FOCUSABLE)?.focus();
  }, [mobileOpen, narrow]);
  const whatsNewOpen = useWhatsNewOpen();
  useEffect(() => {
    if (!whatsNewFromMenu.current) return;
    if (whatsNewOpen) {
      const focusClose = () => {
        const close = document.querySelector<HTMLElement>('.wn .qs-close');
        close?.focus();
        return Boolean(close);
      };
      if (!focusClose()) requestAnimationFrame(focusClose);
      return;
    }
    whatsNewFromMenu.current = false;
    if (mobileOpenRef.current === false) toggleRef.current?.focus();
  }, [whatsNewOpen]);
  // Сочетания решений GateBar слушают window в capture-фазе, и inert фона их не отключает.
  // Этот обработчик регистрируется раньше (layout-эффект каркаса) и гасит их, пока меню открыто.
  useLayoutEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!mobileOpenRef.current || e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  const { go } = useActions();
  // Звук внимания (прогон ждёт решения, готов или упал) и переход к прогону по клику на уведомление.
  useEffect(() => {
    const offChime = bridge.onChime(chime);
    const offGo = bridge.onGo((runId) => go({ name: 'run', runId }));
    return () => {
      offChime();
      offGo();
    };
  }, [go]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        toggleAction.current(bridge.web === true && window.matchMedia(NARROW_WEB_QUERY).matches);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const shownCollapsed = narrow ? !mobileOpen : collapsed;

  // Экран входа при первом запуске — на всё окно, без боковой панели.
  // Онбординг первого проекта — так же на всё окно: при первом запуске это главный шаг.
  if (v.name === 'welcome' || v.name === 'start') {
    return (
      <div ref={onboardRef} className={`app app-onboard os-${bridge.platform}`}>
        {v.name === 'welcome' ? <WelcomeScreen /> : <FirstProjectScreen />}
      </div>
    );
  }

  return (
    <div className={`app os-${bridge.platform} ${shownCollapsed ? 'is-collapsed' : ''}`}>
      <Sidebar
        collapsed={shownCollapsed}
        onToggle={toggle}
        toggleRef={toggleRef}
        narrow={narrow ? { open: mobileOpen, onClose: closeMenu } : undefined}
      />
      {mobileOpen && <div className="pop-backdrop side-backdrop" aria-hidden onClick={() => closeMenu()} />}
      <main className="main" inert={mobileOpen}>
        {/* Полоса сверху вместо заголовка окна: за неё окно перетаскивается. */}
        <div className="main-drag drag" aria-hidden />
        <div className="screen-enter" key={viewKey}>
          {v.name === 'new' && (
            <NewTaskScreen
              key={v.draft ? `draft-${v.draft.task.length}` : v.review ? `review-${JSON.stringify(v.review)}` : 'new'}
              initialProject={v.project ?? v.draft?.projectPath}
              draft={v.draft}
              review={v.review}
            />
          )}
          {v.name === 'projects' && <ProjectsScreen />}
          {v.name === 'project' && <ProjectScreen path={v.path} initialTab={v.tab} />}
          {v.name === 'run' && <RunScreen runId={v.runId} tab={v.tab} />}
          {v.name === 'settings' && <SettingsScreen />}
          {v.name === 'chat' && <ChatScreen chatId={v.chatId} initialProject={v.project} initialText={v.text} />}
        </div>
      </main>
      <WhatsNewHost />
    </div>
  );
}

/** Короткий мягкий двухтоновый сигнал без звуковых файлов. */
function chime(context?: AudioContext) {
  const owned = !context;
  let ctx: AudioContext | undefined;
  try {
    ctx = context ?? new AudioContext();
    if (ctx.state === 'suspended') {
      if (owned) void ctx.close().catch(() => {});
      return;
    }
    const now = ctx.currentTime;
    for (const [i, f] of [880, 1318.5].entries()) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      const t = now + i * 0.14;
      g.gain.setValueAtTime(0, t);
      g.gain.linearRampToValueAtTime(0.18, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 0.5);
      o.connect(g).connect(ctx.destination);
      o.start(t);
      o.stop(t + 0.55);
    }
    if (owned) setTimeout(() => void ctx?.close(), 1200);
  } catch {
    if (owned) void ctx?.close().catch(() => {});
  }
}
