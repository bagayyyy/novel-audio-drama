// 按对齐报告把「叙述被分给角色」的台词改归旁白（引号外→旁白）。
// 只处理高置信度的句子：覆盖率够高且对齐到的原文完全在对白之外。
// 用法：node exp/fix_attribution.mjs <episode.json> <align.json> [--min-coverage 0.85] [--max-dialogue 0.05] [--write]
import fs from 'node:fs/promises';

const argv = process.argv.slice(2);
const files = [];
let minCoverage = 0.85;
let maxDialogue = 0.05;
let write = false;
const force = new Set();
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--min-coverage') {
    minCoverage = Number(argv[index + 1]);
    index += 1;
  } else if (arg === '--max-dialogue') {
    maxDialogue = Number(argv[index + 1]);
    index += 1;
  } else if (arg === '--force') {
    // 人工判定后强制改归旁白的句子，写作 场号#事件序号，逗号分隔。
    for (const token of String(argv[index + 1] ?? '').split(',')) {
      const match = /^(\d+)#(\d+)$/.exec(token.trim());
      if (match) force.add(match[1] + '#' + match[2]);
    }
    index += 1;
  } else if (arg === '--write') {
    write = true;
  } else {
    files.push(arg);
  }
}

const [episodePath, reportPath] = files;
if (!episodePath || !reportPath) {
  console.error('用法：node exp/fix_attribution.mjs <episode.json> <align.json> [--min-coverage 0.85] [--max-dialogue 0.05] [--write]');
  process.exit(1);
}

const episode = JSON.parse(await fs.readFile(episodePath, 'utf8'));
const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
const lines = Array.isArray(report) ? report : report.lines ?? [];

const distribution = new Map();
const changes = [];
const borderline = [];
const dialogueToNarrator = [];
const mixed = [];
for (const line of lines) {
  const key = line.flag ?? 'ok';
  distribution.set(key, (distribution.get(key) ?? 0) + 1);
  if (line.flag === 'narration-to-character') {
    if (force.has(line.scene + '#' + line.index) || (line.coverage >= minCoverage && line.dialogueRatio <= maxDialogue)) changes.push(line);
    else borderline.push(line);
  } else if (line.flag === 'dialogue-to-narrator') {
    dialogueToNarrator.push(line);
  } else if (line.flag === 'mixed') {
    mixed.push(line);
  }
}

console.log('剧本：' + episodePath);
console.log('台词 ' + lines.length + ' 句；分布：' + JSON.stringify(Object.fromEntries(distribution)));
console.log('阈值：覆盖 >= ' + minCoverage + ' 且 对白比 <= ' + maxDialogue);

const bySpeaker = new Map();
for (const line of changes) bySpeaker.set(line.speaker, (bySpeaker.get(line.speaker) ?? 0) + 1);
console.log('将改归旁白 ' + changes.length + ' 句：' + JSON.stringify(Object.fromEntries(bySpeaker)));

const show = (title, rows, limit = 40) => {
  console.log('--- ' + title + '（' + rows.length + ' 句）');
  for (const line of rows.slice(0, limit)) {
    console.log(`- 场${line.scene}#${line.index} ${line.speaker} 覆盖${line.coverage} 对白比${line.dialogueRatio}：${line.raw}`);
  }
  if (rows.length > limit) console.log('… 另有 ' + (rows.length - limit) + ' 句');
};
show('边界句（置信度不足，需人工看）', borderline);
show('对白被分给旁白（需人工指定角色）', dialogueToNarrator);
show('混合句（需拆句）', mixed);

if (!write) {
  console.log('（未写入，加 --write 生效）');
  process.exit(0);
}

const backup = episodePath.replace(/\.json$/, '.before-fix.json');
await fs.writeFile(backup, JSON.stringify(episode, null, 2) + '\n');

let applied = 0;
const rejected = [];
for (const line of changes) {
  const event = episode.scenes?.[line.scene - 1]?.events?.[line.index];
  if (!event || event.type !== 'line' || event.speaker !== line.speaker) {
    rejected.push(line);
    continue;
  }
  event.speaker = 'narrator';
  applied += 1;
}
await fs.writeFile(episodePath, JSON.stringify(episode, null, 2) + '\n');
console.log('已改 ' + applied + ' 句；备份 ' + backup);
if (rejected.length) {
  console.log('未生效 ' + rejected.length + ' 句（剧本与报告对不上）：');
  for (const line of rejected.slice(0, 20)) console.log(`- 场${line.scene}#${line.index} ${line.speaker}：${line.raw}`);
}
