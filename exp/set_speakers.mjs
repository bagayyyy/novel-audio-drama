// 按对齐报告定位台词：查看剧本上下文（--show/--around），或把「对白被分给旁白」的句子改给指定角色（--set）。
// 目标角色若不在本集 cast 里，会从制作项目的 cast.json 补进来。
// 用法：node exp/set_speakers.mjs <episode.json> <align.json> [--show 场号#事件序号,…] [--around N] [--set 场号#事件序号=角色ID,…] [--write]
import fs from 'node:fs/promises';
import path from 'node:path';

const argv = process.argv.slice(2);
const files = [];
const set = new Map();
const show = [];
let around = 0;
let write = false;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--show') {
    for (const token of String(argv[index + 1] ?? '').split(',')) {
      const match = /^(\d+)#(\d+)$/.exec(token.trim());
      if (match) show.push(match[1] + '#' + match[2]);
    }
    index += 1;
  } else if (arg === '--around') {
    around = Number(argv[index + 1]);
    index += 1;
  } else if (arg === '--set') {
    for (const token of String(argv[index + 1] ?? '').split(',')) {
      const match = /^(\d+)#(\d+)=(.+)$/.exec(token.trim());
      if (match) set.set(match[1] + '#' + match[2], match[3].trim());
      else if (token.trim()) console.error('忽略无法解析的 --set 项：' + token);
    }
    index += 1;
  } else if (arg === '--write') {
    write = true;
  } else {
    files.push(arg);
  }
}

const [episodePath, reportPath] = files;
if (!episodePath || !reportPath || (!set.size && !show.length)) {
  console.error('用法：node exp/set_speakers.mjs <episode.json> <align.json> [--show 场号#事件序号,…] [--around N] [--set 场号#事件序号=角色ID,…] [--write]');
  process.exit(1);
}

const episode = JSON.parse(await fs.readFile(episodePath, 'utf8'));
const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
const lines = Array.isArray(report) ? report : report.lines ?? [];
const byKey = new Map(lines.map((line) => [line.scene + '#' + line.index, line]));

console.log('剧本：' + episodePath);

const lineEvents = (sceneNumber) =>
  (episode.scenes?.[sceneNumber - 1]?.events ?? [])
    .map((event, index) => ({ event, index }))
    .filter(({ event }) => event.type === 'line');

for (const key of show) {
  const line = byKey.get(key);
  const [scene, index] = key.split('#').map(Number);
  console.log(
    `=== 场${key} ` +
      (line ? `[${line.speaker}] ${line.flag ?? 'ok'} 覆盖${line.coverage} 对白比${line.dialogueRatio}：${line.raw}` : '（对齐报告里没有这一句）'),
  );
  if (!around) continue;
  const events = lineEvents(scene);
  const at = events.findIndex((item) => item.index === index);
  if (at < 0) {
    console.log('   （剧本里没有这个事件序号）');
    continue;
  }
  for (const item of events.slice(Math.max(0, at - around), at + around + 1)) {
    console.log(`   ${item.index === index ? '>>' : '  '} #${item.index} [${item.event.speaker}] ${item.event.text}`);
  }
}

if (!set.size) process.exit(0);

episode.cast ??= {};
let projectCast = null;
const loadProjectCast = async () => {
  if (projectCast) return projectCast;
  const project = episode.production?.project;
  if (!project) return (projectCast = {});
  const file = path.resolve(path.dirname(episodePath), project, 'cast.json');
  try {
    projectCast = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    projectCast = {};
  }
  return projectCast;
};

const planned = [];
const rejected = [];
for (const [key, target] of set) {
  const [scene, index] = key.split('#').map(Number);
  const line = byKey.get(key);
  const event = episode.scenes?.[scene - 1]?.events?.[index];
  if (!line) {
    rejected.push(key + '：对齐报告里没有这一句');
    continue;
  }
  if (!event || event.type !== 'line') {
    rejected.push(key + '：剧本里没有这一句台词事件');
    continue;
  }
  if (event.speaker !== line.speaker) {
    rejected.push(key + '：剧本说话人 ' + event.speaker + ' 与报告 ' + line.speaker + ' 不一致');
    continue;
  }
  if (!Object.hasOwn(episode.cast, target)) {
    const source = await loadProjectCast();
    if (Object.hasOwn(source, target)) {
      episode.cast[target] = source[target];
      console.log('本集 cast 补入角色 ' + target + '（来自制作项目 cast.json）');
    } else {
      rejected.push(key + '：角色表里没有 ' + target);
      continue;
    }
  }
  planned.push({ key, event, line, target });
}

for (const item of planned) {
  console.log(`- 场${item.key} [${item.line.speaker} → ${item.target}] ${item.line.flag ?? 'ok'} 覆盖${item.line.coverage} 对白比${item.line.dialogueRatio}：${item.line.raw}`);
}
for (const message of rejected) console.log('未生效 ' + message);

if (!write) {
  console.log('（未写入，加 --write 生效）');
  process.exit(0);
}

const backup = episodePath.replace(/\.json$/, '.before-set.json');
await fs.writeFile(backup, JSON.stringify(episode, null, 2) + '\n');
for (const item of planned) item.event.speaker = item.target;
await fs.writeFile(episodePath, JSON.stringify(episode, null, 2) + '\n');
console.log('已改 ' + planned.length + ' 句；备份 ' + backup);
