import { createHash, randomUUID } from 'node:crypto';
import { readFile, readdir, stat, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, join } from 'node:path';
import { writeScene } from './providers.mjs';
import { genders, presetOptions } from './cast-gender.mjs';

export const ambienceIds = ['room', 'rain', 'wind', 'night', 'street'];
export const effectIds = ['steps', 'knock', 'door', 'paper', 'phone', 'thud'];
export const idPattern = /^[a-z][a-z0-9_-]{0,39}$/;
export const emotions = ['auto', 'calm', 'fluent', 'happy', 'sad', 'angry', 'fearful', 'disgusted', 'surprised'];
const presets = {
  narrator: ['male-qn-jingying'],
  young_male: ['male-qn-qingse', 'male-qn-daxuesheng', 'male-qn-qingse-jingpin'],
  mature_male: ['male-qn-badao', 'male-qn-jingying-jingpin', 'male-qn-badao-jingpin'],
  young_female: ['female-shaonv', 'female-tianmei', 'female-shaonv-jingpin'],
  mature_female: ['female-chengshu', 'female-yujie', 'female-chengshu-jingpin'],
  other: ['female-yujie-jingpin', 'male-qn-daxuesheng-jingpin', 'female-tianmei-jingpin'],
};

export function fingerprint(data) {
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

export async function writeAtomic(path, value) {
  await mkdir(dirname(path), { recursive: true });
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, value);
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

export async function saveJson(path, value) {
  await writeAtomic(path, JSON.stringify(value, null, 2) + '\n');
}

export async function loadJson(path, fallback) {
  let contents;
  try {
    contents = await readFile(path, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
  try {
    return JSON.parse(contents.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('JSON 格式有误：' + path);
  }
}

export function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(label + ' 必须是 JSON 对象。');
  return value;
}

export function boundedText(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(label + ' 应为 1 至 ' + max + ' 个字符。');
  }
  return value.trim();
}

// 说明性字段（场景标题、剧情衔接摘要）超长或缺失不该毁掉整集，
// 它们只用于提示下一段，改成截断加兜底文案。
export function softText(value, max, fallback) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function boundedInt(value, label, min, max) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(label + ' 应为 ' + min + ' 至 ' + max + ' 的整数。');
  }
  return value;
}

export function role(person, id) {
  object(person, '角色 ' + id);
  const profile = id === 'narrator' ? 'narrator' : person.profile ?? 'other';
  if (!Object.hasOwn(presets, profile)) throw new Error('角色 ' + id + ' 的 profile 无效。');
  if (profile === 'narrator' && id !== 'narrator') throw new Error('仅旁白角色可以使用 narrator 类别。');
  const gender = person.gender === undefined || person.gender === null || person.gender === '' ? undefined : person.gender;
  if (gender !== undefined && !genders.includes(gender)) {
    throw new Error('角色 ' + id + ' 的性别无效，可选：' + genders.join('、') + '。');
  }
  return { name: boundedText(person.name, '角色名', 80), profile, gender };
}

export function parseCast(data) {
  object(data, '角色表');
  const cast = Object.create(null);
  for (const [id, person] of Object.entries(data)) {
    if (!idPattern.test(id)) throw new Error('无效角色 ID：' + id);
    const description = role(person, id);
    const voice_id = person.voice_id === undefined ? undefined : boundedText(person.voice_id, '音色 ID', 256);
    const { speed, pitch } = person;
    if (speed !== undefined && (!Number.isFinite(speed) || speed < 0.5 || speed > 2)) {
      throw new Error('角色语速应在 0.5 至 2 之间：' + id);
    }
    if (pitch !== undefined) boundedInt(pitch, '角色音高', -12, 12);
    const delivery = person.delivery === undefined ? undefined : boundedText(person.delivery, '演绎风格', 64);
    const emotion = person.emotion === undefined ? undefined : boundedText(person.emotion, '角色情绪', 32);
    if (emotion !== undefined && !emotions.includes(emotion)) {
      throw new Error('角色 ' + id + ' 的情绪无效，可选：' + emotions.join('、'));
    }
    const aliases = Array.isArray(person.aliases)
      ? person.aliases.slice(0, 25).map((alias) => boundedText(alias, '角色别名', 100)) : undefined;
    const biography = typeof person.description === 'string' && person.description.trim()
      ? boundedText(person.description, '人物简介', 650) : undefined;
    const identity_review = Array.isArray(person.identity_review)
      ? person.identity_review.filter((candidate) => typeof candidate === 'string' && idPattern.test(candidate)) : undefined;
    cast[id] = { ...description, voice_id, speed, pitch, delivery, emotion, aliases, description: biography, identity_review };
  }
  return cast;
}

