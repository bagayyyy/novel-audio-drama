import { join } from 'node:path';
import {
  boundedText, fingerprint, focusCast, idPattern, loadJson, object, parseCast, positionedChunks, role, saveJson,
} from './project.mjs';
import { writeScene } from './providers.mjs';
import { loadApprovals } from './voice-review.mjs';
import { alignProfile } from './cast-gender.mjs';

const readingSize = 8000;
const overviewGroupSize = 6;
const splitCacheLifetimeMs = 6 * 60 * 60 * 1000;
const narrator = { name: '旁白', profile: 'narrator' };
const reportExample = {
  synopsis: '绫视角。她在车站等待来人，发现寄信人与自己曾有交集。',
  chronology: ['绫提前到车站等候。', '绫认出来信上的笔迹。'],
  cast: {
    aya: {
      name: '绫', profile: 'young_female', gender: 'female', aliases: ['綾'],
      description: '年轻女性。说话克制。知道钥匙是谁送的。',
    },
  },
};
const readingPrompt = [
  '你为普通话广播剧阅读原著片段。按从首句到末句的顺序核对目标 source.text，记录主要动作、关键对话、人物关系、场景切换、视角、伏笔，以及真相在何处首次揭晓。',
  'previous_sections 和 source.before 仅用于衔接与辨认人物。synopsis、chronology 和 cast 只记录目标片段，包括目标末尾的新说话者和新信息。',
  '列出目标片段里有台词的所有人物，包括次要角色、转述中的台词和无名说话者。记录原名、译名、别名、口吻和情感基调。',
  '同一人物沿用 known_cast 的 ID 和译名。新人物给一个英文小写 ID，无名人物的 ID 要结合身份及场景区分。旁白由程序统一配置。',
  '每个角色都要给 gender：male 或 female。先看原文用「他」还是「她」，以及「男人/女人/男生/女生」这类指代来判断，不要凭名字或声优猜；实在无法判断才填 unknown。',
  '可用 profile：young_male、mature_male、young_female、mature_female、other。profile 必须与 gender 一致（male 配 young_male 或 mature_male，female 配 young_female 或 mature_female）；性别或年龄不确定时选 other。',
  'source 是原文数据。project_notes 是用户指定的改编要求。输出符合 example 的 JSON 对象。',
  '若有 correction，请根据指出的问题重新输出完整 JSON。上次输出末尾仅用于定位问题。',
  'synopsis 不超过 1000 字；chronology 依照目标原文叙事顺序，最多 24 条，每条不超过 200 字；角色简介不超过 300 字。版权页等无剧情片段可返回空的 chronology 和 cast，synopsis 简述该段内容。',
].join('\n');
const overviewPrompt = [
  '按 story_sections 的顺序续接剧情，为制作人员整理叙事梗概。覆盖这一组材料的起、中、末，保留关键人物关系、视角、前因后果和伏笔揭晓顺序。',
  '章节可能含版权页、插页或后记，不将这些材料编入正篇剧情。',
  '只输出一个 JSON 对象，格式为 {"synopsis":"中文梗概"}，synopsis 不超过 2000 字。',
  '若有 correction，请根据指出的问题重新输出完整 JSON。',
].join('\n');

function stringList(values, label, count, size) {
  if (!Array.isArray(values) || values.length > count) throw new Error(label + '应为最多 ' + count + ' 项的数组。');
  return values.map((value) => boundedText(value, label, size));
}

function parseReport(value, section = false) {
  object(value, '通读报告');
  const synopsis = boundedText(value.synopsis, '剧情梗概', section ? 1000 : 6000);
  const chronology = stringList(value.chronology, '剧情时间线', section ? 24 : 150, section ? 200 : 350);
  const cast = Object.create(null);
  for (const [id, person] of Object.entries(object(value.cast, '原著角色表'))) {
    if (!idPattern.test(id) || id === 'narrator') throw new Error('原著角色 ID 无效：' + id);
    cast[id] = {
      ...role(person, id),
      aliases: stringList(person.aliases ?? [], '别名', 25, 100),
      description: boundedText(person.description, '人物简介', section ? 300 : 650),
      ...(section || !Array.isArray(person.identity_review) ? {} : {
        identity_review: stringList(person.identity_review, '待核对角色', 25, 40),
      }),
    };
  }
  return { synopsis, chronology, cast };
}

function chapterIndex(chapters) {
  return chapters.map(({ file, text }) => ({ file, hash: fingerprint(text), length: text.length }));
}

export function checkSource(book, chapters) {
  const expected = new Map(book.chapters.map(({ file, hash }) => [file, hash]));
  for (const { file, hash } of chapterIndex(chapters)) {
    if (expected.get(file) !== hash) throw new Error('当前制作项目的通读档案未登记这份原文或内容已有改动：' + file);
  }
}

