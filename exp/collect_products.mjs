#!/usr/bin/env node
// 把一个书目录下已渲染完成的成品（episode.mp3 + episode.srt）按统一命名复制到一个文件夹，并生成清单。
// 只复制，不移动：原目录里的成品是渲染与质检脚本的依据。
// 用法：node exp/collect_products.mjs <书目录> --title <书名> [--label <卷名>] [--out <目标目录>]
//   例：node exp/collect_products.mjs output/某书 --title 某书 --label 第一卷 --out 成品
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const option = (name, fallback) => {
  const index = args.indexOf(name);
  if (index < 0) return fallback;
  const value = args[index + 1];
  args.splice(index, 2);
  return value;
};
const title = option('--title', '');
const label = option('--label', '');
const target = path.resolve(option('--out', '成品'));
const book = args[0];
if (!book || !title) {
  console.error('用法：node exp/collect_products.mjs <书目录> --title <书名> [--label <卷名>] [--out <目标目录>]');
  process.exit(1);
}

const digits = '零一二三四五六七八九';
const parseChineseNumber = (text) => {
  if (!text) return Number.NaN;
  if (text === '十') return 10;
  const tenIndex = text.indexOf('十');
  if (tenIndex < 0) return text.length === 1 ? digits.indexOf(text) : Number.NaN;
  const tens = tenIndex === 0 ? 1 : digits.indexOf(text[0]);
  const ones = tenIndex === text.length - 1 ? 0 : digits.indexOf(text[tenIndex + 1]);
  return tens * 10 + ones;
};
const episodeNumber = (name) => parseChineseNumber(/^第(.+)集$/.exec(name)?.[1] ?? '');
const pad = (n) => String(n).padStart(2, '0');
const clock = (ms) => {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${pad(total % 60)}`;
};
const totalClock = (ms) => {
  const total = Math.round(ms / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours ? `${hours} 小时 ${minutes} 分 ${seconds} 秒` : `${minutes} 分 ${seconds} 秒`;
};

const dirs = fs.readdirSync(book, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^第.+集$/.test(entry.name))
  .map((entry) => entry.name)
  .sort((a, b) => (episodeNumber(a) - episodeNumber(b)) || a.localeCompare(b, 'zh-CN'));

fs.mkdirSync(target, { recursive: true });
const rows = [];
const pending = [];
for (const dir of dirs) {
  const episodeDir = path.join(book, dir);
  const mp3 = path.join(episodeDir, 'episode.mp3');
  const srt = path.join(episodeDir, 'episode.srt');
  const number = episodeNumber(dir);
  if (!fs.existsSync(mp3) || !fs.existsSync(srt)) {
    pending.push(dir);
    continue;
  }
  const episode = JSON.parse(fs.readFileSync(path.join(episodeDir, 'episode.json'), 'utf8'));
  const timelinePath = path.join(episodeDir, 'timeline.json');
  const timeline = fs.existsSync(timelinePath) ? JSON.parse(fs.readFileSync(timelinePath, 'utf8')) : null;
  const lines = episode.scenes.reduce((sum, scene) => sum + scene.events.filter((event) => event.type === 'line').length, 0);
  const base = `${title}${label ? '-' + label : ''}-第${pad(Number.isNaN(number) ? rows.length + 1 : number)}集`;
  fs.copyFileSync(mp3, path.join(target, `${base}.mp3`));
  fs.copyFileSync(srt, path.join(target, `${base}.srt`));
  rows.push({
    base,
    title: episode.title ?? '',
    scenes: episode.scenes.length,
    lines,
    durationMs: timeline?.duration_ms ?? 0,
    duration: timeline?.duration_ms ? clock(timeline.duration_ms) : '—',
    size: fs.statSync(mp3).size,
  });
}

const body = [
  `# ${title}${label ? ' · ' + label : ''} 成品清单`,
  '',
  `生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`,
  '',
  `共 ${rows.length} 集，${rows.reduce((sum, row) => sum + row.lines, 0)} 句，合计 ${totalClock(rows.reduce((sum, row) => sum + row.durationMs, 0))}。`,
  '',
  '| 文件名 | 剧本标题 | 场 | 句 | 时长 | 大小 |',
  '| --- | --- | ---: | ---: | ---: | ---: |',
  ...rows.map((row) => `| ${row.base} | ${row.title} | ${row.scenes} | ${row.lines} | ${row.duration} | ${(row.size / 1048576).toFixed(1)} MB |`),
  '',
];
if (pending.length) body.push(`尚未渲染完成（重跑本脚本会自动补上）：${pending.join('、')}`, '');
fs.writeFileSync(path.join(target, '成品清单.md'), body.join('\n'));

console.log(`目标目录：${target}`);
for (const row of rows) console.log(`  ${row.base}  ${row.duration}  ${row.lines} 句  ${row.scenes} 场  ${(row.size / 1048576).toFixed(1)} MB`);
console.log(`共复制 ${rows.length} 集（${rows.length * 2} 个文件）。`);
if (pending.length) console.log(`未完成：${pending.join('、')}`);
