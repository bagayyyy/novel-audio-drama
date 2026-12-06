// 找出剧本里「说话人归属可疑」的句子：叙述句被分给了角色，或对白被分给了旁白。
// 判定依据是原文里「」内是对白、之外是叙述。
// 用法：node exp/find_misattributed.mjs <episode.json> <novel.txt> [novel2.txt ...] [--json 报告.json]
import fs from 'node:fs/promises';

const argv = process.argv.slice(2);
const jsonAt = argv.indexOf('--json');
const reportPath = jsonAt >= 0 ? argv[jsonAt + 1] : null;
const files = argv.filter((value, index) => !value.startsWith('--') && !(jsonAt >= 0 && index === jsonAt + 1));
const [episodePath, ...novelPaths] = files;
if (!episodePath || !novelPaths.length) {
  console.error('用法：node exp/find_misattributed.mjs <episode.json> <novel.txt> [...] [--json 报告.json]');
  process.exit(1);
}

const episode = JSON.parse(await fs.readFile(episodePath, 'utf8'));
const strip = (text) => text.replace(/[^\p{L}\p{N}]/gu, '');
const GRAM = 4;

function grams(text) {
  const set = new Set();
  for (let index = 0; index + GRAM <= text.length; index += 1) set.add(text.slice(index, index + GRAM));
  return set;
}

function splitNovel(text) {
  const narration = [];
  const dialogue = [];
  const pattern = /「([^」]*)」/g;
  let cursor = 0;
  let match;
  while ((match = pattern.exec(text))) {
    narration.push(text.slice(cursor, match.index));
    dialogue.push(match[1]);
    cursor = match.index + match[0].length;
  }
  narration.push(text.slice(cursor));
  return { narration: strip(narration.join('\n')), dialogue: strip(dialogue.join('\n')) };
}

const corpora = [];
for (const path of novelPaths) {
  const text = await fs.readFile(path, 'utf8');
  corpora.push({ path, ...splitNovel(text) });
}

function score(text, target) {
  if (!text) return { coverage: 0, at: -1 };
  if (target.includes(text)) return { coverage: 1, at: target.indexOf(text) };
  const set = grams(text);
  if (!set.size) return { coverage: 0, at: -1 };
  let hit = 0;
  let at = -1;
  for (const gram of set) {
    const found = target.indexOf(gram);
    if (found >= 0) {
      hit += 1;
      if (at < 0 || found < at) at = found;
    }
  }
  return { coverage: hit / set.size, at };
}

function best(text, key) {
  let top = { coverage: 0, at: -1, path: '' };
  for (const corpus of corpora) {
    const result = score(text, corpus[key]);
    if (result.coverage > top.coverage) top = { ...result, path: corpus.path };
  }
  return top;
}

function context(path, at) {
  if (at < 0) return '';
  const corpus = corpora.find((item) => item.path === path);
  if (!corpus) return '';
  const source = corpus.narration + '\u0000' + corpus.dialogue;
  return source.slice(Math.max(0, at - 24), at + 48);
}

const lines = [];
for (const [sceneIndex, scene] of (episode.scenes ?? []).entries()) {
  for (const [eventIndex, event] of (scene.events ?? []).entries()) {
    if (event.type !== 'line') continue;
    const text = strip(event.text ?? '');
    const narration = best(text, 'narration');
    const dialogue = best(text, 'dialogue');
    lines.push({
      scene: sceneIndex + 1,
      sceneTitle: scene.title,
      index: eventIndex,
      speaker: event.speaker,
      raw: event.text,
      text,
      narration,
      dialogue,
    });
  }
}

const suspects = [];
for (const line of lines) {
  const isNarrator = line.speaker === 'narrator';
  const narrationHeavy = line.narration.coverage >= 0.5 && line.dialogue.coverage <= 0.25;
  const dialogueHeavy = line.dialogue.coverage >= 0.5 && line.narration.coverage <= 0.25;
  if (!isNarrator && narrationHeavy) {
    suspects.push({ kind: '叙述被分给角色', ...line, snippet: context(line.narration.path, line.narration.at) });
  } else if (isNarrator && dialogueHeavy) {
    suspects.push({ kind: '对白被分给旁白', ...line, snippet: context(line.dialogue.path, line.dialogue.at) });
  }
}

const unmatched = lines.filter((line) => line.narration.coverage < 0.5 && line.dialogue.coverage < 0.5);
const bySpeaker = new Map();
for (const line of suspects) {
  const key = line.kind + ' / ' + line.speaker;
  bySpeaker.set(key, (bySpeaker.get(key) ?? 0) + 1);
}

console.log('剧本：' + episodePath);
console.log('原文：' + novelPaths.join(' | '));
console.log('台词总数 ' + lines.length + '，可疑 ' + suspects.length + '，两边都对不上 ' + unmatched.length);
console.log('按说话人：' + JSON.stringify(Object.fromEntries(bySpeaker)));
for (const item of suspects) {
  console.log(
    `- [${item.kind}] 场${item.scene}#${item.index} ${item.speaker} 叙述${item.narration.coverage.toFixed(2)} 对白${item.dialogue.coverage.toFixed(2)}：${item.raw}`
  );
}
if (reportPath) {
  await fs.writeFile(
    reportPath,
    JSON.stringify({ episode: episodePath, novels: novelPaths, total: lines.length, suspects, unmatched }, null, 2)
  );
  console.log('报告：' + reportPath);
}
