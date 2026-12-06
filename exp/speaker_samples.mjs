// 按说话人打印台词数与开头/结尾若干句，用于渲染前人工核对说话人归属。只读。
//
// 用法：node exp/speaker_samples.mjs <episode.json> [--per 2]
import { readFileSync } from 'node:fs';

const [episodePath, ...rest] = process.argv.slice(2);
if (!episodePath) {
  console.error('用法：node exp/speaker_samples.mjs <episode.json> [--per 2]');
  process.exit(1);
}
const perIndex = rest.indexOf('--per');
const per = perIndex >= 0 ? Number(rest[perIndex + 1]) || 2 : 2;

const episode = JSON.parse(readFileSync(episodePath, 'utf8'));
const groups = new Map();
let total = 0;
for (const [sceneIndex, scene] of episode.scenes.entries()) {
  for (const [eventIndex, event] of scene.events.entries()) {
    if (event.type !== 'line') continue;
    total += 1;
    if (!groups.has(event.speaker)) groups.set(event.speaker, []);
    groups.get(event.speaker).push({ scene: sceneIndex + 1, index: eventIndex, text: event.text });
  }
}
console.log('=== ' + episodePath + '｜台词 ' + total + ' 句，说话人 ' + groups.size + ' 个');
for (const [speaker, lines] of [...groups].sort((a, b) => b[1].length - a[1].length)) {
  const name = episode.cast[speaker]?.name ?? speaker;
  console.log('--- ' + speaker + '（' + name + '）' + lines.length + ' 句');
  const picked = lines.length <= per + 1 ? lines : [...lines.slice(0, per), lines[lines.length - 1]];
  for (const line of picked) {
    console.log('    场' + line.scene + ' #' + line.index + ' ' + line.text.slice(0, 60));
  }
}
