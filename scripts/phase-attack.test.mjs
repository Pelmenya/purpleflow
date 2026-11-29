import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test(
  'боевой старт отклоняет пропущенную атаку и изменённую карточку; закрытие проверенной карточки допускается',
  { skip: process.platform === 'win32' },
  (t) => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'phase-attack-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const put = (name, text) => writeFileSync(path.join(dir, name), text);
    const folder = '.claude/local/attacks/f1';
    for (const d of ['scripts', '.claude/ralph', folder]) mkdirSync(path.join(dir, d), { recursive: true });
    cpSync(new URL('./phase-attack.mjs', import.meta.url), path.join(dir, 'scripts/phase-attack.mjs'));
    cpSync(new URL('../ralph', import.meta.url), path.join(dir, 'ralph'));
    const title = 'Ralph · Ф1: Обзор';
    const skills = '## Первый шаг сессии — скиллы\n`git-commit`';
    const body = `Результат\n\n${skills}\n\n## Мокапы\nНе нужны: интерфейс не меняется\n\n## Предпосылки\nНет`;
    const issue = { number: 2, state: 'open', milestone: { title }, body };
    const cfg = { defaultProfile: 'empty', common: { phases: [] }, profiles: { chosen: { phases: [{ milestone: title }] }, empty: {} } };
    put('.claude/ralph/ralph.config.json', JSON.stringify(cfg));
    put('issues.json', JSON.stringify([[issue]]));
    put('gh', `#!/bin/sh\ncase "$*" in *milestones/1) echo '${JSON.stringify([{ title }])}' ;; *) cat issues.json ;; esac\n`);
    chmodSync(path.join(dir, 'gh'), 0o755);
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', 'commit', '--allow-empty', '-qm', 'base'], { cwd: dir });
    execFileSync('git', ['update-ref', 'refs/remotes/origin/main', 'HEAD'], { cwd: dir });
    const execute = (command, args) =>
      spawnSync(command, args, { cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: dir + ':' + process.env.PATH } });
    const check = () => execute(process.execPath, ['scripts/phase-attack.mjs', 'check', '--profile=chosen']);
    const start = execute('sh', ['ralph', 'start', '--profile=chosen']);
    assert.equal(start.status, 1);
    assert.match(start.stderr, /stamp.json/);
    put(folder + '/card-2.md', body);
    put(folder + '/triage.md', '#2 рассмотрена');
    put(folder + '/attack-2.txt', 'Разбор попытки');
    const stamp = () => execute(process.execPath, ['scripts/phase-attack.mjs', 'stamp', '1']);
    assert.notEqual(stamp().status, 0);
    put(folder + '/attack-comp.txt', 'Разбор стыков');
    assert.equal(stamp().status, 0);
    assert.equal(check().status, 0);
    issue.state = 'closed';
    put('issues.json', JSON.stringify([[issue]]));
    assert.equal(check().status, 0);
    issue.body += ' Изменение';
    put('issues.json', JSON.stringify([[issue]]));
    assert.notEqual(check().status, 0);
    assert.ok(readFileSync(path.join(dir, folder, 'stamp.json'), 'utf8').includes(title));
  },
);

test('печать требует мокапы и скиллы в каждой карточке', { skip: process.platform === 'win32' }, (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'phase-mockups-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const put = (name, text) => writeFileSync(path.join(dir, name), text);
  const folder = '.claude/local/attacks/f1';
  const mockup = 'docs/roadmap/mockups/projects.dc.html';
  for (const d of ['scripts', 'docs/roadmap/mockups', folder]) mkdirSync(path.join(dir, d), { recursive: true });
  cpSync(new URL('./phase-attack.mjs', import.meta.url), path.join(dir, 'scripts/phase-attack.mjs'));
  const title = 'Ralph · Ф1: Экраны';
  put('gh', `#!/bin/sh\ncase "$*" in *milestones/1) echo '${JSON.stringify([{ title }])}' ;; *) cat issues.json ;; esac\n`);
  chmodSync(path.join(dir, 'gh'), 0o755);
  put(mockup, '<!doctype html>');
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=t@example.com', ...args], { cwd: dir });
  git('init', '-q');
  git('add', mockup);
  git('commit', '-qm', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  put('docs/roadmap/mockups/draft.dc.html', 'не в main');
  put(folder + '/triage.md', '#2 рассмотрена');
  put(folder + '/attack-2.txt', 'Разбор');
  put(folder + '/attack-comp.txt', 'Стыки');

  const ui = 'Первым: `.claude/rules/mockups.md`, `ui-ux-pro-max`, `vercel-react-best-practices`; перед сдачей `web-design-guidelines`.';
  const card = ({
    skills = ui,
    mockups = `- \`${mockup}\` → шапка`,
    scope = '`app/src/renderer/src/App.tsx`',
    accept = '1:1 по мокапу',
  } = {}) =>
    [
      'Результат',
      skills === null ? '' : `## Первый шаг сессии — скиллы\n${skills}`,
      mockups === null ? '' : `## Мокапы\n${mockups}`,
      `## Границы\n${scope}`,
      `## Приёмка\n${accept}`,
      '## Предпосылки\nНет',
    ].join('\n\n');
  const stamp = (body) => {
    put('issues.json', JSON.stringify([[{ number: 2, state: 'open', milestone: { title }, body }]]));
    put(folder + '/card-2.md', body);
    rmSync(path.join(dir, folder, 'stamp.json'), { force: true });
    return spawnSync(process.execPath, ['scripts/phase-attack.mjs', 'stamp', '1'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, PATH: dir + ':' + process.env.PATH },
    });
  };
  const accepted = (body) => {
    const result = stamp(body);
    assert.equal(result.status, 0, result.stderr);
  };
  const rejected = (body, message) => {
    const result = stamp(body);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
  };

  accepted(card());
  accepted(card({ skills: '`git-commit`', mockups: 'Не нужны: меняется только сервер', scope: '`core/src/server/host.ts`' }));
  accepted(card({ skills: ui, mockups: 'Не нужны: меняется обработчик, вид прежний', accept: 'Сценарий проходит' }));

  rejected(card({ skills: null }), /Первый шаг сессии/);
  rejected(card({ mockups: null }), /раздел «Мокапы»/);
  rejected(card({ mockups: 'Не нужны' }), /причин/);
  rejected(card({ mockups: 'Как в приложении' }), /файл мокапа/);
  rejected(card({ mockups: 'Не нужны: маленькая правка', scope: '`app/src/renderer/src/styles/run.css`' }), /стил/);
  rejected(card({ mockups: 'Не нужны: маленькая правка', scope: '`app/src/web/login.html`' }), /стил/);
  rejected(card({ mockups: `- \`${mockup}\`` }), /блок/);
  rejected(card({ mockups: '- `docs/roadmap/mockups/draft.dc.html` → шапка' }), /нет в origin\/main/);
  rejected(card({ mockups: `- \`${mockup}\` → шапка\n- \`docs/roadmap/mockups/draft.dc.html\` → меню` }), /нет в origin\/main/);
  rejected(card({ skills: '`ui-ux-pro-max`, `web-design-guidelines`' }), /rules\/mockups\.md/);
  rejected(card({ skills: '`.claude/rules/mockups.md`, `ui-ux-pro-max`' }), /web-design-guidelines/);
  rejected(card({ skills: ui.replace('`vercel-react-best-practices`', '') }), /vercel-react-best-practices/);
  rejected(card({ skills: '`git-commit`', mockups: 'Не нужны: меняется обработчик, вид прежний' }), /rules\/mockups\.md/);
  rejected(card({ accept: 'Экран работает' }), /1:1/);
});