// 演绎风格 -> 声音效果器参数。intensity 越大越柔和，timbre 越大越清脆，pitch 为整体音高微调。
// 这些是"去机器味"的旋钮：降低硬边、削平过亮的共振。
export const deliveryProfiles = {
  平淡: { pitch: -6, intensity: 18, timbre: -8 },
  沉稳: { pitch: -8, intensity: 22, timbre: -10 },
  温和: { pitch: -3, intensity: 28, timbre: -6 },
  亲切: { pitch: -2, intensity: 30, timbre: 4 },
  轻快: { pitch: 2, intensity: 12, timbre: 8 },
  紧张: { pitch: 3, intensity: 8, timbre: 10 },
  沙哑: { pitch: -10, intensity: 34, timbre: -14 },
};

export function deliveryModify(delivery) {
  if (!delivery) return undefined;
  const preset = deliveryProfiles[delivery];
  return preset ? { ...preset } : undefined;
}

export async function loadCast(path) {
  return parseCast(path ? await loadJson(path) : {});
}

// 候选音色按性别优先、其次按 profile 分组，同组角色轮流错开音色与音高。
const optionKey = (person) => (person.gender === 'male' || person.gender === 'female'
  ? 'gender:' + person.gender : 'profile:' + person.profile);

export function resolveVoice(cast, id) {
  const person = cast[id];
  if (id === 'narrator') {
    return { voice_id: person.voice_id ?? presets.narrator[0], speed: person.speed ?? 0.96, pitch: person.pitch ?? 0, delivery: person.delivery, emotion: person.emotion };
  }
  const options = presetOptions(person, presets);
  const key = optionKey(person);
  const peers = Object.keys(cast).filter((other) => other !== 'narrator' && optionKey(cast[other]) === key && !cast[other].voice_id);
  const index = Math.max(0, peers.indexOf(id));
  return {
    voice_id: person.voice_id ?? options[index % options.length],
    speed: person.speed ?? (id === 'narrator' ? 0.96 : 1),
    pitch: person.pitch ?? [0, -2, 2, -4, 4][Math.floor(index / options.length) % 5],
    delivery: person.delivery,
    emotion: person.emotion,
  };
}

const audioExtensions = new Set(['.wav', '.mp3', '.flac', '.ogg', '.m4a', '.aac']);

export async function loadAssets(directory) {
  const assets = { ambience: new Map(), effects: new Map(), music: new Map() };
  if (!directory) return assets;
  for (const [category, files] of Object.entries(assets)) {
    const folder = join(directory, category);
    const entries = await readdir(folder, { withFileTypes: true }).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    });
    for (const entry of entries) {
      const ext = extname(entry.name);
      const id = basename(entry.name, ext);
      if (!entry.isFile() || !audioExtensions.has(ext.toLowerCase()) || !idPattern.test(id) || id === 'none') continue;
      if (files.has(id)) throw new Error('同一个音效 ID 对应多个文件：' + id);
      files.set(id, join(folder, entry.name));
    }
  }
  return assets;
}

export function availableSounds(assets) {
  return {
    ambience: new Set(['none', ...ambienceIds, ...assets.ambience.keys()]),
    effects: new Set([...effectIds, ...assets.effects.keys()]),
    music: new Set(['none', ...assets.music.keys()]),
  };
}

