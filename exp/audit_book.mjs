// 全书自动质检：交付前跑一遍，输出核查报告。
// 用法：node exp/audit_book.mjs <作品目录> [--project 制作项目目录] [--source 原文分集目录]
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const args = process.argv.slice(2);
const positional = args.filter((value) => !value.startsWith('--'));
const flag = (name, fallback = null) => {
  const at = args.indexOf('--' + name);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
if (!positional.length) {
  console.error('用法：node exp/audit_book.mjs <作品目录> [--project 制作项目目录] [--source 原文分集目录]');
  process.exit(1);
}
const BASE = resolve(positional[0]);
const PROJECT = resolve(flag('project', join(BASE, '制作项目')));
const SOURCE = flag('source') ? resolve(flag('source')) : null;
const readJson = (path, fallback) => {
  if (!existsSync(path)) return fallback;
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return fallback; }
};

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

const cast = readJson(join(PROJECT, 'cast.json'), {});
const approvals = readJson(join(PROJECT, 'voice-approvals.json'), {}).roles ?? {};
const allowedEmotions = new Set(['auto', 'calm', 'fluent', 'happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised']);
const placeholder = /(TODO|待补|待填|xxx|XXX|【[^】]*】)/;
const problems = [];
const notes = [];
const add = (level, scope, text) => problems.push({ level, scope, text });

const speaking = new Set();
let totalLines = 0; let totalScenes = 0; let narratorOffEmotion = 0;
const roleNames = new Map();

for (const dir of dirs) {
  const episode = readJson(join(BASE, dir, 'episode.json'), null);
  if (!episode) { add('错误', dir, 'episode.json 读取失败'); continue; }
  let lines = 0;
  const seen = new Map();
  episode.scenes.forEach((scene, index) => {
    totalScenes += 1;
    const where = `${dir} 第 ${index + 1} 场「${scene.title || '无标题'}」`;
    if (!String(scene.title ?? '').trim()) add('提醒', where, '场次没有标题');
    if (!String(scene.continuity ?? '').trim()) add('提醒', where, '场次缺少连续性摘要');
    for (const event of scene.events ?? []) {
      if (event.type !== 'line') continue;
      lines += 1; totalLines += 1;
      const text = String(event.text ?? '');
      if (!text.trim()) add('错误', where, '空台词');
      if (placeholder.test(text)) add('提醒', where, '台词含占位符：' + text.slice(0, 30));
      if (text.length > 230) add('提醒', where, '台词超过 230 字：' + text.slice(0, 20) + '…');
      if (!allowedEmotions.has(event.emotion ?? 'auto')) add('错误', where, '情绪取值非法：' + event.emotion);
      if (event.speaker === 'narrator' && (event.emotion ?? 'auto') !== 'calm') narratorOffEmotion += 1;
      if (!cast[event.speaker]) add('错误', where, `角色 ID 未登记：${event.speaker}`);
      const name = cast[event.speaker]?.name;
      if (name && roleNames.has(event.speaker) && roleNames.get(event.speaker) !== name) {
        add('错误', dir, `角色 ID 与姓名不一致：${event.speaker}`);
      }
      if (name) roleNames.set(event.speaker, name);
      speaking.add(event.speaker);
      const key = text.replace(/\s+/g, '');
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
  });
  for (const [text, count] of seen) {
    if (count > 1 && text.length >= 4) add('提醒', dir, `重复台词 ${count} 次：${text.slice(0, 20)}`);
  }
  const scriptPath = join(BASE, dir, 'script.md');
  if (!existsSync(scriptPath)) add('错误', dir, '缺少 script.md');
  else {
    const md = readFileSync(scriptPath, 'utf8');
    const mdLines = (md.match(/^\s*[-*] /gm) ?? []).length;
    if (mdLines && Math.abs(mdLines - lines) > Math.max(2, lines * 0.05)) {
      add('提醒', dir, `script.md 行数 ${mdLines} 与 episode.json 台词 ${lines} 不一致`);
    }
  }
  if (!existsSync(join(BASE, dir, 'voice-review.md'))) add('提醒', dir, '缺少 voice-review.md');
}

if (narratorOffEmotion) add('提醒', '全书', `旁白有 ${narratorOffEmotion} 句情绪不是 calm`);
const pending = [...speaking].filter((role) => !approvals[role]);
if (pending.length) add('提醒', '全书', `待确认声线 ${pending.length} 个：${pending.join('、')}`);
const nameIndex = new Map();
for (const [role, person] of Object.entries(cast)) {
  const key = (person.name ?? '').trim();
  if (!key) continue;
  if (nameIndex.has(key) && nameIndex.get(key) !== role) add('错误', '角色表', `同名不同 ID：${key} → ${nameIndex.get(key)} / ${role}`);
  nameIndex.set(key, role);
}

// 原文归属：台词的 8 字片段应能在对应分集原文里找到。
if (SOURCE) {
  const sourceFiles = readdirSync(SOURCE).filter((name) => /\.(txt|md)$/i.test(name)).sort();
  const text = sourceFiles.map((name) => readFileSync(join(SOURCE, name), 'utf8')).join('\n');
  const flat = text.replace(/\s+/g, '');
  let checked = 0; let missed = 0;
  for (const dir of dirs) {
    const episode = readJson(join(BASE, dir, 'episode.json'), { scenes: [] });
    for (const scene of episode.scenes ?? []) {
      for (const event of scene.events ?? []) {
        if (event.type !== 'line') continue;
        const key = String(event.text ?? '').replace(/[（(][^）)]*[）)]|[「」『』“”"'…—\-]/g, '').replace(/\s+/g, '');
        if (key.length < 12) continue;
        const probe = key.slice(0, 8);
        checked += 1;
        if (!flat.includes(probe)) { missed += 1; if (missed <= 5) add('提醒', dir, '台词原文对不上：' + String(event.text).slice(0, 24)); }
      }
    }
  }
  notes.push(`原文归属抽查：比对 ${checked} 条台词，${missed} 条未在原文中找到对应片段。`);
}

const levelOrder = { 错误: 0, 提醒: 1 };
problems.sort((a, b) => levelOrder[a.level] - levelOrder[b.level]);
const errors = problems.filter((item) => item.level === '错误').length;
const warns = problems.length - errors;

const report = [
  `# 质检报告 · ${BASE.split(/[\\/]/).pop()}`, '',
  `- 集数：${dirs.length}`, `- 场次：${totalScenes}`, `- 台词：${totalLines} 句`,
  `- 出场角色：${speaking.size}（角色表 ${Object.keys(cast).length}）`,
  `- 错误：${errors} 项， 提醒：${warns} 项`, '',
  ...notes.map((note) => '- ' + note), '',
  problems.length ? '## 明细' : '## 明细', '',
  ...problems.map((item) => `- [${item.level}] ${item.scope}：${item.text}`),
  '',
].join('\n');
writeFileSync(join(BASE, '质检报告.md'), report + '\n');

console.log('质检完成：错误', errors, '提醒', warns);
for (const item of problems.slice(0, 20)) console.log('[' + item.level + ']', item.scope, '：', item.text);
console.log('报告：' + join(BASE, '质检报告.md'));
process.exit(errors ? 1 : 0);
