import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { access, copyFile, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { synthesize, speechPayload, displayText } from './providers.mjs';
import { fingerprint, resolveVoice, saveJson, writeAtomic } from './project.mjs';

const sampleRate = 24000;
const frames = (ms) => Math.round(ms * sampleRate / 1000);
const ms = (samples) => Math.round(samples * 1000 / sampleRate);

// 环境底噪只留极小一点：0.045 时句间只比旁白低 9 dB、嘶声明显；
// 0.004 时句间约低 29 dB、说话时约低 38 dB，听不出来但不会变成数字静音。
// 需要微调用环境变量 DRAMA_BED_LEVEL（旁白 0.11、角色 0.145 可作参照）。
const bedLevel = Number(process.env.DRAMA_BED_LEVEL) || 0.004;

// 部分沙箱环境禁止 Node 为子进程创建管道（spawnSync 返回 EPERM）。
// 这里先走默认的管道模式；一旦被拒绝，改用文件承接输出，整条流水线不中断。
let pipeBlocked = false;

function spawnMedia(program, args, options = {}) {
  const base = { windowsHide: true, maxBuffer: 20 * 1024 * 1024, ...options };
  if (!pipeBlocked) {
    const result = spawnSync(program, args, base);
    if (!result.error || result.error.code !== 'EPERM') return result;
    pipeBlocked = true;
  }
  return spawnSync(program, args, { ...base, stdio: ['ignore', 'inherit', 'inherit'] });
}

function runMedia(program, args, options = {}) {
  const result = spawnMedia(program, args, options);
  if (result.error?.code === 'ENOENT') throw new Error('找不到 ' + program + '。请安装 FFmpeg 并加入 PATH。');
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(program + ' 处理失败。' + (result.stderr?.toString('utf8').trim().slice(-600) || '（退出码 ' + result.status + '，详细信息见日志）'));
  return result.stdout ?? Buffer.alloc(0);
}

// 管道不可用时，用 cmd 重定向把命令的标准输出写进文件。
function runMediaToFile(program, args, target, options = {}) {
  const command = [program, ...args, '>', '"' + target + '"'].join(' ');
  return runMedia('cmd.exe', ['/d', '/c', command], options);
}

export function mediaCheck() {
  for (const program of ['ffmpeg', 'ffprobe']) runMedia(program, ['-version']);
}

function withMediaPath(path, use) {
  const name = basename(path);
  if (process.platform !== 'win32' || (path.length < 230 && /^[a-z0-9][a-z0-9_. -]*$/i.test(name))) {
    return use(name, dirname(path));
  }
  // Older Windows builds of FFmpeg have limits on long paths and non-ASCII filenames.
  const temp = mkdtempSync(join(tmpdir(), 'drama-media-'));
  const safeName = 'input' + extname(path).toLowerCase().replace(/[^a-z0-9.]/g, '');
  try {
    copyFileSync(path, join(temp, safeName));
    return use(safeName, temp);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function audioDuration(path) {
  const output = withMediaPath(path, (name, cwd) => {
    if (!pipeBlocked) {
      return runMedia('ffprobe', [
        '-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', './' + name,
      ], { cwd });
    }
    // 管道不可用：把文件复制到纯 ASCII 临时目录，再用 cmd 重定向承接输出。
    const temp = mkdtempSync(join(tmpdir(), 'drama-probe-'));
    try {
      const safe = 'input' + extname(path).toLowerCase().replace(/[^a-z0-9.]/g, '');
      copyFileSync(path, join(temp, safe));
      const target = join(temp, 'duration.txt');
      runMediaToFile('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', './' + safe], target, { cwd: temp });
      return readFileSync(target);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
  const seconds = Number(output.toString('utf8').trim());
  if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('无法读取音频时长。');
  return seconds;
}

function decode(file, seconds) {
  const raw = withMediaPath(file, (name, cwd) => {
    // 管道不可用时改为落到临时文件，再读回 PCM。
    const temp = mkdtempSync(join(tmpdir(), 'drama-pcm-'));
    const target = join(temp, 'pcm.s16');
    try {
      runMedia('ffmpeg', [
        '-v', 'error', '-nostdin', '-i', './' + name, '-t', String(seconds), '-vn',
        '-ar', String(sampleRate), '-ac', '1', '-f', 's16le', target,
      ], { cwd });
      return readFileSync(target);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
  if (!raw.length) throw new Error('音频为空：' + file);
  const samples = new Float32Array(Math.floor(raw.length / 2));
  for (let index = 0; index < samples.length; index += 1) samples[index] = raw.readInt16LE(index * 2) / 32768;
  return samples;
}

function noiseGenerator(seed) {
  return () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
    return seed / 2147483648 - 1;
  };
}

const ambienceSettings = {
  room: [0.03, 0.08, 0.20, 64],
  rain: [0.22, 0.22, 0.42, 117],
  wind: [0.015, 0.10, 0.56, 171],
  night: [0.05, 0.07, 0.30, 44],
  street: [0.03, 0.09, 0.54, 71],
};

function syntheticBed(id) {
  const [brightness, hissLevel, body, seed] = ambienceSettings[id];
  // 高频嘶声最刺耳：压到四分之一，剩下的以低频房间感为主。
  const hiss = hissLevel * 0.25;
  const noise = noiseGenerator(seed);
  let low = 0;
  let mid = 0;
  return Float32Array.from({ length: frames(10000) }, (_, sample) => {
    const raw = noise();
    low += (raw - low) * 0.016;
    mid += (raw - mid) * brightness;
    const t = sample / sampleRate;
    const swell = 0.65 + 0.35 * Math.sin(t * 1.6) ** 2;
    const buzz = id === 'night' ? 0.015 * Math.sin(2 * Math.PI * 2960 * t) * Math.max(0, Math.sin(13 * t)) ** 6 : 0;
    return (hiss * (raw - mid) + body * mid + 0.4 * low) * swell + buzz;
  });
}

const effectSettings = {
  steps: [870, [0, 290, 610], 84, 16],
  knock: [690, [0, 175, 358], 195, 26],
  door: [720, [0, 145, 420], 114, 11],
  paper: [470, [0, 90, 231, 318], 660, 16],
  phone: [810, [0, 330], 780, 8],
  thud: [510, [0], 62, 12],
};

function syntheticEffect(id) {
  const [length, pulses, frequency, decay] = effectSettings[id];
  const noise = noiseGenerator(length);
  return Float32Array.from({ length: frames(length) }, (_, i) => {
    const random = noise();
    return pulses.reduce((sum, pulse) => {
      const t = (i - frames(pulse)) / sampleRate;
      if (t < 0 || t > 0.38) return sum;
      const tone = Math.sin(2 * Math.PI * frequency * (t - 0.28 * t * t));
      const overtone = id === 'phone' ? 0.35 * Math.sin(2 * Math.PI * 1030 * t) : 0;
      const grit = id === 'paper' ? 0.75 : id === 'phone' ? 0.0 : 0.18;
      return sum + (0.42 * tone + overtone + grit * random)
        * Math.min(1, t * 240) * Math.exp(-decay * t) * Math.min(1, (0.38 - t) * 50);
    }, 0);
  });
}

function normalizedGain(samples, target, maxPeak, maxGain) {
  let power = 0;
  let peak = 0;
  for (const sample of samples) {
    power += sample * sample;
    peak = Math.max(peak, Math.abs(sample));
  }
  if (!peak) return 0;
  return Math.min(maxGain, target / Math.sqrt(power / samples.length), maxPeak / peak);
}

function wavHeader(dataBytes, channels) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(dataBytes + 36, 4);
  header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(dataBytes, 40);
  return header;
}

function loopingTrack(samples, target, phase) {
  if (!samples) return () => 0;
  const gain = normalizedGain(samples, target, 0.18, 2);
  const crossfade = Math.min(frames(120), Math.floor(samples.length / 3));
  const cycle = samples.length - crossfade;
  return (frame) => {
    const i = frame + phase;
    const index = i % cycle;
    if (i < cycle || index >= crossfade) return samples[index] * gain;
    const blend = index / crossfade;
    return (samples[index + cycle] * (1 - blend) + samples[index] * blend) * gain;
  };
}

// Windows, macOS and Linux Node builds on supported desktop CPUs are little-endian.
function mixScene(tracks, length, bed, music, phase) {
  const data = Buffer.alloc(length * 4);
  const stereo = new Int16Array(data.buffer, data.byteOffset, data.length / 2);
  const ambienceAt = loopingTrack(bed, bedLevel, phase);
  const musicAt = loopingTrack(music, 0.045, phase);
  let nextTrack = 0;
  let duck = 1;
  const fade = frames(160);
  const smooth = 1 / frames(90);

  for (let i = 0; i < length; i += 1) {
    if (nextTrack < tracks.length && i >= tracks[nextTrack].end) nextTrack += 1;
    const track = tracks[nextTrack];
    const active = track && i >= track.start && i < track.end;
    duck += ((active && track.type === 'line' ? 0.35 : 1) - duck) * smooth;
    const foreground = active ? track.samples[i - track.start] * track.gain : 0;
    const underlying = (ambienceAt(i) + musicAt(i)) * duck * Math.min(1, i / fade, (length - 1 - i) / fade);
    const pan = active ? track.pan : 0;
    stereo[i * 2] = Math.round(Math.max(-1, Math.min(1, foreground * (1 - pan) + underlying)) * 32767);
    stereo[i * 2 + 1] = Math.round(Math.max(-1, Math.min(1, foreground * (1 + pan) + underlying)) * 32767);
  }
  return Buffer.concat([wavHeader(data.length, 2), data]);
}

async function loadVoice(cache, settings, event, voice) {
  const payload = speechPayload(settings.model, event, voice);
  const file = join(cache, 'speech', fingerprint([settings.base, payload]) + '.wav');
  let reused = true;
  try {
    await access(file);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await writeAtomic(file, await synthesize(settings, payload));
    reused = false;
  }
  return { samples: decode(file, 180), reused };
}

function formatTime(msValue) {
  const fields = [
    Math.floor(msValue / 3_600_000), Math.floor(msValue / 60_000) % 60, Math.floor(msValue / 1000) % 60,
  ];
  return fields.map((n) => String(n).padStart(2, '0')).join(':') + ',' + String(msValue % 1000).padStart(3, '0');
}

// 整集近千句台词，串行合成要几十分钟；先按并发补齐缺失的配音缓存，
// 主循环随后直接命中缓存，合成失败仍会在主循环里报错。
// 1002 是账号侧的并发或频率限制，服务端直接拒绝、不会计费；
// 退避后重试比让整集渲染失败划算。
async function synthesizeWithBackoff(settings, payload, log, attempts = 8) {
  let delay = 5000;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await synthesize(settings, payload);
    } catch (error) {
      if (error?.code !== 'API_1002' || attempt >= attempts) throw error;
      log('MiniMax 返回 1002，' + Math.round(delay / 1000) + ' 秒后重试（第 ' + attempt + ' 次）。');
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 30000);
    }
  }
}

async function prefetchSpeech({ episode, cache, settings, log, limit = 2 }) {
  const { cast } = episode;
  const todo = [];
  const seen = new Set();
  for (const scene of episode.scenes) {
    for (const event of scene.events) {
      if (event.type !== 'line') continue;
      const voice = resolveVoice(cast, event.speaker);
      const payload = speechPayload(settings.model, event, voice);
      const key = fingerprint([settings.base, payload]);
      if (seen.has(key)) continue;
      seen.add(key);
      const file = join(cache, 'speech', key + '.wav');
      try {
        await access(file);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        todo.push({ file, payload });
      }
    }
  }
  if (!todo.length) return 0;
  log('待合成配音 ' + todo.length + ' 条，并发 ' + Math.min(limit, todo.length) + '。');
  let cursor = 0;
  let done = 0;
  let failure;
  const worker = async () => {
    while (!failure && cursor < todo.length) {
      const item = todo[cursor];
      cursor += 1;
      try {
        await writeAtomic(item.file, await synthesizeWithBackoff(settings, item.payload, log));
        done += 1;
        if (done % 20 === 0 || done === todo.length) log('已合成配音 ' + done + '/' + todo.length);
      } catch (error) {
        failure ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, todo.length) }, worker));
  if (failure) throw failure;
  return todo.length;
}

export async function renderEpisode({ episode, assets, out, cache, settings, log }) {
  mediaCheck();
  const { cast } = episode;
  const positions = new Map(Object.keys(cast).filter((id) => id !== 'narrator').map((id, index) => [id, [-0.08, 0.08, 0][index % 3]]));
  const temporary = await mkdtemp(join(tmpdir(), 'drama-mix-'));
  const subtitles = [];
  const timeline = [];
  const tracksOnDisk = [];
  const soundCache = new Map();
  let elapsed = 0;
  let lineIndex = 0;
  const count = episode.scenes.reduce((sum, scene) => sum + scene.events.filter((event) => event.type === 'line').length, 0);
  const cue = (kind, id) => {
    if (id === 'none') return null;
    const key = kind + ':' + id;
    if (!soundCache.has(key)) {
      const file = assets[kind].get(id);
      const samples = file ? decode(file, kind === 'effects' ? 15 : 180)
        : kind === 'ambience' ? syntheticBed(id) : syntheticEffect(id);
      soundCache.set(key, samples);
    }
    return soundCache.get(key);
  };

  try {
    await prefetchSpeech({ episode, cache, settings, log });
    for (const [index, scene] of episode.scenes.entries()) {
      const tracks = [];
      const start = elapsed;
      let cursor = frames(450);
      for (const event of scene.events) {
        const line = event.type === 'line';
        let samples;
        let voiceId;
        if (line) {
          lineIndex += 1;
          try {
            const voice = resolveVoice(cast, event.speaker);
            const audio = await loadVoice(cache, settings, event, voice);
            samples = audio.samples;
            voiceId = voice.voice_id;
            log((audio.reused ? '复用配音 ' : '配音完成 ') + lineIndex + '/' + count);
          } catch (error) {
            throw new Error('第 ' + (index + 1) + ' 场，第 ' + lineIndex + '/' + count + ' 句。' + error.message);
          }
        } else {
          samples = cue('effects', event.id);
        }
        const end = cursor + samples.length;
        const span = { start_ms: ms(elapsed + cursor), end_ms: ms(elapsed + end) };
        if (line) subtitles.push({ ...span, speaker: event.speaker, text: displayText(event.text) });
        // 旁白要压在角色下面：单独降两成多增益，听感才像画外音而不是第三个角色。
        const narration = line && event.speaker === 'narrator';
        tracks.push({
          ...event, ...span, samples, start: cursor, end, voice_id: voiceId,
          gain: normalizedGain(samples, line ? (narration ? 0.11 : 0.145) : 0.075,
            line ? (narration ? 0.62 : 0.79) : 0.32, line ? 4 : 2),
          pan: line ? positions.get(event.speaker) ?? 0 : 0,
        });
        cursor = end + frames(event.gap_ms);
        if (cursor > sampleRate * 1200) throw new Error('单场超过 20 分钟。请把场景拆小。');
      }
      const length = cursor + frames(350);
      elapsed += length;
      timeline.push({
        title: scene.title, ambience: scene.ambience, music: scene.music, start_ms: ms(start), end_ms: ms(elapsed),
        events: tracks.map(({ samples, start, end, gain, pan, ...event }) => event),
      });
      const name = 'scene-' + String(index + 1).padStart(5, '0') + '.wav';
      await writeFile(join(temporary, name), mixScene(
        tracks, length, cue('ambience', scene.ambience), cue('music', scene.music), start,
      ));
      tracksOnDisk.push("file '" + name + "'");
    }
    await writeFile(join(temporary, 'concat.txt'), tracksOnDisk.join('\n') + '\n');
    const title = episode.title.replace(/\s+/g, ' ').replace(/[\\;#=]/g, '\\$&');
    await writeFile(join(temporary, 'metadata.txt'), ';FFMETADATA1\ntitle=' + title + '\n');
    const master = join(temporary, 'episode.mp3');
    runMedia('ffmpeg', [
      '-v', 'error', '-nostdin', '-y', '-f', 'concat', '-safe', '1', '-i', 'concat.txt',
      '-f', 'ffmetadata', '-i', 'metadata.txt', '-map_metadata', '1',
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11', '-ar', '48000', '-ac', '2', '-c:a', 'libmp3lame',
      '-b:a', '192k', 'episode.mp3',
    ], { cwd: temporary });
    const srt = subtitles.map((line, index) => [
      index + 1, formatTime(line.start_ms) + ' --> ' + formatTime(line.end_ms),
      cast[line.speaker].name.replace(/\s+/g, ' ') + '：' + line.text,
    ].join('\n')).join('\n\n') + '\n';
    const pending = join(out, '.episode.mp3.tmp');
    try {
      await copyFile(master, pending);
      await writeAtomic(join(out, 'episode.srt'), srt);
      await saveJson(join(out, 'timeline.json'), { title: episode.title, duration_ms: ms(elapsed), scenes: timeline });
      await rename(pending, join(out, 'episode.mp3'));
    } finally {
      await rm(pending, { force: true });
    }
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}