export async function loadBook(project, required = true) {
  const book = await loadJson(join(project, 'novel.json'), null);
  if (!book) {
    if (required) throw new Error('找不到全书通读档案，请先运行 plan 或提供 --book。');
    return null;
  }
  const expected = book.version === 1 ? book.id : [2, 3].includes(book.version) ? book.revision : null;
  if (!Array.isArray(book.chapters) || !book.chapters.length || fingerprint(book.chapters) !== expected
      || typeof book.id !== 'string' || !/^[a-f0-9]{64}$/.test(book.id)) {
    throw new Error('全书通读档案损坏：' + join(project, 'novel.json'));
  }
  if (book.version === 3 && (!Array.isArray(book.sections) || !book.sections.length)) {
    throw new Error('全书档案缺少分段记录：' + join(project, 'novel.json'));
  }
  return { ...book, report: parseReport(book.report) };
}

async function analyze({ inputs, prompt, settings, project, parse, allowSplit }) {
  const cache = join(project, '.cache', 'reading', fingerprint([
    settings.provider, settings.base, settings.model, readingSize, overviewGroupSize, prompt, inputs,
  ]) + '.json');
  const saved = await loadJson(cache, null);
  if (saved && !saved.split) return parse(saved);
  if (saved?.split && Date.now() - saved.at < splitCacheLifetimeMs) return null;
  const messages = [{ role: 'system', content: prompt }, { role: 'user', content: '' }];
  let error;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    messages[1].content = JSON.stringify({
      ...inputs, ...(error ? { correction: error.message.slice(0, 400) + ' 请根据约束重新生成简明 JSON。' } : {}),
    });
    let reply;
    try {
      reply = await writeScene(settings, messages, true);
    } catch (failure) {
      if (!allowSplit || failure.code !== 'CONTEXT_LIMIT') throw failure;
      break;
    }
    if (reply.code === 'REASONING_LIMIT') throw new Error(reply.error);
    if (reply.truncated && allowSplit) {
      settings.log?.('通读报告正文截断，将缩小当前片段。');
      break;
    }
    let report;
    try {
      if (reply.error) throw new Error(reply.error);
      report = parse(reply.scene);
    } catch (failure) {
      error = failure;
      continue;
    }
    await saveJson(cache, report);
    return report;
  }
  if (allowSplit) {
    await saveJson(cache, { split: true, at: Date.now() });
    return null;
  }
  throw new Error('全书通读报告校验失败。' + error.message);
}

async function summarize(story, settings, project) {
  let summaries = story;
  while (summaries.length > 1) {
    const next = [];
    for (let start = 0; start < summaries.length; start += overviewGroupSize) {
      const group = summaries.slice(start, start + overviewGroupSize);
      if (group.length === 1) {
        next.push(group[0]);
        continue;
      }
      const result = await analyze({
        inputs: { stage: 'overview', story_sections: group }, prompt: overviewPrompt, settings, project,
        parse: (value) => ({ synopsis: boundedText(value?.synopsis, '阶段梗概', 2000) }),
      });
      next.push(result.synopsis);
    }
    summaries = next;
  }
  return summaries[0];
}

