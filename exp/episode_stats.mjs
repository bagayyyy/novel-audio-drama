// 只读：渲染前体检。用法：node exp/episode_stats.mjs <episode.json> [voice-approvals.json]
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

const [input, approvalsFile] = process.argv.slice(2);
if (!input) {
  console.error('用法：node exp/episode_stats.mjs <episode.json> [voice-approvals.json]');
  process.exit(1);
}

const episode = JSON.parse(await readFile(input, 'utf8'));
const dir = dirname(input);

let lines = 0;
let chars = 0;
const counts = new Map();
for (const scene of episode.scenes) {
  for (const event of scene.events) {
    if (event.type !== 'line') continue;
    lines += 1;
    chars += [...event.text].length;
    counts.set(event.speaker, (counts.get(event.speaker) ?? 0) + 1);
  }
}

console.log('=== ' + input);
console.log('标题 ' + episode.title + ' | 场 ' + episode.scenes.length + ' | 句 ' + lines + ' | 字 ' + chars + ' | 说话人 ' + counts.size);
console.log('production ' + JSON.stringify(episode.production));

if (approvalsFile) {
  const record = JSON.parse(await readFile(approvalsFile, 'utf8'));
  const missing = [...counts.keys()].filter((id) => !record.roles[id]);
  console.log('声线记录 book=' + record.book + ' model=' + record.model + ' base=' + record.base + ' 已确认 ' + Object.keys(record.roles).length + ' 个');
  console.log(missing.length ? '缺确认：' + missing.join('、') : '本集出场角色全部已确认声线');
  console.log('book 对齐：' + (record.book === episode.production?.book ? '是' : '否（记录 ' + record.book + ' / 剧本 ' + episode.production?.book + '）'));
}

console.log(
  '缓存目录 ' + (existsSync(join(dir, '.cache')) ? '存在' : '不存在') +
  ' | 锁 ' + (existsSync(join(dir, '.in-progress')) ? '存在（需先清理）' : '无') +
  ' | 成品 ' + (existsSync(join(dir, 'episode.mp3')) ? '已存在' : '无'),
);