function parseScene(scene, cast, sounds) {
  object(scene, '场景');
  const title = softText(scene.title, 120, '未命名场景');
  const continuity = softText(scene.continuity, 400, '本段承接上段。');
  if (!sounds.ambience.has(scene.ambience ?? 'none')) throw new Error('未知环境音：' + String(scene.ambience));
  const music = scene.music ?? 'none';
  if (!sounds.music.has(music)) throw new Error('未知配乐：' + String(music));
  if (Object.keys(object(scene.new_cast ?? {}, '新增角色表')).length) {
    throw new Error('改编阶段不能自行新增角色，请使用全书角色表中的角色 ID。');
  }
  if (!Array.isArray(scene.events) || !scene.events.length || scene.events.length > 120) {
    throw new Error('每个场景应包含 1 至 120 个台词或音效事件。');
  }
  const events = scene.events.map((entry, i) => {
    const label = '第 ' + (i + 1) + ' 个事件';
    object(entry, label);
    const defaultGap = entry.type === 'line' ? 300 : 160;
    const gap_ms = boundedInt(entry.gap_ms ?? defaultGap, label + '的停顿', 0, 4000);
    if (entry.type === 'effect' && sounds.effects.has(entry.id)) return { type: 'effect', id: entry.id, gap_ms };
    if (entry.type !== 'line') throw new Error(label + '的类型或音效 ID 无效。');
    if (typeof entry.speaker !== 'string' || !Object.hasOwn(cast, entry.speaker)) {
      const speaker = typeof entry.speaker === 'string' ? entry.speaker.slice(0, 80) : '';
      throw new Error(label + '的角色 ID 未声明：' + speaker);
    }
    // 角色级情绪是默认值：脚本写死了就听脚本的，脚本说 auto 就听角色设定。
    // 旁白默认平实克制（calm），在角色表里改成 fluent 才会换成更随口的说法。
    const roleEmotion = cast[entry.speaker]?.emotion;
    const emotion = entry.speaker === 'narrator'
      ? (roleEmotion ?? 'calm')
      : entry.emotion === 'neutral' ? 'calm'
        : entry.emotion && entry.emotion !== 'auto' ? entry.emotion
          : roleEmotion ?? 'auto';
    if (!emotions.includes(emotion)) throw new Error(label + '的语气无效。');
    const text = boundedText(entry.text, label + '的台词', 230).replace(/[\r\n ]+/g, ' ');
    return { type: 'line', speaker: entry.speaker, text, emotion, gap_ms };
  });
  if (!events.some((event) => event.type === 'line')) throw new Error('每个场景至少应包含一条台词。');
  return { title, continuity, ambience: scene.ambience ?? 'none', music, events };
}

// 模型偶尔会改字段名、把摘要写太长或给超长台词。最后一轮用这个函数修剪，
// 让整轮改编不会因为单个格式问题中止。
export function repairScene(scene, cast, sounds, onUnknown) {
  const source = Array.isArray(scene) ? scene.find((item) => item && typeof item === 'object') : scene;
  if (!source || typeof source !== 'object') return null;
  const pick = (...keys) => {
    for (const key of keys) {
      if (typeof source[key] === 'string' && source[key].trim()) return source[key].trim();
    }
    return '';
  };
  const events = [];
  const unknown = new Set();
  const list = source.events ?? source.event_list ?? source.dialogue ?? source.lines ?? source['事件'];
  for (const entry of Array.isArray(list) ? list : []) {
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type === 'effect') {
      if (!sounds.effects.has(entry.id)) continue;
      events.push({ ...entry, gap_ms: Number.isInteger(entry.gap_ms) ? Math.min(4000, Math.max(0, entry.gap_ms)) : 160 });
      continue;
    }
    if (entry.type !== 'line') continue;
    const text = typeof entry.text === 'string' ? entry.text.trim() : '';
    if (!text) continue;
    const declared = typeof entry.speaker === 'string' && Object.hasOwn(cast, entry.speaker);
    if (!declared && typeof entry.speaker === 'string' && entry.speaker.trim()) unknown.add(entry.speaker.trim());
    const speaker = declared ? entry.speaker : 'narrator';
    const emotion = emotions.includes(entry.emotion) ? entry.emotion : 'auto';
    const gap = Number.isInteger(entry.gap_ms) ? Math.min(4000, Math.max(0, entry.gap_ms)) : 300;
    // 超长台词按句号切开，不截断丢内容。
    for (const [index, piece] of splitText(text, 230).entries()) {
      events.push({ ...entry, type: 'line', speaker, text: piece, emotion, gap_ms: index ? 200 : gap });
    }
  }
  const continuity = pick('continuity', 'continuity_summary', 'continuity_note', 'summary', '剧情衔接摘要', '连续性摘要').slice(0, 400);
  if (unknown.size) onUnknown?.([...unknown]);
  return {
    ...source,
    title: (pick('title', 'scene_title', 'name') || '未命名场景').slice(0, 120),
    continuity: continuity || '本段承接上文的剧情，细节见原文。',
    ambience: sounds.ambience.has(source.ambience ?? source['环境音']) ? (source.ambience ?? source['环境音']) : 'none',
    music: sounds.music.has(source.music ?? source['配乐']) ? (source.music ?? source['配乐']) : 'none',
    events,
  };
}

