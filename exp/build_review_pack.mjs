// 生成人工核查包：全书剧本合订本、声线确认表、场次索引、核查清单。
// 用法：node exp/build_review_pack.mjs <作品目录> [--title 剧名] [--project 制作项目目录]
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const positional = args.filter((value) => !value.startsWith('--'));
const flag = (name, fallback = null) => {
  const at = args.indexOf('--' + name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
if (!positional.length) {
  console.error('用法：node exp/build_review_pack.mjs <作品目录> [--title 剧名] [--project 制作项目目录]');
  process.exit(1);
}
const BASE = resolve(positional[0]);
const TITLE = flag('title', '广播剧');
const PROJECT = resolve(flag('project', join(BASE, '制作项目')));
const readJson = (path, fallback) => {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
};

// ---------- 集序：支持「第三集」「第3集」「003」三种写法 ----------
const DIGITS = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnNumber(text) {
  if (!text) return null;
  if (/^\d+$/.test(text)) return Number(text);
  if (text.includes('十')) {
    const [head, tail] = text.split('十');
    const high = head ? DIGITS[head] : 1;
    const low = tail ? DIGITS[tail] : 0;
    return high === undefined || low === undefined ? null : high * 10 + low;
  }
  let value = 0;
  for (const ch of text) {
    if (DIGITS[ch] === undefined) return null;
    value = value * 10 + DIGITS[ch];
  }
  return value;
}
function episodeIndex(name) {
  const matched = name.match(/第\s*([0-9零〇一二两三四五六七八九十]+)\s*集/) ?? name.match(/^(\d+)/);
  return matched ? cnNumber(matched[1]) : null;
}

const dirs = readdirSync(BASE, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(BASE, entry.name, 'episode.json')))
  .map((entry) => entry.name)
  .sort((a, b) => (episodeIndex(a) ?? 9999) - (episodeIndex(b) ?? 9999));
if (!dirs.length) {
  console.error('没有找到任何含 episode.json 的集目录。');
  process.exit(1);
}

const cast = readJson(join(PROJECT, 'cast.json'), {});
const approvals = readJson(join(PROJECT, 'voice-approvals.json'), {}).roles ?? {};
const suggestion = readJson(join(BASE, 'cast-建议.json'), readJson(join(PROJECT, 'cast-建议.json'), {}));
const directions = readJson(join(PROJECT, 'voice-directions.json'), {});
const catalog = readJson(join(import.meta.dirname, '..', 'voices_raw.json'), {}).system_voice ?? [];

const roleStat = new Map();
const episodes = [];
for (const dir of dirs) {
  const episode = readJson(join(BASE, dir, 'episode.json'), null);
  if (!episode) { console.error('读取失败：' + dir); process.exit(1); }
  const roles = new Map();
  let lines = 0; let chars = 0; let events = 0; let calm = 0; let narrator = 0;
  const scenes = episode.scenes.map((scene) => {
    let sceneLines = 0; let sceneChars = 0;
    const speakers = new Set();
    for (const event of scene.events ?? []) {
      events += 1;
      if (event.type !== 'line') continue;
      lines += 1;
      sceneLines += 1;
      const text = event.text ?? '';
      sceneChars += text.length;
      chars += text.length;
      speakers.add(event.speaker);
      const stat = roleStat.get(event.speaker) ?? { lines: 0, chars: 0, first: dir, episodes: new Set() };
      stat.lines += 1; stat.chars += text.length;
      stat.episodes.add(dir);
      roleStat.set(event.speaker, stat);
      const local = roles.get(event.speaker) ?? { lines: 0, chars: 0 };
      local.lines += 1; local.chars += text.length;
      roles.set(event.speaker, local);
      if (event.speaker === 'narrator') { narrator += 1; if ((event.emotion ?? 'auto') === 'calm') calm += 1; }
    }
    return { title: scene.title, continuity: scene.continuity ?? '', lines: sceneLines, chars: sceneChars, speakers: [...speakers] };
  });
  const scriptMd = existsSync(join(BASE, dir, 'script.md')) ? readFileSync(join(BASE, dir, 'script.md'), 'utf8').trim() : '';
  episodes.push({
    dir, title: episode.title, scenes, sceneCount: scenes.length, lines, chars, events,
    roles, scriptMd,
    pending: [...roles.keys()].filter((role) => !approvals[role]),
    opening: scenes[0]?.title ?? '', closing: scenes.at(-1)?.title ?? '',
  });
}

const total = episodes.reduce((acc, item) => ({
  scenes: acc.scenes + item.sceneCount, lines: acc.lines + item.lines,
  chars: acc.chars + item.chars, events: acc.events + item.events,
}), { scenes: 0, lines: 0, chars: 0, events: 0 });

const row = (cells) => '| ' + cells.join(' | ') + ' |';
const table = (head, rows) => [row(head), row(head.map(() => '---')), ...rows].join('\n');
const link = (target) => target.replace(/[() ]/g, (ch) => (ch === '(' ? '%28' : ch === ')' ? '%29' : '%20'));

// ---------- 一、全书剧本合订本 ----------
const toc = episodes.map((item, index) => `${index + 1}. [${item.dir}](#${link(item.dir)})`).join('\n');
const book = [
  `# 《${TITLE}》· 广播剧全书剧本（普通话改编）`, '',
  `本册由 ${episodes.length} 集剧本合并而成，每场含台词、音效提示与角色名。`, '', '## 目录', '', toc,
];
for (const item of episodes) {
  book.push('', '---', '', `<a id="${item.dir}"></a>`, '', item.scriptMd);
}
writeFileSync(join(BASE, '全书剧本.md'), book.join('\n') + '\n');

// ---------- 二、声线确认表 ----------
const speaking = [...roleStat.entries()].sort((a, b) => b[1].lines - a[1].lines);
const activeRows = speaking.map(([role, stat]) => {
  const voice = approvals[role];
  const candidates = (suggestion[role]?.voice_candidates ?? []).filter((id) => id !== voice?.voice_id);
  const direction = directions[role] ?? suggestion[role]?.voice_direction ?? '';
  return row([
    cast[role]?.name ?? role, '`' + role + '`', String(stat.lines), String(stat.chars),
    stat.first, stat.episodes.size + ' 集',
    voice ? '`' + voice.voice_id + '`' : '**待定**',
    voice ? `${voice.speed} / ${voice.pitch} / ${voice.delivery ?? '—'}` : '—',
    candidates.length ? candidates.map((id) => '`' + id + '`').join(' ') : '—',
    direction || '—',
    ' ',
  ]);
});
const silent = Object.keys(cast).filter((role) => !roleStat.has(role));
const silentRows = silent.map((role) => row([
  cast[role]?.name ?? role, '`' + role + '`', '0', '0', '—',
  cast[role]?.voice_id ? '`' + cast[role].voice_id + '`（角色表预留）' : '—',
  '不出场，不绑定音色、不计费',
]));
const groups = [
  ['中文（普通话）', catalog.filter((voice) => voice.voice_id.startsWith('Chinese (Mandarin)'))],
  ['中文（女声）', catalog.filter((voice) => /^female-/.test(voice.voice_id))],
  ['中文（男声）', catalog.filter((voice) => /^male-/.test(voice.voice_id))],
  ['其它语种', catalog.filter((voice) => !voice.voice_id.startsWith('Chinese (Mandarin)') && !/^(female|male)-/.test(voice.voice_id))],
];
const catalogLines = groups.map(([name, list]) => {
  if (!list.length) return null;
  return `### ${name}（${list.length}）\n` + list.map((voice) => `- \`${voice.voice_id}\`　${voice.voice_name ?? ''}`).join('\n');
}).filter(Boolean);

const voiceDoc = [
  `# 《${TITLE}》广播剧 · 声线确认表`, '',
  '> 用途：逐个角色核对音色是否顺耳。要改就直接在「你的改动」列写一行，或在对话里说角色名 + 期望感觉。',
  '> 改动只改音色 ID / 语速 / 音高 / 演绎，不改剧本。核查通过前不渲染，不产生付费调用。',
  '',
  `## 一、已出场角色（${speaking.length} 个 · 当前声线）`, '',
  table(['角色', 'ID', '台词句数', '台词字数', '首次出场', '出场集数', '当前音色', '语速/音高/演绎', '备选音色', '声线方向', '你的改动'], activeRows),
  '',
  `## 二、未出场角色（${silent.length} 个 · 不绑定音色）`, '',
  silentRows.length ? table(['角色', 'ID', '台词句数', '角色表预留音色', '状态'], silentRows) : '（无）',
  '',
  '## 三、可用系统音色一览', '',
  catalogLines.length ? catalogLines.join('\n') : '（未找到 voices_raw.json，跳过音色清单）',
  '',
  '## 四、怎么写你的改动', '',
  '```text',
  '角色名 → 换成 male-qn-qingse，速度 1.0，演绎平淡',
  '角色名 → 语速太慢，改 1.08；想要更尖一点的',
  '旁白 → 保留',
  '```',
  '',
].join('\n');
writeFileSync(join(BASE, '声线确认表.md'), voiceDoc);

// ---------- 三、场次索引 ----------
const indexLines = ['# 《' + TITLE + '》广播剧 · 场次索引', ''];
for (const item of episodes) {
  indexLines.push(`## ${item.dir} · ${item.title}`, '');
  indexLines.push(`场次 ${item.sceneCount} · 台词 ${item.lines} 句 · ${item.chars} 字 · 角色 ${item.roles.size} 个`, '');
  indexLines.push('| # | 场次标题 | 台词 | 字数 | 出场角色 |', '| ---: | --- | ---: | ---: | --- |');
  item.scenes.forEach((scene, position) => {
    indexLines.push(row([String(position + 1), scene.title || '（无标题）', String(scene.lines), String(scene.chars),
      scene.speakers.map((role) => cast[role]?.name ?? role).join('、') || '—']));
  });
  indexLines.push('');
}
writeFileSync(join(BASE, '场次索引.md'), indexLines.join('\n'));

// ---------- 四、核查清单 ----------
const pendingTotal = episodes.reduce((sum, item) => sum + item.pending.length, 0);
const reviewRows = episodes.map((item, index) => {
  const previous = index > 0 ? episodes[index - 1] : null;
  return row([
    item.dir, String(item.sceneCount), String(item.lines), String(item.chars),
    String(item.roles.size), item.pending.length ? '**' + item.pending.length + '**' : '0',
    previous ? previous.closing + ' → ' + item.opening : '（全书开场）',
  ]);
});
const reviewDoc = [
  `# 《${TITLE}》广播剧 · 人工核查清单`, '',
  `全书共 ${episodes.length} 集 / ${total.scenes} 场 / ${total.lines} 句台词 / ${total.chars} 字台词正文 / ${roleStat.size} 个出场角色。`,
  `待确认声线 ${pendingTotal} 项。`, '',
  '## 一、各集速览', '',
  table(['集', '场次', '台词句数', '台词字数', '出场角色', '待确认声线', '与上一集的接缝'], reviewRows),
  '',
  '## 二、逐集读法', '',
  ...episodes.flatMap((item) => [
    `- **${item.dir}**：[script.md](${link(item.dir)}/script.md) · [voice-review.md](${link(item.dir)}/voice-review.md)`,
  ]),
  '',
  '## 三、请重点核对', '',
  '1. **人物**：名字、身份、称谓是否与原文一致；新增角色是否合理（见「人物表.md」）。',
  '2. **接缝**：每集第一场是否接得住上一集最后一场；接不上的地方指明「第几集第几场」即可。',
  '3. **声线**：在「声线确认表.md」的「你的改动」列填写，或直接告诉我角色名 + 期望感觉。',
  '4. **删改**：要改台词就直接说「第几集第几场，改成什么」，不必重跑全书。',
  '',
  '## 四、确认之后的动作', '',
  '```bash',
  '# 逐集渲染（付费，需你授权后才跑）',
  'node drama.mjs render "作品目录/第一集/episode.json" --out "作品目录/第一集" --confirm-charge',
  '```',
  '',
  '渲染完成后每集产出 `episode.mp3`、`episode.srt`、`timeline.json`。',
  '',
].join('\n');
writeFileSync(join(BASE, '核查清单.md'), reviewDoc);

console.log('核查包已生成：' + BASE);
console.log('集数', episodes.length, '| 场', total.scenes, '| 句', total.lines, '| 字', total.chars,
  '| 出场角色', roleStat.size, '| 未出场角色', silent.length, '| 待确认声线', pendingTotal);
console.log('文件：全书剧本.md、声线确认表.md、场次索引.md、核查清单.md');
