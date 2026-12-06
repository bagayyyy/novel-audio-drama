import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { checkSource, loadBook, prepareBook, projectCast, updateBook } from './lib/book.mjs';
import { audioDuration, mediaCheck, renderEpisode } from './lib/audio.mjs';
import { cloneVoice, designVoice, minimaxSettings, speechPayload, synthesize, writerSettings } from './lib/providers.mjs';
import { splitNovel } from './lib/split.mjs';
import { emitDelta, mergeDeltas } from './lib/cast-delta.mjs';
import {
  adaptNovel, availableSounds, boundedText, chapterChunks, fingerprint, loadAssets, loadCast, loadJson, readNovel,
  resolveVoice, saveJson, validateEpisode,
  writeAtomic,
} from './lib/project.mjs';
import { approveVoice, confirmedCast, loadApprovals, speakingRoles, writeReview } from './lib/voice-review.mjs';

const help = `日语小说 → 普通话广播剧

node drama.mjs doctor
node drama.mjs preview --out output/样片 --confirm-charge
node drama.mjs split 原文.txt --out input/某书/input/episodes --max-chars 25000
node drama.mjs plan 全书目录 --project output/制作项目
node drama.mjs run 第一章.txt --book 全书目录 --project output/制作项目 --out output/第一集
node drama.mjs run 新一章.txt --update --project output/制作项目 --out output/第二集
node drama.mjs cast-delta 剧本.json --project output/制作项目
node drama.mjs cast-merge output/某书 --project output/某书/制作项目
node drama.mjs approve-voice 剧本.json --role narrator --voice-id male-qn-jingying
node drama.mjs render 剧本.json --out output/第一集 --confirm-charge

得到对应角色的付费操作授权后使用
node drama.mjs design-voice 剧本.json --role ROLE --prompt 声线说明 --preview-text 试听台词 --confirm-charge
node drama.mjs clone-voice 剧本.json --role ROLE --sample 样本.wav --voice-id DramaVoice01 --confirm-charge
node drama.mjs voice-test 剧本.json --role ROLE --voice-id 音色ID --preview-text 试听台词 --confirm-charge

通用选项
  --out PATH        输出目录，默认 output
  --project PATH    全书通读档案和锁定声线的共用目录
  --cast PATH       导入角色表和固定音色配置
  --assets PATH     素材目录，默认 assets

plan 和 run 选项
  --provider minimax|deepseek   通读及改编使用的模型提供商
  --reader minimax|deepseek     单独指定通读模型提供商
  --refresh-plan               用完整原文重建通读档案
  --notes PATH      UTF-8 术语或改编要求

run 选项
  --writer minimax|deepseek     单独指定编剧模型提供商
  --book PATH        全书 TXT 或章节目录
  --title TEXT       广播剧标题
  --limit N         最多改编 N 段，通读覆盖全书
  --chunk-size N    每段最多 N 字，默认 1600
  --update          通读并改编新增原文，沿用原项目
  --script-only     兼容选项，run 默认只写剧本和角色清单

split 选项
  --max-chars N     单集字数上限，默认 25000
  --force           覆盖输出目录里已有的分集文件

cast-delta 选项
  --writer minimax|deepseek     单独指定编剧模型提供商

cast-merge 选项
  --project PATH    全书通读档案和锁定声线的共用目录

approve-voice 选项
  --speed N         语速，默认 1，旁白默认 0.96
  --pitch N         整数音高，默认 0
  --delivery NAME   演绎风格：平淡、沉稳、温和、亲切、轻快、紧张、沙哑
  --emotion NAME    固定情绪：calm、fluent、happy、sad、angry、fearful、disgusted、surprised
  --male-voice      由用户确认自定义旁白音色为男声时使用
  --rebind          迁移到当前语音模型和地区，原音色进入待复核
`;

