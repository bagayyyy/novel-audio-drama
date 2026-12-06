// 把剧本台词逐句对齐回原文，判断每句对应的是「对白」还是「叙述」，并标出说话人归属可疑的句子。
// 与 find_misattributed.mjs 的区别：这里用 3-gram 投票做模糊对齐，能覆盖被改写/压缩的句子。
// 用法：node exp/align_script.mjs <episode.json> <novel.txt> [novel2.txt ...] [--json 报告.json] [--kind 类别] [--context N]
import fs from 'node:fs/promises';

const argv = process.argv.slice(2);
const take = (flag, fallback) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : fallback;
};
const reportPath = take('--json', null);
const kindFilter = take('--kind', null);
const contextRadius = Number(take('--context', '0'));
const skip = new Set();
for (const flag of ['--json', '--kind', '--context']) {
  const at = argv.indexOf(flag);
  if (at >= 0) {
    skip.add(at);
    skip.add(at + 1);
  }
}
const files = argv.filter((value, index) => !value.startsWith('--') && !skip.has(index));
const [episodePath, ...novelPaths] = files;
if (!episodePath || !novelPaths.length) {
  console.error('用法：node exp/align_script.mjs <episode.json> <novel.txt> [...] [--json 报告.json] [--kind 类别] [--context N]');
  process.exit(1);
}

const episode = JSON.parse(await fs.readFile(episodePath, 'utf8'));
const isWord = (ch) => /[\p{L}\p{N}]/u.test(ch);
const strip = (text) => text.replace(/[^\p{L}\p{N}]/gu, '');

const model = { chars: [], kind: [], lineOf: [], lines: [] };
for (const path of novelPaths) {
  const rows = (await fs.readFile(path, 'utf8')).split(/\r?\n/);
  let inDialogue = false;
  for (const [rowIndex, row] of rows.entries()) {
    const lineNo = model.lines.length;
    model.lines.push({ path, row: rowIndex + 1, raw: row });
    for (const ch of row) {
      if (ch === '「') {
        inDialogue = true;
        continue;
      }
      if (ch === '」') {
        inDialogue = false;
        continue;
      }
      if (!isWord(ch)) continue;
      model.chars.push(ch);
      model.kind.push(inDialogue ? 'D' : 'N');
      model.lineOf.push(lineNo);
    }
  }
  inDialogue = false;
}

const GRAM = 3;
const gramIndex = new Map();
for (let at = 0; at + GRAM <= model.chars.length; at += 1) {
  const gram = model.chars.slice(at, at + GRAM).join('');
  let list = gramIndex.get(gram);
  if (!list) {
    list = [];
    gramIndex.set(gram, list);
  }
  if (list.length < 200) list.push(at);
}

function align(text) {
  if (text.length < GRAM) return { coverage: 0, start: -1, dialogueRatio: 0 };
  const votes = new Map();
  let total = 0;
  for (let offset = 0; offset + GRAM <= text.length; offset += 1) {
    const list = gramIndex.get(text.slice(offset, offset + GRAM));
    if (!list) continue;
    total += 1;
    for (const position of list) {
      const start = position - offset;
      votes.set(start, (votes.get(start) ?? 0) + 1);
    }
  }
  if (!total) return { coverage: 0, start: -1, dialogueRatio: 0 };
  const starts = [...votes.keys()].sort((a, b) => a - b);
  let best = { start: starts[0], votes: 0 };
  let group = { start: starts[0], votes: 0, last: starts[0] };
  for (const start of starts) {
    if (start - group.last > 4) {
      if (group.votes > best.votes) best = { start: group.start, votes: group.votes };
      group = { start, votes: 0, last: start };
    }
    group.votes += votes.get(start);
    group.last = start;
  }
  if (group.votes > best.votes) best = { start: group.start, votes: group.votes };
  const coverage = Math.min(1, best.votes / total);
  let dialogue = 0;
  let matched = 0;
  for (let offset = 0; offset + GRAM <= text.length; offset += 1) {
    const list = gramIndex.get(text.slice(offset, offset + GRAM));
    if (!list) continue;
    const hit = list.find((position) => Math.abs(position - offset - best.start) <= 6);
    if (hit === undefined) continue;
    matched += 1;
    if (model.kind[hit] === 'D') dialogue += 1;
  }
  return { coverage, start: best.start, dialogueRatio: matched ? dialogue / matched : 0 };
}

const lines = [];
for (const [sceneIndex, scene] of (episode.scenes ?? []).entries()) {
  for (const [eventIndex, event] of (scene.events ?? []).entries()) {
    if (event.type !== 'line') continue;
    const text = strip(event.text ?? '');
    const result = align(text);
    const kind = result.coverage < 0.35 ? 'unmatched' : result.dialogueRatio >= 0.7 ? 'dialogue' : result.dialogueRatio <= 0.3 ? 'narration' : 'mixed';
    const isNarrator = event.speaker === 'narrator';
    let flag = null;
    if (kind === 'unmatched') flag = 'unmatched';
    else if (kind === 'mixed') flag = 'mixed';
    else if (isNarrator && kind === 'dialogue') flag = 'dialogue-to-narrator';
    else if (!isNarrator && kind === 'narration') flag = 'narration-to-character';
    const firstLine = result.start >= 0 ? model.lineOf[result.start] : -1;
    const lastLine = result.start >= 0 ? model.lineOf[Math.min(model.chars.length - 1, result.start + text.length - 1)] : -1;
    lines.push({
      scene: sceneIndex + 1,
      sceneTitle: scene.title,
      index: eventIndex,
      speaker: event.speaker,
      raw: event.text,
      coverage: Number(result.coverage.toFixed(3)),
      dialogueRatio: Number(result.dialogueRatio.toFixed(3)),
      kind,
      flag,
      novel: result.start >= 0 ? { path: model.lines[firstLine].path, fromRow: model.lines[firstLine].row, toRow: model.lines[lastLine].row } : null,
    });
  }
}

const flagged = lines.filter((line) => line.flag && line.flag !== 'unmatched');
const counts = new Map();
for (const line of lines) {
  const key = (line.flag ?? 'ok') + (line.flag && line.flag !== 'unmatched' ? ' / ' + line.speaker : '');
  counts.set(key, (counts.get(key) ?? 0) + 1);
}
console.log('剧本：' + episodePath);
console.log('原文：' + novelPaths.join(' | '));
console.log('台词 ' + lines.length + ' 句；分布：' + JSON.stringify(Object.fromEntries(counts)));
for (const line of flagged) {
  if (kindFilter && line.flag !== kindFilter) continue;
  console.log(
    `- [${line.flag}] 场${line.scene}#${line.index} ${line.speaker} 覆盖${line.coverage} 对白比${line.dialogueRatio}：${line.raw}`
  );
  if (contextRadius > 0 && line.novel) {
    const first = model.lines.findIndex((item) => item.path === line.novel.path && item.row === line.novel.fromRow);
    for (let offset = -contextRadius; offset <= contextRadius; offset += 1) {
      const at = first + offset;
      if (at < 0 || at >= model.lines.length) continue;
      console.log(`    ${offset === 0 ? '>>' : '  '} ${model.lines[at].path.split(/[\\/]/).pop()}:${model.lines[at].row} | ${model.lines[at].raw}`);
    }
  }
}
if (reportPath) {
  await fs.writeFile(reportPath, JSON.stringify({ episode: episodePath, novels: novelPaths, total: lines.length, lines, flagged }, null, 2));
  console.log('报告：' + reportPath);
}
