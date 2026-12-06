// 只读：找「角色台词里混进了叙述片段」的句子。
// 做法：对每条被判为 ok 的角色台词，按句号切开，逐句看它与对齐到的原文行（引号内对白）的 4-gram 重合度；
// 若某句与对齐行重合低、却与紧邻的前几行/后几行原文重合高，就说明剧本把旁边的叙述并进了这句台词。
// 用法：node exp/scan_merged.mjs <episode.json> <align.json> <novel.txt> [--min 0.6]
import { readFile } from 'node:fs/promises';

const [episodePath, alignPath, novelPath, ...rest] = process.argv.slice(2);
if (!episodePath || !alignPath || !novelPath) {
  console.error('用法：node exp/scan_merged.mjs <episode.json> <align.json> <novel.txt> [--min 0.6]');
  process.exit(1);
}
const minFlag = Number(rest.includes('--min') ? rest[rest.indexOf('--min') + 1] : 0.6);

const align = JSON.parse(await readFile(alignPath, 'utf8'));
const novelLines = (await readFile(novelPath, 'utf8')).split(/\r?\n/);

const clean = (s) => s.replace(/[\s「」『』《》〈〉…—─·、，。！？!?“”"']/g, '');
const grams = (s, n = 4) => {
  const t = clean(s);
  const out = new Set();
  for (let i = 0; i + n <= t.length; i += 1) out.add(t.slice(i, i + n));
  return out;
};
const overlap = (a, b) => {
  if (!a.size) return 0;
  let hit = 0;
  for (const g of a) if (b.has(g)) hit += 1;
  return hit / a.size;
};
const rowText = (from, to) => novelLines.slice(Math.max(0, from - 1), Math.min(novelLines.length, to)).join('');
const sentences = (s) => s.split(/(?<=[。！？!?])/).map((x) => x.trim()).filter(Boolean);

let hits = 0;
for (const line of align.lines ?? []) {
  if (line.flag || line.speaker === 'narrator') continue;
  const text = line.raw ?? line.text ?? '';
  const from = line.novel?.fromRow;
  const to = line.novel?.toRow;
  if (!text || !from || !to) continue;
  const matched = grams(rowText(from, to));
  const before = grams(rowText(Math.max(1, from - 4), Math.max(1, from - 1)));
  const after = grams(rowText(to + 1, Math.min(novelLines.length, to + 4)));
  const parts = sentences(text);
  if (parts.length < 2) continue;
  for (const part of parts) {
    const g = grams(part);
    if (g.size < 3) continue;
    const m = overlap(g, matched);
    const b = overlap(g, before);
    const a = overlap(g, after);
    if (m < 0.5 && Math.max(b, a) >= minFlag) {
      hits += 1;
      console.log(`场${line.scene}#${line.index} [${line.speaker}] 混入片段（对齐行重合 ${m.toFixed(2)}，前文 ${b.toFixed(2)}，后文 ${a.toFixed(2)}）：${part}`);
      console.log(`    整句：${text}`);
      console.log(`    对齐原文 ${from}-${to}：${rowText(from, to).slice(0, 120)}`);
      break;
    }
  }
}
console.log(`共 ${hits} 句可疑。`);
