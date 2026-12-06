import { join } from 'node:path';
import { boundedText, deliveryProfiles, emotions, fingerprint, loadJson, object, parseCast, resolveVoice, saveJson, writeAtomic } from './project.mjs';
import { displayText } from './providers.mjs';
import { genderConflict, genderLabel } from './cast-gender.mjs';

export function speakingRoles(episode) {
  const roles = new Map();
  for (const scene of episode.scenes) {
    for (const line of scene.events) {
      if (line.type !== 'line') continue;
      if (!roles.has(line.speaker)) roles.set(line.speaker, { count: 0, example: line.text });
      roles.get(line.speaker).count += 1;
    }
  }
  return roles;
}

export async function loadApprovals(project, book, speech) {
  const record = await loadJson(join(project, 'voice-approvals.json'), null);
  if (!record) return { version: 1, book, model: speech?.model, base: speech?.base, roles: Object.create(null) };
  if (record.version !== 1 || record.book !== book) throw new Error('声线确认记录与制作项目不匹配。');
  if (speech && (record.model !== speech.model || record.base !== speech.base)) {
    throw new Error('声线绑定在 ' + record.model + ' 和原平台地区。可用 approve-voice --rebind 迁移并逐个复核。');
  }
  object(record.roles, '已确认声线');
  if (record.pending) object(record.pending, '待复核声线');
  if (record.history !== undefined && !Array.isArray(record.history)) throw new Error('声线历史应为数组。');
  if (record.gender_overrides !== undefined) object(record.gender_overrides, '性别覆盖记录');
  return record;
}

export async function approveVoice(project, book, id, values, speech, gender) {
  const record = await loadApprovals(project, book, values.rebind ? undefined : speech);
  let changed = false;
  if (values.rebind && (record.model !== speech.model || record.base !== speech.base)) {
    if (Object.keys(record.roles).length) {
      record.history ??= [];
      record.history.push({ at: new Date().toISOString(), model: record.model, base: record.base, roles: record.roles });
      record.pending = { ...record.pending, ...record.roles };
    }
    Object.assign(record, { model: speech.model, base: speech.base, roles: Object.create(null) });
    changed = true;
  }
  if (!id) {
    if (changed) await saveJson(join(project, 'voice-approvals.json'), record);
    return record;
  }
  const voiceId = boundedText(values.voice_id, '音色 ID', 256);
  const systemMale = /^male-/i.test(voiceId);
  if (id === 'narrator' && (/^female-/i.test(voiceId) || (!systemMale && !values.male))) {
    throw new Error('旁白使用男声。自定义男声需在确认后加 --male-voice。');
  }
  const conflict = genderConflict({ gender }, voiceId);
  if (conflict && !values.allowGenderMismatch) {
    throw new Error('角色性别为' + genderLabel(gender) + '，音色 ' + voiceId + ' 却是' + genderLabel(conflict)
      + '声。确认无误请加 --allow-gender-mismatch。');
  }
  if (values.delivery !== undefined && !Object.hasOwn(deliveryProfiles, values.delivery)) {
    throw new Error('演绎风格无效。可选：' + Object.keys(deliveryProfiles).join('、') + '。');
  }
  if (values.emotion !== undefined && !emotions.includes(values.emotion)) {
    throw new Error('情绪无效。可选：' + emotions.join('、') + '。');
  }
  const previous = Object.hasOwn(record.roles, id) ? record.roles[id] : null;
  const candidate = record.pending && Object.hasOwn(record.pending, id) ? record.pending[id] : null;
  const { speed, pitch, delivery, emotion } = { ...candidate, ...previous };
  const cast = parseCast({ [id]: {
    name: id, voice_id: voiceId, speed: values.speed ?? speed, pitch: values.pitch ?? pitch,
    delivery: values.delivery ?? delivery, emotion: values.emotion ?? emotion,
  } });
  const voice = resolveVoice(cast, id);
  if (!previous || fingerprint(previous) !== fingerprint(voice)) {
    if (previous) {
      record.history ??= [];
      record.history.push({ at: new Date().toISOString(), model: record.model, base: record.base, roles: { [id]: previous } });
    }
    record.roles[id] = voice;
    changed = true;
  }
  if (candidate) {
    delete record.pending[id];
    changed = true;
  }
  if (conflict) {
    record.gender_overrides ??= {};
    record.gender_overrides[id] = { gender, voice_gender: conflict, at: new Date().toISOString() };
    changed = true;
  } else if (record.gender_overrides && Object.hasOwn(record.gender_overrides, id)) {
    delete record.gender_overrides[id];
    changed = true;
  }
  if (changed) await saveJson(join(project, 'voice-approvals.json'), record);
  return record;
}

