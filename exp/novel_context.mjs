// 为可疑台词打印原文上下文，人工判断正确的说话人。
// 用法：node exp/novel_context.mjs <报告.json> <种类关键字> <novel.txt> [novel2.txt ...] [--radius 4]
import fs from 'node:fs/promises';

const argv = process.argv.slice(2);
const radiusAt = argv.indexOf('--radius');
const radius = radiusAt >= 0 ? Number(argv[radiusAt + 1]) : 4;
const files = argv.filter((value, index) => !value.startsWith('--') && index !== radiusAt + 1);
const [reportPath, kind, ...novelPaths] = files;
if (!reportPath || !kind || !novelPaths.length) {
  console.error('用法：node exp/novel_context.mjs <报告.json> <种类关键字> <novel.txt> [...] [--radius 4]');
  process.exit(1);
}

const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
const strip = (text) => text.replace(/[^\p{L}\p{N}]/gu, '');
const novels = [];
for (const path of novelPaths) {
  const raw = await fs.readFile(path, 'utf8');
  novels.push({ path, raw, lines: raw.split(/\r?\n/), stripped: raw.split(/\r?\n/).map(strip) });
}

function locate(query) {
  const needle = strip(query);
  for (let size = Math.min(12, needle.length); size >= 5; size -= 1) {
    const head = needle.slice(0, size);
    for (const novel of novels) {
      for (const [index, line] of novel.stripped.entries()) {
        if (line.includes(head)) return { novel, index };
      }
    }
  }
  return null;
}

for (const item of report.suspects ?? []) {
  if (!item.kind.includes(kind)) continue;
  const hit = locate(item.raw);
  console.log('==================================================');
  console.log(`[${item.kind}] 场${item.scene}#${item.index} 现为 ${item.speaker}：${item.raw}`);
  if (!hit) {
    console.log('  （原文里找不到对应位置）');
    continue;
  }
  console.log(`  原文 ${hit.novel.path}:${hit.index + 1}`);
  for (let offset = -radius; offset <= radius; offset += 1) {
    const at = hit.index + offset;
    if (at < 0 || at >= hit.novel.lines.length) continue;
    const mark = offset === 0 ? '>>' : '  ';
    console.log(`  ${mark} ${String(at + 1).padStart(5)} | ${hit.novel.lines[at]}`);
  }
}
