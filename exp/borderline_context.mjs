// 打印「叙述被分给角色、但置信度不足」的句子，以及对齐到的原文行，用来人工判定该不该改归旁白。
// 用法：node exp/borderline_context.mjs <align.json> [--min-coverage 0.85] [--max-dialogue 0.05] [--radius 2]
import fs from 'node:fs/promises';

const argv = process.argv.slice(2);
let reportPath = null;
let minCoverage = 0.85;
let maxDialogue = 0.05;
let radius = 2;
let flags = null;
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--flag') {
    flags = String(argv[index + 1] ?? '').split(',').map((item) => item.trim()).filter(Boolean);
    index += 1;
  } else if (arg === '--min-coverage') {
    minCoverage = Number(argv[index + 1]);
    index += 1;
  } else if (arg === '--max-dialogue') {
    maxDialogue = Number(argv[index + 1]);
    index += 1;
  } else if (arg === '--radius') {
    radius = Number(argv[index + 1]);
    index += 1;
  } else {
    reportPath = arg;
  }
}
if (!reportPath) {
  console.error('用法：node exp/borderline_context.mjs <align.json> [--min-coverage 0.85] [--max-dialogue 0.05] [--radius 2]');
  process.exit(1);
}

const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
const lines = Array.isArray(report) ? report : report.lines ?? [];
const targets = lines.filter((line) => line.flag === 'narration-to-character'
  && !(line.coverage >= minCoverage && line.dialogueRatio <= maxDialogue)
  || (flags && flags.includes(line.flag)));

const cache = new Map();
const rowsOf = async (path) => {
  if (!cache.has(path)) cache.set(path, (await fs.readFile(path, 'utf8')).split(/\r?\n/));
  return cache.get(path);
};

console.log('边界句 ' + targets.length + ' 条');
for (const line of targets) {
  console.log(`\n=== 场${line.scene}#${line.index} [${line.speaker}] 覆盖${line.coverage} 对白比${line.dialogueRatio}`);
  console.log('剧本：' + line.raw);
  if (!line.novel) {
    console.log('原文：未对齐');
    continue;
  }
  const rows = await rowsOf(line.novel.path);
  const name = line.novel.path.split(/[\\/]/).pop();
  const quotes = (text) => (text.match(/[「」]/g) ?? []).join('');
  for (let row = line.novel.fromRow - radius; row <= line.novel.toRow + radius; row += 1) {
    if (row < 1 || row > rows.length) continue;
    const inside = row >= line.novel.fromRow && row <= line.novel.toRow;
    const text = rows[row - 1];
    if (!text.trim()) continue;
    console.log(`  ${inside ? '>>' : '  '} ${name}:${row} ${quotes(text) ? '引号[' + quotes(text) + ']' : ''} ${text}`);
  }
}