const projectOption = { type: 'string' };
const authoring = {
  project: projectOption, cast: { type: 'string' }, provider: { type: 'string' }, notes: { type: 'string' },
  reader: { type: 'string' }, 'refresh-plan': { type: 'boolean' },
};
const common = { out: { type: 'string' }, project: projectOption, cast: authoring.cast, assets: { type: 'string' } };
const paid = { 'confirm-charge': { type: 'boolean' } };
const episodeOptions = { out: common.out, project: projectOption, assets: common.assets };
const str = { type: 'string' };
const roleOptions = { ...episodeOptions, role: str, 'voice-id': str };
const commands = {
  doctor: {},
  preview: { out: common.out, ...paid },
  split: { out: common.out, 'max-chars': str, force: { type: 'boolean' } },
  plan: authoring,
  run: {
    ...common, ...authoring, book: str, title: str, writer: str,
    limit: str, 'chunk-size': str, 'script-only': { type: 'boolean' }, update: { type: 'boolean' },
  },
  'cast-delta': { ...episodeOptions, ...authoring, writer: str },
  'cast-merge': { project: projectOption },
  render: { ...episodeOptions, ...paid },
  'approve-voice': {
    ...roleOptions, speed: str, pitch: str, delivery: str, emotion: str,
    'male-voice': { type: 'boolean' }, rebind: { type: 'boolean' },
    'allow-gender-mismatch': { type: 'boolean' },
  },
  'voice-test': { ...roleOptions, ...paid, 'preview-text': str },
  'clone-voice': { ...roleOptions, ...paid, sample: str },
  'design-voice': { ...episodeOptions, ...paid, role: str, prompt: str, 'preview-text': str },
};
const billed = new Set(['preview', 'render', 'design-voice', 'clone-voice', 'voice-test']);

function integerOption(value, fallback, min, max, option) {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(option + ' 应为 ' + min + ' 至 ' + max + ' 的整数。');
  }
  return number;
}

async function withLock(out, filename, task) {
  await mkdir(out, { recursive: true });
  const path = join(out, filename);
  let lock;
  try {
    lock = await open(path, 'wx');
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('该输出目录已有任务。若上次任务已异常退出，确认进程结束后移除 ' + path);
    throw error;
  }
  try {
    await lock.writeFile(String(process.pid));
    return await task();
  } finally {
    await lock.close();
    await rm(path, { force: true });
  }
}

const withOutput = (out, task) => withLock(out, '.in-progress', task);
const withProject = (project, task) => withLock(project, '.project-in-progress', task);
const projectFor = (source) => resolve('output', 'projects', fingerprint(source).slice(0, 20));
const log = (message) => console.log(message);
const textSettings = (values, stage) => ({
  ...writerSettings(values[stage] ?? values.provider
    ?? (process.env[stage.toUpperCase() + '_PROVIDER']?.trim() || process.env.TEXT_PROVIDER?.trim() || 'minimax')),
  log,
});

async function projectNotes(path) {
  const notes = path ? (await readFile(path, 'utf8')).trim() : '';
  if (notes.length > 12_000) throw new Error('改编要求或术语表应少于 12000 字。');
  return notes;
}

function doctor() {
  mediaCheck();
  const keyState = (need) => {
    try {
      const settings = minimaxSettings(need, process.env, false);
      if (!settings.key) return '待设置';
      return process.env.MINIMAX_API_KEY?.trim() || process.env.MINIMAX_SPEECH_API_KEY?.trim()
        ? '已设置（来自环境变量）' : '已设置（来自 DSH_CREDENTIALS_FILE 指向的凭据文件）';
    } catch {
      return '待设置';
    }
  };
  console.log('Node ' + process.versions.node + '、FFmpeg 和 FFprobe 可用。');
  console.log('MINIMAX_API_KEY ' + keyState('text'));
  console.log('MINIMAX_SPEECH_API_KEY ' + keyState('speech'));
  console.log('DEEPSEEK_API_KEY ' + (process.env.DEEPSEEK_API_KEY?.trim() ? '已设置' : '待设置'));
  console.log('MiniMax 地区 ' + (process.env.MINIMAX_REGION || 'cn'));
}

