import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { readNovel, saveJson } from './project.mjs';

// 章标题识别：中文网文常见的“第 N 章/回/节/卷/篇/话/集”，加上序章、终章、番外和英文 Chapter。
const headingPattern = /^(?:第[0-9０-９一二三四五六七八九十百千两零〇]+[章回节卷篇话集]|序章|序言|楔子|终章|尾声|后记|番外|Chapter\s+[0-9IVXLC]+|CHAPTER\s+[0-9IVXLC]+)/;
const markdownPattern = /^#{1,4}\s+\S/;

// 原文到成品的经验折算：实测一本轻小说原文约 19 万字对应剧本约 8.8 万字（约 0.46 倍），
// 中文配音按 4.5 字/秒计。分集时长只用于预估，不代表最终成品长度；按自己的语速或改编比例调整这两个常量。
const scriptRatio = 0.46;
const charsPerSecond = 4.5;

export function estimateMinutes(chars) {
  return Math.round((chars * scriptRatio) / charsPerSecond / 60);
}

export function isHeading(line) {
  const text = line.trim();
  if (!text || text.length > 40) return false;
  return markdownPattern.test(text) || headingPattern.test(text);
}

// 把一份原文切成若干“章单元”。只认独立成行的标题：标题行前后至少有一个空行，
// 避免正文里“第一章的内容是……”这类句子被误判。
export function splitUnits(text, source = '') {
  const lines = text.split('\n');
  const units = [];
  let current = { title: '', lines: [] };
  const flush = () => {
    const body = current.lines.join('\n').trim();
    if (body) units.push({ title: current.title || source, text: body, source });
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const beforeBlank = index === 0 || !lines[index - 1].trim();
    if (beforeBlank && isHeading(line)) {
      flush();
      current = { title: line.trim(), lines: [line] };
      continue;
    }
    current.lines.push(line);
  }
  flush();
  if (!units.length) units.push({ title: source, text: text.trim(), source });
  return units;
}

// 超长章节按段落切开；段落本身还超长时按句号切。
export function splitLongUnit(unit, maxChars) {
  const pieces = [];
  let rest = unit.text;
  while (rest.length > maxChars) {
    const window = rest.slice(0, maxChars);
    const paragraph = window.lastIndexOf('\n\n');
    const punctuation = Math.max(window.lastIndexOf('。'), window.lastIndexOf('！'), window.lastIndexOf('？'));
    let at = paragraph > maxChars / 2 ? paragraph + 2 : punctuation > maxChars / 2 ? punctuation + 1 : -1;
    if (at <= 0) {
      const sentence = window.lastIndexOf('，');
      at = sentence > maxChars / 2 ? sentence + 1 : maxChars;
    }
    pieces.push({ ...unit, text: rest.slice(0, at).trim(), part: pieces.length + 1, total: 0 });
    rest = rest.slice(at).trimStart();
  }
  if (rest) pieces.push({ ...unit, text: rest.trim(), part: pieces.length + 1, total: 0 });
  for (const piece of pieces) piece.total = pieces.length;
  return pieces;
}

// 装箱：把章单元装进若干集，每集字数不超过上限；单章超限就先切开再装。
export function groupEpisodes(units, maxChars) {
  const episodes = [];
  let current = [];
  let size = 0;
  for (const unit of units) {
    if (unit.text.length > maxChars) {
      if (current.length) { episodes.push(current); current = []; size = 0; }
      const pieces = splitLongUnit(unit, maxChars);
      for (const piece of pieces) episodes.push([piece]);
      continue;
    }
    if (current.length && size + unit.text.length > maxChars) {
      episodes.push(current);
      current = [];
      size = 0;
    }
    current.push(unit);
    size += unit.text.length;
  }
  if (current.length) episodes.push(current);
  return episodes;
}

function episodeText(units) {
  return units.map((unit) => unit.text).join('\n\n').trim();
}

function manifestRows(episodes) {
  return episodes.map((units, index) => {
    const text = episodeText(units);
    const sources = [...new Set(units.map((unit) => unit.source))];
    const titles = units.map((unit) => unit.title);
    const continued = units.some((unit) => unit.part && unit.total > 1);
    return {
      episode: index + 1,
      file: String(index + 1).padStart(3, '0') + '.txt',
      chars: text.length,
      minutes: estimateMinutes(text.length),
      sources,
      titles,
      continued,
    };
  });
}

function manifestMarkdown(rows) {
  const lines = [
    '# 分集清单',
    '',
    '| 集 | 原文出处 | 字数 | 预估时长 |',
    '| ---: | --- | ---: | ---: |',
    ...rows.map((row) => {
      const origin = row.titles.map((title) => title.replace(/\|/g, '\\|')).join(' ／ ');
      return '| ' + row.episode + ' | ' + origin + ' | ' + row.chars + ' | 约 ' + row.minutes + ' 分钟 |';
    }),
    '',
    '预估时长按原文折算 0.46 倍成剧本语速 4.5 字/秒计算，仅供排期参考。',
  ];
  return lines.join('\n') + '\n';
}

// 原文目录或单个原文文件 → 分集源文件 + 分集清单。
export async function splitNovel({ input, out, maxChars, force, log }) {
  const chapters = await readNovel(input);
  const units = [];
  for (const chapter of chapters) {
    const source = basename(chapter.file);
    units.push(...splitUnits(chapter.text, source));
  }
  const episodes = groupEpisodes(units, maxChars);
  if (!episodes.length) throw new Error('没有可分集的原文。');
  const rows = manifestRows(episodes);

  await mkdir(out, { recursive: true });
  const existing = await readdir(out).catch(() => []);
  const clash = existing.filter((name) => /^\d{3}\.txt$/.test(name));
  if (clash.length && !force) {
    throw new Error('输出目录已有分集文件（' + clash[0] + ' 等 ' + clash.length + ' 个）。请清空或加 --force 覆盖。');
  }
  for (const row of rows) {
    const unitsOfEpisode = episodes[row.episode - 1];
    await writeFile(join(out, row.file), episodeText(unitsOfEpisode) + '\n', 'utf8');
  }
  await saveJson(join(out, '分集清单.json'), { max_chars: maxChars, episodes: rows });
  await writeFile(join(out, '分集清单.md'), manifestMarkdown(rows), 'utf8');
  log('已切分 ' + rows.length + ' 集，合计 ' + rows.reduce((sum, row) => sum + row.chars, 0) + ' 字。');
  log('分集清单 ' + join(out, '分集清单.md'));
  return rows;
}