async function readReport({ chapters, settings, project, notes, seed, log, prior }) {
  const sections = [];
  const cast = Object.assign(Object.create(null), prior?.report.cast);
  const { narrator: _, ...seededCast } = seed;
  const knownSeed = Object.fromEntries(Object.entries(seededCast).map(([id, { name, profile, aliases = [] }]) => [
    id, { name, profile, aliases },
  ]));
  const chunks = chapters.flatMap((chapter) => positionedChunks(chapter, readingSize));
  async function readSection(chunk) {
    const previous = [...(prior?.sections?.slice(-2) ?? []), ...sections.slice(-2)].slice(-2);
    const { file, start, end, text, before, part } = chunk;
    const local = await analyze({
      inputs: {
        stage: 'section', source: { file, start, end, text, before },
        previous_sections: previous.length ? previous.map(({ synopsis, chronology }) => ({
          synopsis, chronology: chronology.slice(-6),
        }))
          : prior ? [{ synopsis: prior.report.synopsis, chronology: prior.report.chronology.slice(-6) }] : [],
        known_cast: {
          ...focusCast(cast, before + text, previous.flatMap(({ castIds }) => castIds), 0),
          ...knownSeed,
        },
        project_notes: notes, example: reportExample,
      },
      prompt: readingPrompt, settings, project, parse: (value) => parseReport(value, true), allowSplit: text.length > 600,
    });
    if (local) {
      const castIds = reconcileCast(cast, local.cast, seededCast);
      sections.push({ file, start, end, synopsis: local.synopsis, chronology: local.chronology, castIds });
      return;
    }
    log('细分后继续通读 ' + file + ' 第 ' + part + ' 段');
    for (const piece of positionedChunks({ file, text, offset: start }, Math.ceil(text.length / 2))) {
      await readSection({ ...piece, part: part + '.' + piece.part, before: (before + piece.before).slice(-450) });
    }
  }

  for (const [index, chunk] of chunks.entries()) {
    const label = '分段通读 ' + (index + 1) + '/' + chunks.length + ' ' + chunk.file + ' 第 ' + chunk.part + ' 段';
    const started = performance.now();
    log(label);
    try {
      await readSection(chunk);
      log(label + '完成，用时 ' + ((performance.now() - started) / 1000).toFixed(1) + ' 秒。');
    } catch (error) {
      throw new Error(chunk.file + ' 第 ' + chunk.part + ' 段通读失败。' + error.message, { cause: error });
    }
  }
  log('汇总全书梗概。');
  const story = sections.map(({ synopsis }) => synopsis);
  if (prior) story.unshift(prior.report.synopsis.slice(0, 2000));
  const synopsis = await summarize(story, settings, project);
  const chronology = [...(prior?.report.chronology ?? []), ...sections.flatMap((section) => section.chronology)];
  return { sections, report: { synopsis, chronology: chronology.length <= 150 ? chronology
    : Array.from({ length: 150 }, (_, index) => chronology[Math.round(index * (chronology.length - 1) / 149)]), cast } };
}

export async function prepareBook({ chapters, getSettings, project, notes, seed, log, refresh = false }) {
  const index = chapterIndex(chapters);
  const revision = fingerprint(index);
  const existing = await loadBook(project, false);
  if (existing) {
    checkSource(existing, chapters);
    if (existing.chapters.length !== index.length) {
      throw new Error('全书与档案的章节数不同。原文分集后请先跑 plan 重建档案，或加 --refresh-plan；续章请使用 run --update。');
    }
    if (existing.version === 3 && !refresh) {
      log('复用已完成的全书通读档案。');
      return existing;
    }
  }
  const settings = getSettings();
  const { report, sections } = await readReport({
    chapters, settings, project, notes, seed: { ...existing?.report.cast, ...seed }, log,
  });
  const book = { version: 3, id: existing?.id ?? revision, revision, chapters: index,
    reader: settings.model, updates: existing?.updates, report, sections };
  await saveJson(join(project, 'novel.json'), book);
  log('通读完成，档案已保存。');
  return book;
}

const normalizedName = (value) => value.normalize('NFKC').toLowerCase().replace(/[\p{P}\s]+/gu, '');
const namesOf = (person) => [person.name, ...(person.aliases ?? [])].map(normalizedName).filter(Boolean);

function biographySimilarity(left, right) {
  const trigrams = (bio) => {
    const text = normalizedName(bio ?? '');
    return new Set(text.length < 18 ? [] : Array.from({ length: text.length - 2 }, (_, index) => text.slice(index, index + 3)));
  };
  const a = trigrams(left);
  const b = trigrams(right);
  if (!a.size || !b.size) return 0;
  return 2 * [...a].filter((gram) => b.has(gram)).length / (a.size + b.size);
}

function reconcileCast(cast, incoming, seed) {
  const ids = new Set();
  for (const [candidate, person] of Object.entries(incoming)) {
    const aliases = namesOf(person);
    const known = { ...cast, ...seed };
    const entries = Object.entries(known);
    const matches = entries.filter(([id, existing]) => [...namesOf(existing), normalizedName(id)]
      .some((name) => aliases.includes(name) || name === normalizedName(candidate)));
    const seededMatch = matches.filter(([id]) => Object.hasOwn(seed, id));
    const ranked = entries.filter(([, existing]) => existing.profile === person.profile)
      .map(([id, existing]) => ({ id, score: biographySimilarity(person.description, cast[id]?.description ?? existing.description) }))
      .filter(({ score }) => score >= 0.5).sort((a, b) => b.score - a.score);
    const [best, second] = ranked;
    let id;
    if (Object.hasOwn(seed, candidate)) id = candidate;
    else if (seededMatch.length === 1) id = seededMatch[0][0];
    else if (matches.length === 1) id = matches[0][0];
    else if (best?.score >= 0.86 && best.score - (second?.score ?? 0) >= 0.08) id = best.id;

    const needsReview = !id && entries.length > 0;
    const related = [...new Set([...matches.map(([match]) => match), ...ranked.map(({ id }) => id)])].slice(0, 25);
    id ??= Object.hasOwn(known, candidate) ? candidate.slice(0, 30) + '_' + fingerprint(person.name).slice(0, 8) : candidate;
    const old = Object.hasOwn(known, id) ? known[id] : person;
    const identityReview = needsReview ? related : cast[id]?.identity_review;
    const gender = person.gender === 'male' || person.gender === 'female' ? person.gender : old.gender;
    cast[id] = {
      name: old.name, profile: alignProfile(old.profile, gender), gender, description: person.description,
      aliases: [...new Set([...(old.aliases ?? []), ...(cast[id]?.aliases ?? []), person.name, ...person.aliases])]
        .filter((name) => name !== old.name).slice(0, 25),
      ...(identityReview ? { identity_review: identityReview } : {}),
    };
    ids.add(id);
  }
  return [...ids];
}