// 已有通读档案时直接复用，不占项目锁：多集可以并行改编同一个制作项目。
async function reuseArchive({ project, bookInput, source, overrides }) {
  let existing = null;
  try { existing = await loadBook(project, false); } catch { return null; }
  if (!existing || existing.version !== 3) return null;
  let all = null;
  try { all = await readNovel(bookInput); } catch { return null; }
  if (!all || existing.chapters.length !== all.length) return null;
  try {
    checkSource(existing, all);
    checkSource(existing, source);
  } catch {
    return null;
  }
  const cast = await projectCast(project, existing, overrides, { write: false });
  return { book: existing, cast };
}

async function episodeProject(episode, input, option) {
  const project = option ? resolve(option)
    : episode.production ? resolve(dirname(input), episode.production.project) : dirname(input);
  const book = episode.production?.book ?? null;
  const archive = book ? await loadBook(project) : null;
  if (book && archive.id !== book) throw new Error('剧本与制作项目的档案不匹配。');
  return { project, book, report: archive?.report ?? { cast: episode.cast } };
}

async function renderedVoices(out, episode) {
  const timeline = await loadJson(join(out, 'timeline.json'), null);
  const voices = new Map();
  if (timeline?.title !== episode.title || timeline.scenes?.length !== episode.scenes.length) return voices;
  for (const [index, scene] of episode.scenes.entries()) {
    const actual = timeline.scenes[index];
    if (actual.title !== scene.title || actual.events.length !== scene.events.length) return new Map();
    for (const [position, event] of scene.events.entries()) {
      if (event.type !== 'line') continue;
      const line = actual.events[position];
      if (line.speaker !== event.speaker || line.text !== event.text) return new Map();
      if (line.voice_id) voices.set(line.speaker, line.voice_id);
    }
  }
  return voices;
}

async function voiceCommand(command, values, context, episode, out, input, sounds) {
  const { project, book, report } = context;
  const id = values.role;
  const migrationOnly = command === 'approve-voice' && values.rebind && !id && !values['voice-id'];
  if (!migrationOnly && !speakingRoles(episode).has(id)) throw new Error('请用 --role 指定已完成剧本中的出场角色。');
  if (command === 'approve-voice') {
    const speech = minimaxSettings('speech', process.env, false);
    const directory = dirname(input);
    await withOutput(directory, () => withProject(project, async () => {
      const raw = await loadJson(input);
      const current = validateEpisode(raw, sounds);
      if (current.production?.book !== episode.production?.book || current.production?.project !== episode.production?.project
          || (!migrationOnly && !speakingRoles(current).has(id))) {
        throw new Error('剧本在声线确认期间已改动，请重试。');
      }
      const record = await approveVoice(project, book, id, {
        voice_id: values['voice-id'], male: values['male-voice'], rebind: values.rebind,
        allowGenderMismatch: values['allow-gender-mismatch'],
        speed: values.speed === undefined ? undefined : Number(values.speed),
        pitch: values.pitch === undefined ? undefined : Number(values.pitch),
        delivery: values.delivery,
        emotion: values.emotion,
      }, speech, current.cast[id]?.gender);
      if (id) {
        const voice = record.roles[id];
        const castPath = join(project, 'cast.json');
        const savedCast = await loadJson(castPath, raw.cast);
        savedCast[id] = { ...raw.cast[id], ...savedCast[id], ...voice };
        raw.cast[id] = { ...raw.cast[id], ...voice };
        await saveJson(castPath, savedCast);
        await saveJson(input, raw);
      }
      await writeReview(directory, validateEpisode(raw, sounds), report, record, await renderedVoices(directory, current));
      log(id ? '已确认角色声线 ' + id + ' / ' + values['voice-id']
        : '声线项目已绑定 ' + record.model + '，待复核 ' + Object.keys(record.pending ?? {}).length + ' 个角色。');
    }));
    return;
  }
  const speech = { ...minimaxSettings('speech'), retry: false };
  await withProject(project, async () => {
    const record = await loadApprovals(project, book, speech);
    const approved = Object.hasOwn(record.roles, id) ? record.roles[id] : null;
    if (command === 'clone-voice') {
      const sample = resolve(boundedText(values.sample, '--sample', 4096));
      const voice = boundedText(values['voice-id'], '--voice-id', 256);
      const duration = audioDuration(sample);
      if (duration < 10 || duration > 300) throw new Error('音色样本时长应在 10 秒至 5 分钟之间。');
      log('待确认音色 ID ' + await cloneVoice(speech, sample, voice));
      return;
    }
    const text = boundedText(values['preview-text'], '--preview-text', 500);
    if (command === 'design-voice') {
      const { id: voiceId, audio } = await designVoice(speech, boundedText(values.prompt, '--prompt', 2000), text);
      log('待确认音色 ID ' + voiceId);
      if (audio) {
        const file = join(out, 'voice-design-' + id + '.mp3');
        await writeAtomic(file, audio);
        log(file);
      }
      return;
    }
    const candidate = values['voice-id']?.trim();
    const voice = !candidate && approved ? approved : resolveVoice({ [id]: {
      ...episode.cast[id], ...approved, voice_id: boundedText(candidate, '--voice-id', 256),
    } }, id);
    const file = join(out, 'voice-test-' + id + '.wav');
    await writeAtomic(file, await synthesize(speech, speechPayload(speech.model,
      { speaker: id, text, emotion: voice.emotion ?? 'auto' }, voice)));
    log(file);
  });
}

