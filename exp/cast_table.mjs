// 打印人物表（姓名/性别/类别/别名/声线/各集台词数/简介），用于人工核对身份合并与声线确认状态。
// 只读，不调用任何接口。
//
// 用法：node exp/cast_table.mjs <书目录> [--full]
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const [bookDir, ...rest] = process.argv.slice(2);
if (!bookDir) {
  console.error('用法：node exp/cast_table.mjs <书目录> [--full]');
  process.exit(1);
}
const full = rest.includes('--full');
const project = join(bookDir, '制作项目');
const cast = JSON.parse(readFileSync(join(project, 'cast.json'), 'utf8'));
const approvalsPath = join(project, 'voice-approvals.json');
const approvals = existsSync(approvalsPath) ? JSON.parse(readFileSync(approvalsPath, 'utf8')) : { roles: {} };
const episodes = readdirSync(bookDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^第.+集$/.test(entry.name))
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }));

const counts = {};
for (const name of episodes) {
  const file = join(bookDir, name, 'episode.json');
  if (!existsSync(file)) continue;
  const episode = JSON.parse(readFileSync(file, 'utf8'));
  for (const scene of episode.scenes) {
    for (const event of scene.events) {
      if (event.type !== 'line') continue;
      counts[event.speaker] ??= {};
      counts[event.speaker][name] = (counts[event.speaker][name] || 0) + 1;
    }
  }
}

for (const [id, person] of Object.entries(cast)) {
  const voice = approvals.roles?.[id]?.voice_id ?? person.voice_id ?? '待定';
  const per = counts[id]
    ? episodes.map((name) => (counts[id][name] ? name.replace('第', '').replace('集', '') + ':' + counts[id][name] : '')).filter(Boolean).join(' ')
    : '未出场';
  const description = full ? (person.description ?? '') : (person.description ?? '').slice(0, 60);
  console.log([id, person.name, person.gender ?? '-', person.profile ?? '-', (person.aliases ?? []).join('/'), voice, per, description].join(' | '));
}
