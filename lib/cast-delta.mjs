import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { boundedText, idPattern, loadJson, object, parseCast, saveJson } from './project.mjs';
import { writeScene } from './providers.mjs';
import { speakingRoles } from './voice-review.mjs';
import { alignProfile, genderLabel, genders } from './cast-gender.mjs';

const profiles = ['young_male', 'mature_male', 'young_female', 'mature_female', 'other'];

const deltaPrompt = [
  '你是广播剧的人物表管理员。根据本集剧本，给出全书人物表的补充建议。',
  'add：本集出现、但全书人物表里没有的人物。只收录确实存在的人物，不要收录旁白。',
  'update：全书人物表里已有、但姓名、类别、简介或别名需要修正的人物。沿用原有 ID，不要改名换 ID。每一项只写要改的字段，姓名和类别没变就省略；简介写稳定的人物设定，不要写「本集」剧情。',
  'voice_notes：每个出场角色的声线方向建议，一句话，写清音色质感、语速和情绪习惯，例如“温吞的少年音，语速偏慢，尾音发软”。每一项写成 {"id":"角色ID","direction":"一句话"}，direction 不超过 50 字。',
  '每个角色都要给 gender：male 或 female，按剧本和原文里的「他/她/男人/女人」判断，不要凭名字猜；无法判断才填 unknown。',
  '可用 profile：young_male、mature_male、young_female、mature_female、other。profile 必须与 gender 一致；性别或年龄不确定时选 other。',
  'ID 用英文小写字母、数字和下划线。简介不超过 200 字。',
  '只输出一个 JSON 对象：{"add":[],"update":[],"voice_notes":[]}。没有内容就给空数组。',
].join('\n');

function normalizeName(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, '');
}

function parsePerson(entry, label, partial = false) {
  object(entry, label);
  const id = boundedText(entry.id, label + '的 ID', 40);
  if (!idPattern.test(id) || id === 'narrator') throw new Error(label + '的 ID 无效：' + id);
  // 修订项允许只写要改的字段：姓名、类别缺省时沿用角色表里的原值。
  const named = typeof entry.name === 'string' && entry.name.trim();
  const name = partial && !named ? undefined : boundedText(entry.name, label + '的姓名', 80);
  const profile = entry.profile ?? (partial ? undefined : 'other');
  if (profile !== undefined && !profiles.includes(profile)) throw new Error(label + '的 profile 无效：' + id);
  const aliases = Array.isArray(entry.aliases)
    ? entry.aliases.slice(0, 25).map((alias) => boundedText(alias, label + '的别名', 100)) : [];
  const description = typeof entry.description === 'string' && entry.description.trim()
    ? boundedText(entry.description, label + '的简介', 650) : undefined;
  const gender = entry.gender === undefined || entry.gender === null || entry.gender === '' ? undefined : entry.gender;
  if (gender !== undefined && !genders.includes(gender)) throw new Error(label + '的性别无效：' + id);
  return { id, name, profile, gender, aliases, ...(description ? { description } : {}) };
}

export function parseDelta(value) {
  object(value, '人物表增量');
  const list = (raw) => (Array.isArray(raw) ? raw : []);
  const add = list(value.add).map((entry, index) => parsePerson(entry, '新增人物 ' + (index + 1)));
  const update = list(value.update).map((entry, index) => parsePerson(entry, '修订人物 ' + (index + 1), true));
  // 声线建议只是参考意见：模型常把字段写成 note / voice / suggestion，缺项或超长时丢弃这一条，不让整份增量失败。
  const voice_notes = list(value.voice_notes).flatMap((entry) => {
    if (!entry || typeof entry !== 'object') return [];
    const id = typeof entry.id === 'string' ? entry.id.trim().slice(0, 40) : '';
    const text = [entry.direction, entry.note, entry.voice, entry.suggestion, entry.text]
      .find((candidate) => typeof candidate === 'string' && candidate.trim());
    if (!id || !text) return [];
    return [{ id, direction: text.trim().slice(0, 200) }];
  });
  return { add, update, voice_notes };
}

// 一集剧本 → 一份人物表增量建议。只描述差异，不重写整张表。
export async function emitDelta({ episode, report, settings, log }) {
  const roles = speakingRoles(episode);
  const samples = [...roles].map(([id, { count, example }]) => {
    const lines = episode.scenes.flatMap((scene) => scene.events)
      .filter((event) => event.type === 'line' && event.speaker === id)
      .slice(0, 4).map((event) => event.text);
    return { id, lines: count, examples: lines, first: example };
  });
  const known = Object.fromEntries(Object.entries(report.cast).map(([id, person]) => [id, {
    name: person.name, profile: person.profile, aliases: person.aliases ?? [], description: person.description ?? '',
  }]));
  const messages = [
    { role: 'system', content: deltaPrompt },
    { role: 'user', content: JSON.stringify({ episode_title: episode.title, known_cast: known, episode_roles: samples }) },
  ];
  let reply;
  try {
    reply = await writeScene(settings, messages);
  } catch (failure) {
    throw new Error('人物表增量生成失败。' + failure.message, { cause: failure });
  }
  if (reply.error) throw new Error('人物表增量生成失败。' + reply.error);
  if (process.env.DRAMA_DEBUG_DELTA) console.error('DELTA RAW ' + JSON.stringify(reply));
  const delta = parseDelta(reply.scene);
  const rawNotes = Array.isArray(reply.scene?.voice_notes) ? reply.scene.voice_notes.length : 0;
  const dropped = rawNotes - delta.voice_notes.length;
  log('人物表增量：新增 ' + delta.add.length + ' 人，修订 ' + delta.update.length + ' 人，声线建议 ' + delta.voice_notes.length + ' 条。'
    + (dropped > 0 ? '另有 ' + dropped + ' 条声线建议缺 ID 或正文，已丢弃。' : ''));
  return delta;
}