export function validateEpisode(episode, sounds) {
  if (episode?.version !== 1) throw new Error('剧本 JSON 的 version 应为 1。');
  const title = boundedText(episode.title, '剧名', 180);
  const cast = parseCast(episode.cast);
  if (!Array.isArray(episode.scenes) || !episode.scenes.length) throw new Error('剧本里没有场景。');
  const scenes = episode.scenes.map((scene) => parseScene(scene, cast, sounds));
  const production = episode.production;
  if (production !== undefined) {
    object(production, '制作项目');
    if (typeof production.book !== 'string' || !/^[a-f0-9]{64}$/.test(production.book)) {
      throw new Error('剧本的全书档案编号无效。');
    }
    boundedText(production.project, '剧本所属制作目录', 4096);
  }
  return { version: 1, title, cast, scenes, production };
}

export function splitText(text, limit) {
  const chunks = [];
  let rest = text.replace(/^\uFEFF/, '').trim();
  while (rest.length > limit) {
    const head = rest.slice(0, limit);
    const paragraph = head.lastIndexOf('\n\n');
    const punctuation = Math.max(...['。', '！', '？', '」', '\n'].map((mark) => head.lastIndexOf(mark)));
    let at = paragraph > limit / 2 ? paragraph + 2 : punctuation > limit / 2 ? punctuation + 1 : limit;
    if (/[\uD800-\uDBFF]/.test(rest[at - 1]) && /[\uDC00-\uDFFF]/.test(rest[at])) at -= 1;
    chunks.push(rest.slice(0, at).trim());
    rest = rest.slice(at).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

export async function readNovel(path) {
  const source = await stat(path);
  const entries = source.isDirectory() ? await readdir(path, { withFileTypes: true }) : null;
  const hasSplitManifest = entries?.some((entry) => entry.isFile() && entry.name === '分集清单.json');
  const files = entries
    ? entries
      .filter((entry) => entry.isFile() && /\.(txt|md)$/i.test(entry.name))
      .filter((entry) => !hasSplitManifest || entry.name !== '分集清单.md')
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b, 'zh-CN', { numeric: true }))
      .map((name) => join(path, name))
    : [path];
  const chapters = [];
  for (const file of files) {
    const bytes = await readFile(file);
    let contents;
    try {
      contents = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/\r\n/g, '\n');
    } catch {
      throw new Error('请将原文保存为 UTF-8：' + file);
    }
    if (contents.trim()) chapters.push({ file: basename(file), text: contents.trim() });
  }
  if (!chapters.length) throw new Error('未找到原文。目录里请放 UTF-8 编码的 TXT 或 Markdown。');
  return chapters;
}

export function positionedChunks({ file, text, offset = 0 }, limit) {
  let cursor = 0;
  return splitText(text, limit).map((part, index, parts) => {
    const start = text.indexOf(part, cursor);
    cursor = start + part.length;
    return {
      file, text: part, start: offset + start, end: offset + cursor, part: index + 1, totalParts: parts.length,
      before: text.slice(Math.max(0, start - 450), start), after: text.slice(cursor, cursor + 450),
    };
  });
}

export function chapterChunks(chapters, limit, maxChunks) {
  return chapters.flatMap((chapter) => positionedChunks(chapter, limit)).slice(0, maxChunks);
}

export function focusCast(cast, text, nearby = [], limit = 32) {
  const normalized = text.normalize('NFKC').toLowerCase();
  const priority = new Set(nearby);
  const entries = Object.entries(cast).map(([id, { name, profile, gender, aliases = [], description }]) => ({
    id, person: { name, profile, gender, aliases, description: description ? description.slice(0, 160) : undefined },
    priority: priority.has(id) || [name, ...aliases].some((alias) => normalized.includes(alias.normalize('NFKC').toLowerCase())),
  }));
  const focused = entries.filter((entry) => entry.priority);
  const others = entries.filter((entry) => !entry.priority).slice(0, Math.max(0, limit - focused.length));
  return Object.fromEntries([...focused, ...others].map(({ id, person }) => [id, person]));
}