async function main() {
  try {
    process.loadEnvFile();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === '--help' || args.includes('--help')) {
    console.log(help);
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error('未知命令。运行 node drama.mjs --help 查看用法。');
  const { values, positionals } = parseArgs({ args, options: commands[command], allowPositionals: true });
  const takesFile = !['doctor', 'preview'].includes(command);
  if (positionals.length !== Number(takesFile)) throw new Error('输入参数数量有误。运行 node drama.mjs --help 查看用法。');
  const input = takesFile ? resolve(positionals[0]) : null;
  if (command === 'doctor') return doctor();
  if (command === 'split') {
    const target = resolve(input);
    const out = resolve(values.out ?? join(dirname(target), 'episodes'));
    const maxChars = integerOption(values['max-chars'], 25000, 2000, 200000, '--max-chars');
    const rows = await splitNovel({ input: target, out, maxChars, force: values.force, log });
    for (const row of rows) {
      log('第 ' + row.episode + ' 集 ' + row.file + '：' + row.chars + ' 字，约 ' + row.minutes + ' 分钟。');
    }
    return;
  }
  if (billed.has(command) && !values['confirm-charge']) {
    throw new Error('本次操作可能计费，请在获得明确授权后添加 --confirm-charge。');
  }

  if (command === 'preview') {
    const out = resolve(values.out ?? 'output/样片');
    const assets = await loadAssets();
    const file = fileURLToPath(new URL('./examples/preview.json', import.meta.url));
    const episode = validateEpisode(await loadJson(file), availableSounds(assets));
    const settings = { ...minimaxSettings('speech'), retry: false };
    await withOutput(out, async () => {
      await renderEpisode({ episode, assets, out, cache: join(out, '.cache'), settings, log });
      log('样片已写入 ' + join(out, 'episode.mp3'));
    });
    return;
  }

  const out = resolve(values.out ?? 'output');
  if (command === 'plan') {
    const project = values.project ? resolve(values.project) : projectFor(input);
    const notes = await projectNotes(values.notes);
    const seed = await loadCast(values.cast);
    await withProject(project, async () => {
      const chapters = await readNovel(input);
      const book = await prepareBook({
        chapters, getSettings: () => textSettings(values, 'reader'), project, notes, seed, log,
        refresh: values['refresh-plan'],
      });
      await projectCast(project, book, seed);
    });
    log('全书档案 ' + join(project, 'novel.json'));
    log('角色声线表 ' + join(project, 'cast.json'));
    return;
  }

  if (command === 'cast-merge') {
    const bookDir = input;
    const project = values.project ? resolve(values.project) : join(bookDir, '制作项目');
    const result = await mergeDeltas({ bookDir, project, log });
    log('全书角色表 ' + join(project, 'cast.json'));
    log('人物表 ' + join(project, '人物表.md'));
    log('声线建议 ' + join(project, 'voice-directions.json'));
    if (result.conflicts.length) log('有 ' + result.conflicts.length + ' 处冲突需要人工裁决，见上面的冲突记录。');
    return;
  }

  const assets = await loadAssets(resolve(values.assets ?? 'assets'));
  const sounds = availableSounds(assets);
  const cache = join(out, '.cache');

  if (command === 'run') {
    await withOutput(out, async () => {
      if (values.update && (!values.project || values.book || values['refresh-plan'])) {
        throw new Error('续章作为输入，并指定 --update --project 原制作目录。');
      }
      const overrides = await loadCast(values.cast);
      const limit = integerOption(values.limit, Infinity, 1, 100_000, '--limit');
      const chunkSize = integerOption(values['chunk-size'], 1600, 200, 3000, '--chunk-size');
      const title = values.title ?? basename(input, extname(input));
      if (!title.trim() || title.length > 180) throw new Error('剧名应为 1 至 180 字。');
      const source = await readNovel(input);
      const settings = textSettings(values, 'writer');
      const notes = await projectNotes(values.notes);
      const bookInput = values.book ? resolve(values.book) : input;
      const project = values.project ? resolve(values.project) : projectFor(bookInput);
      // 档案已就绪时不抢项目锁：多集可以并行改编同一个制作项目。
      const reused = values.update ? null : await reuseArchive({ project, bookInput, source, overrides });
      let book; let cast; let chapters;
      if (reused) {
        log('复用已有通读档案，本集不占用项目锁。');
        book = reused.book; cast = reused.cast; chapters = source;
      } else {
        ({ book, cast, chapters } = await withProject(project, async () => {
          if (values.update) {
            const next = await updateBook({
              chapters: source, getSettings: () => textSettings(values, 'reader'), project, notes, seed: overrides, log,
            });
            return { ...next, cast: await projectCast(project, next.book, overrides) };
          }
          const existing = await loadBook(project, false);
          const partial = existing && !values.book && !values['refresh-plan'] && source.length < existing.chapters.length;
          const book = partial ? existing : await prepareBook({
            chapters: bookInput === input ? source : await readNovel(bookInput),
            getSettings: () => textSettings(values, 'reader'), project, notes, seed: overrides, log,
            refresh: values['refresh-plan'],
          });
          checkSource(book, source);
          return { book, chapters: source, cast: await projectCast(project, book, overrides) };
        }));
      }
      const chunks = chapterChunks(chapters, chunkSize, limit);
      log('准备改编 ' + chunks.length + ' 段原文。');
      const episode = await adaptNovel({ chunks, cast, book, sounds, settings, cache, title, notes, log });
      episode.production = { book: book.id, project: relative(out, project) || '.' };
      const scriptFile = join(out, 'episode.json');
      await saveJson(scriptFile, episode);
      log('剧本已写入 ' + scriptFile);
      const approvals = await loadApprovals(project, book.id);
      const pending = await writeReview(out, episode, book.report, approvals);
      log('出场角色清单 ' + join(out, 'voice-review.md') + '，待确认声线 ' + pending + ' 个。');
    });
    return;
  }
  const episode = validateEpisode(await loadJson(input), sounds);
  const context = await episodeProject(episode, input, values.project);
  if (command === 'cast-delta') {
    const delta = await emitDelta({ episode, report: context.report, settings: textSettings(values, 'writer'), log });
    const file = join(dirname(input), 'cast-delta.json');
    await saveJson(file, delta);
    log('人物表增量已写入 ' + file);
    return;
  }
  if (command !== 'render') {
    await voiceCommand(command, values, context, episode, out, input, sounds);
    return;
  }
  await withOutput(out, async () => {
    const config = minimaxSettings('speech', process.env, false);
    const record = await loadApprovals(context.project, context.book, config);
    const cast = confirmedCast(episode, record);
    const settings = { ...minimaxSettings('speech'), retry: false };
    await renderEpisode({ episode: { ...episode, cast }, assets, out, cache, settings, log });
    await writeReview(out, { ...episode, cast }, context.report, record, await renderedVoices(out, episode));
    log('成品已写入 ' + join(out, 'episode.mp3'));
  });
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
