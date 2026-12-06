// 把制作项目里已确认的声线（voice-approvals.json）同步到各集 episode.json 的角色表。
// 背景：approve-voice 只会写「被操作的那一集」的 cast 条目，其他集的 cast 可能还留着旧音色；
// 渲染时 confirmedCast 用的是项目级记录，所以音频是对的，但剧本里的 cast 会误导探针与人工核对。
// 只改元数据，不动台词、缓存和音频。用法：
//   node exp/sync_cast_voices.mjs <书目录> [--write]
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [bookDir, ...rest] = process.argv.slice(2);
if (!bookDir) {
  console.error('用法：node exp/sync_cast_voices.mjs <书目录> [--write]');
  process.exit(1);
}
const write = rest.includes('--write');
const fields = ['voice_id', 'speed', 'pitch', 'delivery'];

const record = JSON.parse(readFileSync(join(bookDir, '制作项目/voice-approvals.json'), 'utf8'));
const order = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10, 十一: 11 };
const dirs = readdirSync(bookDir)
  .filter((d) => /^第.+集$/.test(d))
  .sort((a, b) => order[a[1]] - order[b[1]]);

let changed = 0;
for (const dir of dirs) {
  const file = join(bookDir, dir, 'episode.json');
  const episode = JSON.parse(readFileSync(file, 'utf8'));
  const roles = [...new Set(episode.scenes.flatMap((s) => s.events.filter((e) => e.type === 'line').map((e) => e.speaker)))];
  for (const role of roles) {
    const voice = record.roles[role];
    const entry = episode.cast[role];
    if (!voice || !entry) continue;
    const diff = fields.filter((f) => voice[f] !== undefined && entry[f] !== voice[f]);
    if (diff.length === 0) continue;
    console.log(`${dir} ${role}：${diff.map((f) => `${f} ${JSON.stringify(entry[f])} → ${JSON.stringify(voice[f])}`).join('，')}`);
    for (const f of diff) entry[f] = voice[f];
    changed += 1;
  }
  if (write) writeFileSync(file, JSON.stringify(episode, null, 2) + '\n');
}
console.log(write ? `已同步 ${changed} 个角色条目。` : `发现 ${changed} 个角色条目需要同步（加 --write 落盘）。`);