// 汇总各集增量 → 制作项目的角色表。冲突只报告不擅自决定。
export async function mergeDeltas({ bookDir, project, log }) {
  const entries = await readdir(bookDir, { withFileTypes: true });
  const sources = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(bookDir, entry.name, 'cast-delta.json');
    const text = await readFile(file, 'utf8').catch(() => null);
    if (!text) continue;
    sources.push({ episode: entry.name, delta: parseDelta(JSON.parse(text)) });
  }
  if (!sources.length) throw new Error('没有找到任何 cast-delta.json，先为各集生成人物表增量。');

  const castPath = join(project, 'cast.json');
  const cast = await loadJson(castPath, {});
  const conflicts = [];
  const notes = {};
  const known = new Map();
  for (const [id, person] of Object.entries(cast)) {
    for (const alias of [person.name, ...(person.aliases ?? [])]) known.set(normalizeName(alias), id);
  }

  for (const { episode, delta } of sources) {
    for (const person of delta.add) {
      const owner = known.get(normalizeName(person.name));
      if (owner && owner !== person.id) {
        conflicts.push({ episode, kind: '同名不同 ID', detail: person.name + '：' + person.id + ' 与已有 ' + owner + ' 重名' });
        continue;
      }
      if (Object.hasOwn(cast, person.id)) {
        const previous = cast[person.id];
        if (previous.name !== person.name) {
          conflicts.push({ episode, kind: 'ID 已存在', detail: person.id + '：' + previous.name + ' vs ' + person.name });
        }
        continue;
      }
      cast[person.id] = {
        name: person.name, profile: alignProfile(person.profile, person.gender), gender: person.gender,
        aliases: person.aliases ?? [], ...(person.description ? { description: person.description } : {}),
      };
      known.set(normalizeName(person.name), person.id);
    }
    for (const person of delta.update) {
      if (!Object.hasOwn(cast, person.id)) {
        conflicts.push({ episode, kind: '修订对象缺失', detail: person.id + ' 不在角色表里' });
        continue;
      }
      const previous = cast[person.id];
      const clashing = Boolean(previous.description && person.description && previous.description !== person.description);
      if (clashing) {
        conflicts.push({ episode, kind: '简介不一致', detail: person.id + '：保留已有简介' });
      }
      cast[person.id] = {
        ...previous,
        name: person.name ?? previous.name,
        gender: person.gender ?? previous.gender,
        profile: alignProfile(person.profile ?? previous.profile, person.gender ?? previous.gender),
        aliases: [...new Set([...(previous.aliases ?? []), ...person.aliases])].slice(0, 25),
        ...(person.description && !clashing ? { description: person.description } : {}),
      };
    }
    for (const note of delta.voice_notes) notes[note.id] = note.direction;
  }

  const draft = parseCast(cast);
  await saveJson(castPath, draft);
  await saveJson(join(project, 'voice-directions.json'), notes);
  await writeFile(join(project, '人物表.md'), castMarkdown(draft, notes), 'utf8');

  // 角色类别或姓名变了，同步回各集剧本，保证渲染时用同一份角色表。
  const updated = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(bookDir, entry.name, 'episode.json');
    const raw = await loadJson(file, null);
    if (!raw?.cast) continue;
    let touched = false;
    const next = { ...raw, cast: { ...raw.cast } };
    for (const [id, person] of Object.entries(next.cast)) {
      if (!Object.hasOwn(draft, id)) continue;
      const target = draft[id];
      const merged = { ...person, name: target.name, profile: target.profile, gender: target.gender };
      if (target.aliases?.length) merged.aliases = target.aliases;
      if (target.description) merged.description = target.description;
      if (JSON.stringify(merged) !== JSON.stringify(person)) { next.cast[id] = merged; touched = true; }
    }
    if (touched) { await saveJson(file, next); updated.push(entry.name); }
  }

  log('已合并 ' + sources.length + ' 份增量，角色表共 ' + Object.keys(draft).length + ' 人。');
  if (updated.length) log('已同步角色表到：' + updated.join('、'));
  for (const conflict of conflicts) log('冲突 [' + conflict.kind + '] ' + conflict.episode + '：' + conflict.detail);
  return { conflicts, notes, cast: draft };
}

function cell(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
}

function castMarkdown(cast, notes) {
  const rows = Object.entries(cast).map(([id, person]) => [
    id, person.name, genderLabel(person.gender ?? 'unknown'), person.profile, person.aliases?.join('、') ?? '', person.description ?? '',
    notes[id] ?? '',
  ].map(cell).join(' | '));
  return [
    '# 人物表',
    '',
    '| ID | 姓名 | 性别 | 类别 | 别名 | 简介 | 声线方向 |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...rows.map((row) => '| ' + row + ' |'),
    '',
    '类别取值：young_male、mature_male、young_female、mature_female、other。',
  ].join('\n') + '\n';
}
