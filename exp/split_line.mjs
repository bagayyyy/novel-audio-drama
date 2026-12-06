// 把一条台词拆成两条：前半改成指定说话人（通常是旁白），后半保留原说话人。
// gap_ms 是「当前事件结束后的停顿」，所以前半给 200 毫秒的短停顿，后半沿用原来的停顿。
// 用法：node exp/split_line.mjs <episode.json> --split "场号#事件序号|前半说话人|前半文本|后半文本" [--split …] [--write]
// 多个 --split 会按场号、事件序号从大到小处理，这样前面的拆分不会打乱后面的序号。
import { readFile, writeFile, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const args = process.argv.slice(2);
const episodePath = args[0];
if (!episodePath) {
  console.error('用法：node exp/split_line.mjs <episode.json> --split "场号#事件序号|前半说话人|前半文本|后半文本" [--write]');
  process.exit(1);
}
const splits = [];
let write = false;
for (let i = 1; i < args.length; i += 1) {
  if (args[i] === '--split') splits.push(args[i + 1]);
  else if (args[i] === '--write') write = true;
  else if (args[i] === '--split' || args[i] === undefined) continue;
}
if (!splits.length) {
  console.error('至少要一个 --split');
  process.exit(1);
}

const episode = JSON.parse(await readFile(episodePath, 'utf8'));
const items = splits
  .map((raw) => {
    const [loc, firstSpeaker, firstText, secondText] = raw.split('|');
    const [scene, index] = loc.split('#').map(Number);
    if (!Number.isInteger(scene) || !Number.isInteger(index) || !firstSpeaker || !firstText || !secondText) {
      throw new Error('参数格式应为 场号#事件序号|前半说话人|前半文本|后半文本：' + raw);
    }
    return { scene, index, firstSpeaker, firstText, secondText };
  })
  .sort((a, b) => b.scene - a.scene || b.index - a.index);

for (const item of items) {
  const scene = episode.scenes[item.scene - 1];
  const event = scene?.events?.[item.index];
  if (!event || event.type !== 'line') throw new Error(`场${item.scene}#${item.index} 不是台词事件`);
  if (!Object.hasOwn(episode.cast, item.firstSpeaker)) throw new Error(`角色 ${item.firstSpeaker} 不在本集人物表`);
  if (item.firstText + item.secondText !== event.text) {
    throw new Error(`文本拼接与原文不一致：\n  原文：${event.text}\n  拼接：${item.firstText + item.secondText}`);
  }
  const second = { ...event, text: item.secondText, gap_ms: event.gap_ms };
  event.speaker = item.firstSpeaker;
  event.text = item.firstText;
  event.gap_ms = 200;
  scene.events.splice(item.index + 1, 0, second);
  console.log(`场${item.scene}#${item.index} 拆成：[${item.firstSpeaker}] ${item.firstText} ｜ [${second.speaker}] ${item.secondText}`);
}

const total = episode.scenes.reduce((sum, scene) => sum + scene.events.filter((event) => event.type === 'line').length, 0);
console.log(`拆分后台词总数：${total}`);
if (!write) {
  console.log('（未写入，加 --write 生效）');
} else {
  const backup = episodePath.replace(/episode\.json$/, 'episode.before-split.json');
  if (!existsSync(backup)) await copyFile(episodePath, backup);
  await writeFile(episodePath, JSON.stringify(episode, null, 2) + '\n');
  console.log('已写入 ' + episodePath + '（备份 ' + backup + '）');
}
