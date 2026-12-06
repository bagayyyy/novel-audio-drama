// 检查：给人物表补上性别后，是否会与已确认声线产生性别冲突（confirmedCast 会拒绝渲染）。
// 用法：node exp/check_gender_clash.mjs [书目录…] [--web 调研文件…]
// 不给书目录时，扫描 output/ 下所有含 制作项目/voice-approvals.json 的目录。
// 有冲突时退出码为 1，方便接进流水线。
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { genderConflict } from '../lib/cast-gender.mjs';

const args = process.argv.slice(2);
const books = [];
const webFiles = [];
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--web') {
    webFiles.push(args[i + 1]);
    i += 1;
  } else {
    books.push(args[i]);
  }
}

// 可选：网络调研结果（{ 角色ID: { gender: 'male' | 'female' | 'unknown', … } }），用于给人物表里没写 gender 的角色补线索。
const web = {};
for (const file of webFiles) {
  if (file && existsSync(file)) Object.assign(web, JSON.parse(readFileSync(file, 'utf8')));
}

if (!books.length && existsSync('output')) {
  for (const entry of readdirSync('output', { withFileTypes: true })) {
    if (entry.isDirectory() && existsSync(join('output', entry.name, '制作项目', 'voice-approvals.json'))) {
      books.push(join('output', entry.name));
    }
  }
}
if (!books.length) {
  console.log('没有找到任何书目录（需要 output/<书名>/制作项目/voice-approvals.json）。');
  process.exit(0);
}

let clashes = 0;
for (const book of books) {
  const castPath = join(book, '制作项目', 'cast.json');
  const recordPath = join(book, '制作项目', 'voice-approvals.json');
  if (!existsSync(castPath) || !existsSync(recordPath)) {
    console.log(`跳过 ${book}（缺少 cast.json 或 voice-approvals.json）`);
    continue;
  }
  const cast = JSON.parse(readFileSync(castPath, 'utf8'));
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  const system = [];
  let clash = 0;
  let missing = 0;
  for (const [id, role] of Object.entries(record.roles)) {
    const gender = cast[id]?.gender ?? web[id]?.gender ?? null;
    if (!gender) missing += 1;
    const conflict = genderConflict({ gender }, role.voice_id);
    if (conflict) {
      clash += 1;
      console.log(`  冲突 ${id} ${cast[id]?.name ?? ''}：gender=${gender}，voice=${role.voice_id} → ${conflict}`);
    }
    if (!/^(male|female)-/.test(role.voice_id)) system.push(`${id}=${role.voice_id}`);
  }
  clashes += clash;
  console.log(`===== ${book}：已确认 ${Object.keys(record.roles).length} 个，冲突 ${clash}，无性别线索 ${missing}`);
  console.log(`  系统音色（无 male-/female- 前缀，不参与冲突判定）：${system.join('，') || '无'}`);
}

process.exit(clashes ? 1 : 0);