export function confirmedCast(episode, record) {
  const missing = [...speakingRoles(episode).keys()].filter((id) => !Object.hasOwn(record.roles, id));
  if (missing.length) throw new Error('本集还有未确认声线的出场角色：' + missing.map((id) => episode.cast[id].name + '（' + id + '）').join('、'));
  const clashes = [...speakingRoles(episode).keys()].filter((id) => {
    const voice = record.roles[id]?.voice_id;
    return voice && genderConflict(episode.cast[id], voice) && !record.gender_overrides?.[id];
  });
  if (clashes.length) {
    throw new Error('以下角色的已确认声线与性别不符，请重新确认声线：' + clashes.map((id) => {
      const hint = genderConflict(episode.cast[id], record.roles[id].voice_id);
      return episode.cast[id].name + '（' + id + '，' + genderLabel(episode.cast[id].gender) + '，音色 '
        + record.roles[id].voice_id + ' 为' + genderLabel(hint) + '声）';
    }).join('、'));
  }
  return Object.fromEntries(Object.entries(episode.cast).map(([id, person]) => [
    id, { ...person, ...(Object.hasOwn(record.roles, id) ? record.roles[id] : {}) },
  ]));
}

const cell = (value) => String(value).replace(/[\r\n]+/g, ' ').replace(/\|/g, '\\|');
export async function writeReview(out, episode, report, approvals, rendered = new Map()) {
  const pending = [];
  const confirmed = [];
  for (const [id, { count, example }] of speakingRoles(episode)) {
    const person = episode.cast[id];
    const bio = Object.hasOwn(report.cast, id) ? report.cast[id] : null;
    const approved = Object.hasOwn(approvals.roles, id) ? approvals.roles[id] : null;
    const candidate = approvals.pending && Object.hasOwn(approvals.pending, id) ? approvals.pending[id] : null;
    const direction = id === 'narrator' ? '男声，平静克制' : bio?.description ?? '';
    const voice = approved?.voice_id ?? (candidate ? candidate.voice_id + '（更换模型后待复核）' : person.voice_id)
      ?? (id === 'narrator' ? 'male-qn-jingying（候选）' : '待指定');
    const gender = id === 'narrator' ? '男' : genderLabel(person.gender ?? bio?.gender ?? 'unknown');
    const row = [person.name, id, gender, count, person.aliases?.join('、') ?? bio?.aliases?.join('、') ?? '',
      direction, displayText(example), voice, rendered.get(id) ?? '—'].map(cell).join(' | ');
    (approved ? confirmed : pending).push('| ' + row + ' |');
  }
  const table = (rows, empty) => rows.length ? [
    '| 角色 | ID | 性别 | 台词数 | 别名 | 声线方向 | 示例台词 | 确认或候选音色 | 实际渲染音色 |',
    '| --- | --- | --- | ---: | --- | --- | --- | --- | --- |', ...rows,
  ].join('\n') : empty;
  const review = [
    '# ' + cell(episode.title) + ' · 声线确认',
    '## 待确认的出场角色', table(pending, '本集出场角色均已确认。'),
    '## 沿用已确认声线的角色', table(confirmed, '本集暂无。'),
  ];
  const script = ['# ' + cell(episode.title)];
  for (const [index, scene] of episode.scenes.entries()) {
    script.push('## ' + (index + 1) + '. ' + cell(scene.title));
    script.push(scene.events.map((event) => event.type === 'line'
      ? '**' + cell(episode.cast[event.speaker].name) + '**　' + cell(displayText(event.text))
      : '_音效 ' + event.id + '_').join('\n\n'));
  }
  await writeAtomic(join(out, 'script.md'), script.join('\n\n') + '\n');
  await writeAtomic(join(out, 'voice-review.md'), review.join('\n\n') + '\n');
  return pending.length;
}
