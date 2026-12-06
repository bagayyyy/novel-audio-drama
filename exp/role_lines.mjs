// 只读检查：按说话人统计台词数，并可按说话人或正则挑出具体台词。
// 用法：node exp/role_lines.mjs <episode.json> [--speaker 角色ID] [--match 正则] [--limit N]
import { readFile } from 'node:fs/promises';

const args = process.argv.slice(2);
const file = args.find((value) => !value.startsWith('--'));
if (!file) {
  console.error('用法：node exp/role_lines.mjs <episode.json> [--speaker 角色ID] [--match 正则] [--scene 场号] [--limit N]');
  process.exit(1);
}
const option = (name) => {
  const at = args.indexOf('--' + name);
  return at >= 0 ? args[at + 1] : undefined;
};
const speaker = option('speaker');
const match = option('match') ? new RegExp(option('match')) : null;
const sceneFilter = option('scene') ? Number(option('scene')) : null;
const limit = Number(option('limit') ?? 40);

const episode = JSON.parse(await readFile(file, 'utf8'));
const counts = new Map();
const hits = [];
let index = 0;
for (const [sceneIndex, scene] of episode.scenes.entries()) {
  for (const event of scene.events) {
    if (event.type !== 'line') continue;
    index += 1;
    counts.set(event.speaker, (counts.get(event.speaker) ?? 0) + 1);
    if (speaker && event.speaker !== speaker) continue;
    if (match && !match.test(event.text)) continue;
    if (sceneFilter && sceneIndex + 1 !== sceneFilter) continue;
    if (hits.length < limit) {
      hits.push({ n: index, scene: sceneIndex + 1, speaker: event.speaker, name: episode.cast[event.speaker]?.name ?? '?', text: event.text });
    }
  }
}
console.log('=== ' + file);
console.log('台词总数 ' + index + '，说话人 ' + counts.size + ' 个');
for (const [id, count] of [...counts].sort((a, b) => b[1] - a[1])) {
  console.log(String(count).padStart(5) + '  ' + id + '  ' + (episode.cast[id]?.name ?? '?'));
}
if (speaker || match || sceneFilter) {
  console.log('--- 命中 ' + hits.length + ' 条（最多显示 ' + limit + ' 条）');
  for (const hit of hits) {
    console.log('#' + hit.n + ' 场' + hit.scene + ' [' + hit.speaker + ' ' + hit.name + '] ' + hit.text);
  }
}
