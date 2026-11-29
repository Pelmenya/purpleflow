// Свидетельства одной вехи: card-N.md (проверенное тело), attack-N.txt,
// attack-comp.txt и triage.md с разбором каждой #N. N — реальный номер issue.
// Перед печатью каждая карточка обязана нести разделы «Первый шаг сессии — скиллы» и «Мокапы»
// (.claude/rules/mockups.md): хук скиллов петли не действует на Kimi, а печать — на любого исполнителя.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const repo = 'Pelmenya/purpleflow';
const read = (name) => readFileSync(name, 'utf8').replace(/\r\n/g, '\n').trimEnd();
const hash = (value) => createHash('sha256').update(value).digest('hex');
function api(endpoint) {
  const output = execFileSync('gh', ['api', '--paginate', '--slurp', `repos/${repo}/${endpoint}`], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(output).flat();
}
function requireValue(value, message) {
  if (!value) throw new Error(message);
}
function phaseDir(title) {
  const match = /^Ralph · Ф(\d+[a-z0-9]*): /.exec(title);
  requireValue(match, `Неверное название вехи: ${title}`);
  return path.join(root, '.claude/local/attacks', 'f' + match[1]);
}
function evidence(dir, number, title, known = []) {
  const issues = api(`issues?state=all&milestone=${number}&per_page=100`).filter(
    (issue) => !issue.pull_request && (issue.state === 'open' || known.includes(issue.number)),
  );
  requireValue(issues.length && issues.every((issue) => issue.milestone?.title === title), 'Веха пуста или переименована');
  const triage = read(path.join(dir, 'triage.md'));
  const composition = read(path.join(dir, 'attack-comp.txt'));
  requireValue(composition.trim(), 'Пустая атака композиции');
  const cards = issues
    .sort((a, b) => a.number - b.number)
    .map((issue) => {
      const id = issue.number;
      const body = read(path.join(dir, `card-${id}.md`));
      const report = read(path.join(dir, `attack-${id}.txt`));
      requireValue(
        body && report.trim() && body === (issue.body ?? '').replace(/\r\n/g, '\n').trimEnd(),
        `#${id}: проверь финальное тело и атаку`,
      );
      requireValue(new RegExp(`#${id}\\b`).test(triage), `#${id}: нет разбора в triage.md`);
      return { id, body: hash(body), attack: hash(report) };
    });
  return { number, title, cards, composition: hash(composition), triage: hash(triage) };
}
function sectionOf(body, name) {
  return body.split(`\n## ${name}\n`)[1]?.split(/^## /m)[0].trim();
}
function requireMockups(id, body) {
  const skills = sectionOf(body, 'Первый шаг сессии — скиллы');
  requireValue(skills, `#${id}: нет раздела «Первый шаг сессии — скиллы»`);
  const mockups = sectionOf(body, 'Мокапы');
  requireValue(mockups, `#${id}: нужен раздел «Мокапы» — файлы и блоки или «Не нужны: причина»`);
  const scope = sectionOf(body, 'Границы') ?? '';
  const ui = [...scope.matchAll(/app\/src\/(?:renderer|web)\/[\w./-]+\.(tsx|css|html)\b/g)].map((match) => match[1]);
  const declined = /^Не нужны/.test(mockups);
  if (declined) {
    requireValue(/^Не нужны: \S.{9,}/.test(mockups), `#${id}: «Не нужны» без причины`);
    requireValue(!ui.includes('css') && !ui.includes('html'), `#${id}: правка стилей или разметки (css, html) без мокапа`);
  } else {
    const lines = mockups.split('\n').filter((line) => line.includes('.dc.html'));
    requireValue(lines.length, `#${id}: укажи файл мокапа docs/roadmap/mockups/*.dc.html`);
    for (const line of lines) {
      const [, file, block] = /`(docs\/roadmap\/mockups\/[\w.-]+\.dc\.html)`(?:\s*→\s*(\S.*))?/.exec(line) ?? [];
      requireValue(file, `#${id}: укажи файл мокапа docs/roadmap/mockups/*.dc.html в строке «${line.trim()}»`);
      requireValue(block, `#${id}: у ${file} не назван блок («файл → блок»)`);
      // Мокап попадает в main только после утверждения владельцем.
      const found = spawnSync('git', ['cat-file', '-e', `origin/main:${file}`], { cwd: root });
      requireValue(found.status === 0, `#${id}: мокапа ${file} нет в origin/main`);
    }
    requireValue(sectionOf(body, 'Приёмка')?.includes('1:1'), `#${id}: в «Приёмке» нет «1:1» по мокапу`);
  }
  if (declined && !ui.length) return;
  const required = ['.claude/rules/mockups.md', 'ui-ux-pro-max', 'web-design-guidelines'];
  if (ui.includes('tsx')) required.push('vercel-react-best-practices');
  for (const name of required) requireValue(skills.includes(name), `#${id}: в разделе скиллов нет ${name}`);
}
function stamp(number) {
  requireValue(/^\d+$/.test(number), 'Укажи номер вехи GitHub');
  const [{ title }] = api(`milestones/${number}`);
  const dir = phaseDir(title);
  const result = evidence(dir, Number(number), title);
  // Предыдущая фаза должна быть в базе, прежде чем её зависимость попадает в очередь.
  // Полные сообщения: при слиянии merge-коммитом название PR фазы стоит в теле, а не в заголовке.
  const subjects = execFileSync('git', ['log', 'origin/main', '--format=%B'], { cwd: root, encoding: 'utf8' });
  for (const { id } of result.cards) {
    const body = read(path.join(dir, `card-${id}.md`));
    requireMockups(id, body);
    const section = body.split(/^## Предпосылки\s*$/m)[1]?.split(/^## /m)[0];
    requireValue(section?.trim(), `#${id}: пропущены предпосылки`);
    for (const [, phase] of section.matchAll(/Ф(\d+[a-z]*)/g))
      requireValue(new RegExp(`^(?:feat: )?Ralph · Ф${phase}: `, 'm').test(subjects), `#${id}: нужна Ф${phase} в origin/main`);
  }
  const target = path.join(dir, 'stamp.json');
  const tmp = target + '.' + process.pid;
  writeFileSync(tmp, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  renameSync(tmp, target);
  console.log(`Подтверждено: ${title} (${result.cards.length})`);
}
function check(args) {
  const raw = JSON.parse(read(path.join(root, '.claude/ralph/ralph.config.json')));
  const i = args.indexOf('--profile');
  const inline = args.find((arg) => arg.startsWith('--profile='));
  const profile = i < 0 ? (inline?.slice('--profile='.length) ?? raw.defaultProfile) : args[i + 1];
  const cfg = { ...raw.common, ...raw.profiles?.[profile] };
  for (const { milestone } of cfg.phases ?? []) {
    const dir = phaseDir(milestone);
    const previous = JSON.parse(read(path.join(dir, 'stamp.json')));
    requireValue(Number.isSafeInteger(previous.number) && previous.number > 0 && previous.title === milestone, 'Штамп от другой вехи');
    const next = evidence(
      dir,
      previous.number,
      milestone,
      previous.cards.map((card) => card.id),
    );
    requireValue(JSON.stringify(previous) === JSON.stringify(next), `Изменились карточки или свидетельства: ${milestone}`);
  }
}
try {
  const [action, ...args] = process.argv.slice(2);
  if (action === 'stamp') stamp(args[0]);
  else if (action === 'check') check(args);
  else throw new Error('Ожидается stamp <номер вехи> или check [--profile имя]');
} catch (error) {
  console.error(`Проверка атаки фазы: ${error.message}`);
  process.exitCode = 1;
}
