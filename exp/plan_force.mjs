// 为 fix_attribution 计算 --force 清单（只读，不改剧本）。
// 规则：边界句（覆盖率或对白比不达标的「叙述被分给角色」）里，
//   对齐到的那一行原文完全没有引号，且与剧本句子重合度够高 → 判为叙述，列入 --force；
//   否则保留原说话人，列出来人工看。
// 用法：node exp/plan_force.mjs <align.json> [--min-coverage 0.85] [--max-dialogue 0.05] [--min-score 0.5]
import fs from 'node:fs/promises';

const argv = process.argv.slice(2);
let minCoverage = 0.85;
let maxDialogue = 0.05;
let minScore = 0.15;
const files = [];
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--min-coverage') { minCoverage = Number(argv[index + 1]); index += 1; }
  else if (arg === '--max-dialogue') { maxDialogue = Number(argv[index + 1]); index += 1; }
  else if (arg === '--min-score') { minScore = Number(argv[index + 1]); index += 1; }
  else files.push(arg);
}
const [reportPath] = files;
if (!reportPath) {
  console.error('用法：node exp/plan_force.mjs <align.json> [--min-score 0.5]');
  process.exit(1);
}

const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
const lines = Array.isArray(report) ? report : report.lines ?? [];
const novelCache = new Map();
const loadRows = async (path) => {
  if (!novelCache.has(path)) novelCache.set(path, (await fs.readFile(path, 'utf8')).split(/\r?\n/));
  return novelCache.get(path);
};
const norm = (text) => String(text).replace(/[\s，。、！？…—「」『』（）()~～·,.!?\-—]/g, '');
const grams = (text, size = 4) => {
  const out = new Set();
  for (let index = 0; index + size <= text.length; index += 1) out.add(text.slice(index, index + size));
  return out;
};
const hasQuote = (text) => /[「」]/.test(text);
const secondPerson = (text) => /你/.test(String(text));

const force = [];
const keep = [];
for (const line of lines) {
  if (line.flag !== 'narration-to-character') continue;
  if (line.coverage >= minCoverage && line.dialogueRatio <= maxDialogue) continue;
  const rows = line.novel?.path ? await loadRows(line.novel.path) : null;
  const from = line.novel?.fromRow ?? 0;
  const to = line.novel?.toRow ?? 0;
  if (!rows || !from || !to) { keep.push({ line, row: '', score: 0, reason: '无原文定位' }); continue; }
  const target = norm(line.raw);
  const targetGrams = grams(target);
  let best = { score: 0, row: '', index: from };
  for (let rowNumber = from; rowNumber <= to; rowNumber += 1) {
    const row = rows[rowNumber - 1] ?? '';
    const rowGrams = grams(norm(row));
    let hit = 0;
    for (const gram of targetGrams) if (rowGrams.has(gram)) hit += 1;
    const score = targetGrams.size ? hit / targetGrams.size : 0;
    if (score > best.score) best = { score, row, index: rowNumber };
  }
  if (!hasQuote(best.row) && best.score >= minScore && !secondPerson(line.raw)) {
    force.push({ line, row: best.row, score: best.score, index: best.index });
  } else {
    const reason = hasQuote(best.row) ? '原文行有引号' : secondPerson(line.raw) ? '剧本含「你」，像对白' : '重合度不足';
    keep.push({ line, row: best.row, score: best.score, reason, index: best.index });
  }
}

console.log('边界句 ' + (force.length + keep.length) + ' 句：建议强制 ' + force.length + ' 句，保留 ' + keep.length + ' 句');
console.log('--force "' + force.map((item) => item.line.scene + '#' + item.line.index).join(',') + '"');
console.log('--- 保留（需人工看）');
for (const item of keep) {
  const path = item.line.novel?.path ?? '';
  console.log(`- 场${item.line.scene}#${item.line.index} ${item.line.speaker} 覆盖${item.line.coverage} 对白比${item.line.dialogueRatio} 重合${item.score.toFixed(2)}（${item.reason}）`);
  console.log(`  剧本：${item.line.raw}`);
  console.log(`  原文 ${path}:${item.index}：${item.row}`);
}
if (force.length) {
  console.log('--- 强制清单明细（仅前 12 条）');
  for (const item of force.slice(0, 12)) {
    console.log(`- 场${item.line.scene}#${item.line.index} ${item.line.speaker} 重合${item.score.toFixed(2)}：${item.line.raw}`);
  }
  if (force.length > 12) console.log('… 另有 ' + (force.length - 12) + ' 条');
}