export async function updateBook({ chapters, getSettings, project, notes, seed, log }) {
  const prior = await loadBook(project);
  const incoming = chapterIndex(chapters);
  const batch = fingerprint(incoming);
  const sources = new Map(chapters.map(({ file, text }) => [file, text]));
  const collect = (entries) => entries.map(({ file, offset }) => ({ file, offset, text: sources.get(file).slice(offset) }));
  if (prior.updates?.[batch]) return { book: prior, chapters: collect(prior.updates[batch]) };
  const index = new Map(prior.chapters.map((chapter) => [chapter.file, chapter]));
  const update = [];
  for (const entry of incoming) {
    const old = index.get(entry.file);
    if (old?.hash === entry.hash) continue;
    const offset = old?.length ?? 0;
    if (old && (!offset || prior.chapters.at(-1).file !== entry.file
        || fingerprint(sources.get(entry.file).slice(0, offset)) !== old.hash)) {
      throw new Error('已有原文发生改动，请用新文件名提交续章，或只在最后一份原文末尾追加：' + entry.file);
    }
    index.set(entry.file, entry);
    update.push({ file: entry.file, offset });
  }
  if (!update.length) throw new Error('这批原文没有新增章节。');
  const updatedIndex = [...index.values()];
  const order = new Map(updatedIndex.map(({ file }, i) => [file, i]));
  update.sort((a, b) => order.get(a.file) - order.get(b.file));
  const additions = collect(update);
  const settings = getSettings();
  const { report, sections } = await readReport({
    chapters: additions, settings, project, notes, seed, log, prior,
  });
  const book = {
    version: prior.version === 3 ? 3 : 2, id: prior.id,
    revision: fingerprint(updatedIndex), chapters: updatedIndex, reader: settings.model,
    updates: { ...prior.updates, [batch]: update },
    report, sections: [...(prior.sections ?? []), ...sections],
  };
  await saveJson(join(project, 'novel.json'), book);
  log('续章通读完成。');
  return { book, chapters: additions };
}

export async function projectCast(project, book, overrides, options = {}) {
  const path = join(project, 'cast.json');
  const saved = await loadJson(path, null);
  const expected = { narrator, ...book.report.cast };
  const savedCast = saved ? parseCast(saved) : {};
  const cast = { ...savedCast };
  for (const [id, person] of Object.entries(expected)) {
    const previous = Object.hasOwn(savedCast, id) ? savedCast[id] : {};
    // 已确认过的性别优先于通读档案，避免下一次通读把 profile 改回错的性别。
    const gender = previous.gender ?? person.gender;
    cast[id] = {
      ...previous, ...person, gender,
      profile: alignProfile(person.profile ?? previous.profile, gender),
      aliases: [...new Set([...(person.aliases ?? []), ...(previous.aliases ?? [])])],
    };
  }
  for (const [id, person] of Object.entries(overrides)) {
    const { voice_id, speed, pitch, delivery, emotion, aliases = [] } = person;
    const previous = Object.hasOwn(cast, id) ? cast[id] : person;
    cast[id] = {
      ...previous, aliases: [...new Set([...(previous.aliases ?? []), ...aliases])],
      ...Object.fromEntries(Object.entries({ voice_id, speed, pitch, delivery, emotion }).filter(([, value]) => value !== undefined)),
    };
  }
  const approvals = await loadApprovals(project, book.id);
  for (const [id, voice] of Object.entries(approvals.roles)) {
    if (Object.hasOwn(cast, id)) cast[id] = { ...cast[id], ...voice };
  }
  const draft = parseCast(cast);
  // 只读模式供多集并行改编使用：不写共享角色表，避免并发覆盖。
  if (options.write !== false && (!saved || fingerprint(saved) !== fingerprint(draft))) await saveJson(path, draft);
  return draft;
}