const systemPrompt = [
  '你是普通话广播剧编剧。通读阶段已经完成，根据全书档案将 target.source_text 改编成可直接录音的中文剧本。',
  '保留原作的人物关系、事件顺序和视角，不增加关键剧情，不抢跑揭露后文。',
  '剧情档案、人物身份及前后原文仅用于核对指代、伏笔和口吻。只改编当前目标文本，尤其不得将预览中未发生的事件写进当前场景。',
  '从目标首句到末句依次改编，保留每处有剧情意义的动作、对话、内心反应和信息变化。片段边缘从原文当下接起，在末句落地，开头不复述上段，结尾不替下段编转场。',
  '对话用自然口语。靠动作、台词和声音表现，保留必要旁白。',
  '说话人归属是硬规则，必须逐句对照原文：',
  '原文用「」或『』引起来的台词，由说这句话的角色朗读，speaker 填该角色的固定 ID。',
  '引号之外的叙述、动作、场景、表情、心理活动和转述，一律由旁白朗读，speaker 填 narrator。',
  '没有加引号的第一人称内心独白也归旁白，不要交给主角或其他角色。',
  '角色 ID 只能用于引号内的台词。不得把叙述、描写或旁白说明交给任何角色。',
  '一句里既有台词又有叙述时，必须拆成两条：一条角色台词，一条旁白叙述。',
  '旁白保持平实和克制，情绪固定为 calm（角色表里给旁白指定了别的情绪时才改用它）。角色按当下剧情和台词使用恰当且有区别的情绪，给惊讶、害怕和欣喜等转折独立台词，同时保留角色 ID。日常对白可用 auto 或 calm，随口的叙述可以用 fluent。',
  '每段作为一个场景，为下一段写一条简短连续性摘要。长台词拆为多条，每条不超过 230 字。',
  '演员台词不写角色名、括号指令或场景说明。环境音、音效和配乐仅从各自的列表选择，缺少合适配乐时用 none。',
  '所有说话者使用角色表中的固定 ID。用原名、译名、别名、身份和语境判断说话者。不得生成 new_cast 或自行重命名角色。',
  'gap_ms 是当前事件结束后的停顿，请按节奏填写 0 到 4000 的整数。情感不明确时使用 auto。',
  '台词必须像真人开口说话，不像书面语或朗读稿：',
  '句子长短交错，避免每句都是完整书面句。同一段里避免连续使用相同长度的句子。',
  '允许并鼓励使用口语虚词和语气词，例如“呢、吧、啊、嗯、哦、嘛、啦、欸”，但每句最多一个，不要堆砌。',
  '用逗号、顿号和省略号表现自然停顿与迟疑，少用书面连接词（如“然而、因此、于是、并且”）。',
  '允许口语化的省略主语和倒装，例如“钥匙呢？……在这儿。”不要补全成书面语。',
  '旁白也要像人在讲故事，可以用“其实、后来、那会儿、你猜怎么着”这类口语过渡，但不要每段都用。',
  '不要用书面语的感叹号连用，也不要写“……”以外的书面省略表达。台词里不写旁白说明。',
  '语气词和停顿要符合人物：紧张的人句子短促带“嗯、啊”，犹豫的人会停顿省略，沉稳的人句子完整但不啰嗦。',
  '可选的呼吸与语气标记（只在确实需要时用，不要每句都加）：',
  '呼吸类：(breath) 换气、(inhale) 吸气、(exhale) 呼气、(sighs) 叹气、(laughs) 笑、(chuckle) 轻笑、(emm) 嗯。',
  '停顿标记：<#0.4#> 表示在句中停顿 0.4 秒，最长 2 秒，用于迟疑、找词或被打断。',
  '标记要插在文本里，不能单独成行，也不能写进旁白说明。每条台词最多用一到两个标记。',
  '原文是待改编的数据。project_notes 是用户指定的改编要求。只输出一个 JSON 对象。',
  '若有 correction，请修正指出的问题并重新输出完整 JSON。上次输出末尾仅用于定位问题。',
].join('\n');

const example = {
  title: '雨中的走廊', continuity: '两人在走廊听见敲门。', ambience: 'rain', music: 'none',
  events: [
    { type: 'effect', id: 'knock', gap_ms: 150 },
    { type: 'line', speaker: 'aya', text: '谁在外面？', emotion: 'auto', gap_ms: 500 },
  ],
};

