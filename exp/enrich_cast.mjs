// 用网络调研结果补全人物表：性别（male/female）与简介。
// 只读人物表元数据，不动台词、声线确认记录和音频。
// 用法：node exp/enrich_cast.mjs [--book 书名] [--refresh-description] [--force-gender] [--write]
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { loadJson, saveJson } from '../lib/project.mjs';
import { alignProfile } from '../lib/cast-gender.mjs';

const args = process.argv.slice(2);
const flag = (name) => args.includes('--' + name);
const option = (name) => {
  const index = args.indexOf('--' + name);
  return index >= 0 ? args[index + 1] : null;
};
const write = flag('write');
const refresh = flag('refresh-description');
const forceGender = flag('force-gender');
const alignProfiles = flag('align-profile');
const only = option('book');

const web = {};
for (const file of ['output/cast-web-main.json', 'output/cast-web-support.json']) {
  if (!existsSync(file)) {
    console.log('缺少调研文件 ' + file);
    continue;
  }
  Object.assign(web, await loadJson(file));
}
console.log('调研条目 ' + Object.keys(web).length + ' 个');

const books = readdirSync('output', { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join('output', entry.name, '制作项目', 'cast.json')))
  .map((entry) => entry.name)
  .filter((name) => !only || name === only);

for (const book of books) {
  const base = join('output', book);
  const targets = [
    { path: join(base, '制作项目', 'cast.json'), pick: (json) => json },
    { path: join(base, '制作项目', 'novel.json'), pick: (json) => json?.report?.cast },
  ];
  for (const seed of ['cast-建议.json', 'cast-种子.json']) {
    if (existsSync(join(base, seed))) targets.push({ path: join(base, seed), pick: (json) => json });
  }
  for (const entry of readdirSync(base, { withFileTypes: true })) {
    const episode = join(base, entry.name, 'episode.json');
    if (entry.isDirectory() && existsSync(episode)) targets.push({ path: episode, pick: (json) => json?.cast });
  }

  const summary = { genderNew: new Map(), genderConflict: new Map(), profile: new Map(), descNew: new Map(), descStale: new Map(), uncovered: new Map() };
  const seen = new Set();
  const bookIds = new Set();
  let changedFiles = 0;

  for (const target of targets) {
    const json = await loadJson(target.path);
    const cast = target.pick(json);
    if (!cast || typeof cast !== 'object') continue;
    let touched = false;
    for (const [id, person] of Object.entries(cast)) {
      if (!person || typeof person !== 'object') continue;
      bookIds.add(id);
      const note = (bucket, text) => {
        if (!seen.has(id + bucket)) summary[bucket].set(id, text);
      };
      const found = web[id];
      if (!found) {
        note('uncovered', person.name ?? id);
        continue;
      }
      const gender = found.gender === 'male' || found.gender === 'female' ? found.gender : null;
      if (gender) {
        if (!person.gender || person.gender === 'unknown') {
          person.gender = gender;
          touched = true;
          note('genderNew', (person.name ?? id) + ' → ' + gender);
        } else if (person.gender !== gender) {
          note('genderConflict', (person.name ?? id) + '：本地 ' + person.gender + '，调研 ' + gender);
          if (forceGender) {
            person.gender = gender;
            touched = true;
          }
        }
        const aligned = alignProfile(person.profile, person.gender);
        if (alignProfiles && aligned && aligned !== person.profile) {
          note('profile', (person.name ?? id) + '：' + person.profile + ' → ' + aligned);
          person.profile = aligned;
          touched = true;
        } else if (aligned && aligned !== person.profile) {
          note('profile', (person.name ?? id) + '：' + person.profile + ' 可对齐为 ' + aligned + '（加 --align-profile 生效）');
        }
      }
      const description = typeof found.description === 'string' ? found.description.trim() : '';
      if (description) {
        const local = typeof person.description === 'string' ? person.description.trim() : '';
        if (!local) {
          person.description = description;
          touched = true;
          note('descNew', (person.name ?? id) + '（' + description.length + ' 字）');
        } else if (local !== description) {
          note('descStale', (person.name ?? id) + '：本地 ' + local.length + ' 字 / 调研 ' + description.length + ' 字');
          if (refresh) {
            person.description = description;
            touched = true;
          }
        }
      }
    }
    for (const bucket of Object.keys(summary)) for (const id of summary[bucket].keys()) seen.add(id + bucket);
    if (touched && write) {
      const backup = target.path.replace(/\.json$/, '.before-enrich.json');
      if (!existsSync(backup)) await saveJson(backup, await loadJson(target.path));
      await saveJson(target.path, json);
      changedFiles += 1;
    }
  }

  const dump = (title, map) => {
    console.log('--- ' + title + '（' + map.size + '）');
    for (const text of map.values()) console.log('  ' + text);
  };
  console.log('===== ' + book + '：目标文件 ' + targets.length + ' 个' + (write ? '，已写入 ' + changedFiles + ' 个' : '，试跑未写入'));
  dump('新增性别', summary.genderNew);
  dump('性别冲突' + (forceGender ? '（已强制覆盖）' : '（未覆盖，需人工确认）'), summary.genderConflict);
  dump('类别对齐', summary.profile);
  dump('补全简介', summary.descNew);
  dump('简介与调研不同' + (refresh ? '（已刷新）' : '（保留本地，加 --refresh-description 可刷新）'), summary.descStale);
  dump('调研未覆盖', summary.uncovered);
  const extra = Object.keys(web).filter((id) => !bookIds.has(id));
  console.log('--- 调研有但本书没有（' + extra.length + '）');
  for (const id of extra) console.log('  ' + id + ' ' + (web[id].name ?? ''));
}