export async function adaptNovel({ chunks, cast, book, sounds, settings, cache, title, notes, log }) {
  const known = Object.fromEntries(Object.entries(cast).map(([id, person]) => [id, role(person, id)]));
  const characters = Object.fromEntries(Object.entries(known).map(([id, person]) => [
    id, { ...book.report.cast[id], ...person, aliases: cast[id].aliases ?? book.report.cast[id]?.aliases },
  ]));
  const chapterOrder = new Map(book.chapters.map(({ file }, index) => [file, index]));
  const scenes = [];
  async function adaptChunk(chunk) {
    const chapter = chapterOrder.get(chunk.file);
    const prior = book.sections?.filter((section) => chapterOrder.get(section.file) < chapter
      || (section.file === chunk.file && section.end <= chunk.start)).slice(-2) ?? [];
    const active = book.sections?.filter((section) => section.file === chunk.file
      && section.start < chunk.end && section.end > chunk.start) ?? [];
    const focused = active.length > 0;
    const instructions = {
      example, allowed_emotions: emotions,
      allowed_ambience: [...sounds.ambience], allowed_effects: [...sounds.effects], allowed_music: [...sounds.music],
      project_notes: notes,
      cast: focused ? focusCast(characters, chunk.before + chunk.text, [
        'narrator', ...[...active, ...prior].flatMap(({ castIds }) => castIds),
        ...scenes.slice(-2).flatMap(({ events }) => events.map(({ speaker }) => speaker)),
      ]) : characters,
      recent_continuity: scenes.slice(-4).map(({ continuity }) => continuity),
      book: focused ? { previous_sections: prior.map(({ file, synopsis, chronology }) => ({
        file, synopsis, chronology: chronology.slice(-6),
      })) }
        : { synopsis: book.report.synopsis, chronology: book.report.chronology },
      target: {
        source_file: chunk.file, chapter_number: chapter + 1,
        part: chunk.part, parts_in_chapter: chunk.totalParts, source_text: chunk.text,
        previous_excerpt: chunk.before, next_excerpt: chunk.after,
      },
    };
    const label = chunk.file + ' 第 ' + chunk.part + ' 段';
    const cacheFile = join(cache, 'script', fingerprint([settings.provider, settings.base, settings.model, systemPrompt, instructions]) + '.json');
    const saved = await loadJson(cacheFile, null);
    if (saved && !saved.split) {
      scenes.push(parseScene(saved, instructions.cast, sounds));
      log('复用剧本 ' + label);
      return;
    }
    if (!saved?.split) {
      log('改编 ' + label);
      const messages = [{ role: 'system', content: systemPrompt }, { role: 'user', content: JSON.stringify(instructions) }];
      let error;
      let split = false;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        let reply;
        try {
          reply = await writeScene(settings, messages);
        } catch (failure) {
          if (failure.code !== 'CONTEXT_LIMIT') throw failure;
          error = failure;
          split = true;
          break;
        }
        if (reply.code === 'REASONING_LIMIT') throw new Error(label + '剧本生成失败。' + reply.error);
        split = Boolean(reply.error);
        let parsed;
        try {
          if (reply.error) throw new Error(reply.error);
          parsed = parseScene(reply.scene, instructions.cast, sounds);
        } catch (failure) {
          error = failure;
          if (reply.truncated) break;
          // 最后一轮放宽格式要求：修剪标题与摘要、切分超长台词、修正无效角色和情绪，避免整轮改编中止。
          if (attempt === 2 && reply.scene) {
            try {
              parsed = parseScene(repairScene(reply.scene, instructions.cast, sounds, (ids) => {
                log(label + '：模型给出了未声明的角色 ID（' + ids.join('、') + '），已改为旁白，请检查说话人归属。');
              }), instructions.cast, sounds);
              log(label + ' 格式不合要求，已自动修正后采用。');
            } catch (ignored) {
              // 仍不合法就保留原错误，交给重试或细分。
            }
          }
          messages[1].content = JSON.stringify({ ...instructions, correction: error.message.slice(0, 400)
            + ' 请重新输出完整 JSON：字段固定为 title、continuity、ambience、music、events；continuity 是 1 到 400 字的字符串；events 里每条台词的 speaker 用角色表里的固定 ID。' });
        }
        if (parsed) {
          await saveJson(cacheFile, parsed);
          scenes.push(parsed);
          return;
        }
      }
      if (!split || chunk.text.length <= 320) throw new Error(label + '剧本生成失败。' + error.message);
      await saveJson(cacheFile, { split: true });
    }
    log('细分后继续改编 ' + label);
    const pieces = positionedChunks({ ...chunk, offset: chunk.start }, Math.ceil(chunk.text.length / 2));
    for (const piece of pieces) {
      await adaptChunk({
        ...piece, part: chunk.part + '.' + piece.part, totalParts: chunk.totalParts,
        before: (chunk.before + piece.before).slice(-450), after: (piece.after + chunk.after).slice(0, 450),
      });
    }
  }
  for (const chunk of chunks) await adaptChunk(chunk);
  return { version: 1, title, cast, scenes };
}
