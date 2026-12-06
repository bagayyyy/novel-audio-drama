// 逐句量配音的基频与音色特征，查两件事：
//   1. 哪个角色的音色性别和角色不符；
//   2. 有没有「旁白句子用了主角的声音」这类串音。
// 只读本地缓存的 wav，不调用任何接口。
//
// 用法：node exp/probe_voice_gender.mjs <episode.json> <输出目录> [报告.json]
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { speechPayload } from '../lib/providers.mjs';
import { fingerprint, resolveVoice } from '../lib/project.mjs';

const [episodePath, outDir, reportPath] = process.argv.slice(2);
if (!episodePath || !outDir) {
  console.error('用法：node exp/probe_voice_gender.mjs <episode.json> <输出目录> [报告.json]');
  process.exit(1);
}
const episode = JSON.parse(readFileSync(episodePath, 'utf8'));
const base = { cn: 'https://api.minimax.cn/v1', global: 'https://api.minimax.io/v1' }[process.env.MINIMAX_REGION || 'cn'];
const model = process.env.MINIMAX_SPEECH_MODEL || 'speech-2.8-hd';
const cache = join(outDir, '.cache');

function readWav(file) {
  const raw = readFileSync(file);
  let offset = 12;
  let rate = 24000;
  let channels = 1;
  let bits = 16;
  let data = null;
  while (offset + 8 <= raw.length) {
    const tag = raw.toString('ascii', offset, offset + 4);
    const size = raw.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (tag === 'fmt ') {
      channels = raw.readUInt16LE(body + 2);
      rate = raw.readUInt32LE(body + 4);
      bits = raw.readUInt16LE(body + 14);
    } else if (tag === 'data') {
      data = raw.subarray(body, Math.min(raw.length, body + size));
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!data || bits !== 16) throw new Error('无法解析 wav：' + file);
  const frames = Math.floor(data.length / 2 / channels);
  const samples = new Float32Array(frames);
  for (let index = 0; index < frames; index += 1) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel += 1) sum += data.readInt16LE((index * channels + channel) * 2);
    samples[index] = sum / channels / 32768;
  }
  return { samples, rate };
}

function fft(re, im) {
  const size = re.length;
  for (let i = 1, j = 0; i < size; i += 1) {
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= size; len <<= 1) {
    const angle = (-2 * Math.PI) / len;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < size; start += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k += 1) {
        const a = start + k;
        const b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
}

const bandEdges = [];
for (let index = 0; index <= 20; index += 1) bandEdges.push(100 * Math.pow(38, index / 20));
const bands = bandEdges.length - 1;

function analyse(samples, rate) {
  // 降到 8 kHz 再分析：基频只看 60–400 Hz，音色看 100–3800 Hz。
  const factor = Math.max(1, Math.round(rate / 8000));
  const rate2 = rate / factor;
  const low = new Float32Array(Math.floor(samples.length / factor));
  for (let index = 0; index < low.length; index += 1) {
    let sum = 0;
    for (let k = 0; k < factor; k += 1) sum += samples[index * factor + k] || 0;
    low[index] = sum / factor;
  }
  const size = 512;
  const window = new Float32Array(size);
  for (let index = 0; index < size; index += 1) window[index] = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (size - 1));
  const frame = Math.round(rate2 * 0.04);
  const hop = Math.round(rate2 * 0.01);
  const minLag = Math.floor(rate2 / 400);
  const maxLag = Math.ceil(rate2 / 60);
  let peak = 0;
  for (let start = 0; start + frame <= low.length; start += hop) {
    let energy = 0;
    for (let index = 0; index < frame; index += 1) energy += low[start + index] ** 2;
    peak = Math.max(peak, Math.sqrt(energy / frame));
  }
  const pitches = [];
  const spectra = [];
  for (let start = 0; start + frame <= low.length; start += hop) {
    let energy = 0;
    for (let index = 0; index < frame; index += 1) energy += low[start + index] ** 2;
    const rms = Math.sqrt(energy / frame);
    if (rms < 0.012 || rms < peak * 0.12) continue;
    let zero = 0;
    for (let index = 0; index < frame; index += 1) zero += low[start + index] ** 2;
    if (zero <= 0) continue;
    const correlation = new Float32Array(maxLag + 1);
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let sum = 0;
      for (let index = 0; index + lag < frame; index += 1) sum += low[start + index] * low[start + index + lag];
      correlation[lag] = sum / zero;
      if (correlation[lag] > best) best = correlation[lag];
    }
    if (best < 0.45) continue;
    // 取第一个接近峰值的滞后，避免倍频程偏低。
    let lag = minLag;
    while (lag < maxLag && correlation[lag] < best * 0.9) lag += 1;
    pitches.push(rate2 / lag);
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let index = 0; index < size; index += 1) re[index] = (low[start + index] || 0) * window[index];
    fft(re, im);
    const bins = new Float64Array(bands);
    for (let band = 0; band < bands; band += 1) {
      const from = Math.max(1, Math.floor((bandEdges[band] / rate2) * size));
      const to = Math.min(size / 2, Math.ceil((bandEdges[band + 1] / rate2) * size));
      let sum = 0;
      for (let bin = from; bin < to; bin += 1) sum += re[bin] ** 2 + im[bin] ** 2;
      bins[band] = Math.log10(sum / Math.max(1, to - from) + 1e-12);
    }
    const mean = bins.reduce((sum, value) => sum + value, 0) / bands;
    for (let band = 0; band < bands; band += 1) bins[band] -= mean;
    spectra.push(bins);
  }
  if (pitches.length < 8) return null;
  const sorted = [...pitches].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  const vector = new Float64Array(bands);
  for (const bins of spectra) for (let band = 0; band < bands; band += 1) vector[band] += bins[band];
  for (let band = 0; band < bands; band += 1) vector[band] /= spectra.length;
  return { f0: median, low: sorted[Math.floor(sorted.length * 0.1)], high: sorted[Math.floor(sorted.length * 0.9)], vector };
}

const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
};

const lines = [];
let missing = 0;
for (const [sceneIndex, scene] of episode.scenes.entries()) {
  for (const event of scene.events) {
    if (event.type !== 'line') continue;
    const voice = resolveVoice(episode.cast, event.speaker);
    // 必须和渲染走同一套归一化（lib/project.mjs 的 parseScene），否则缓存键对不上：
    // 旁白的逐句情绪会被角色级情绪覆盖（默认 calm），台词空白也会被规整。
    const roleEmotion = episode.cast[event.speaker]?.emotion;
    const line = {
      ...event,
      text: String(event.text).replace(/[\r\n ]+/g, ' ').trim(),
      emotion: event.speaker === 'narrator'
        ? (roleEmotion ?? 'calm')
        : event.emotion === 'neutral' ? 'calm'
          : event.emotion && event.emotion !== 'auto' ? event.emotion
            : roleEmotion ?? 'auto',
    };
    const file = join(cache, 'speech', fingerprint([base, speechPayload(model, line, voice)]) + '.wav');
    const record = { index: lines.length + 1, scene: sceneIndex + 1, speaker: event.speaker, text: event.text, voice_id: voice.voice_id };
    if (!existsSync(file)) {
      missing += 1;
      record.missing = true;
      lines.push(record);
      continue;
    }
    const { samples, rate } = readWav(file);
    const features = analyse(samples, rate);
    if (!features) {
      record.tooShort = true;
      lines.push(record);
      continue;
    }
    record.f0 = Number(features.f0.toFixed(1));
    record.vector = Array.from(features.vector);
    lines.push(record);
  }
}

const usable = lines.filter((line) => line.f0);
const bySpeaker = new Map();
for (const line of usable) {
  if (!bySpeaker.has(line.speaker)) bySpeaker.set(line.speaker, []);
  bySpeaker.get(line.speaker).push(line);
}
const profiles = [];
for (const [speaker, group] of bySpeaker) {
  const centroid = new Array(bands).fill(0);
  for (const line of group) for (let band = 0; band < bands; band += 1) centroid[band] += line.vector[band];
  for (let band = 0; band < bands; band += 1) centroid[band] /= group.length;
  profiles.push({
    speaker,
    name: episode.cast[speaker]?.name ?? speaker,
    voice_id: group[0].voice_id,
    lines: group.length,
    f0: Number(median(group.map((line) => line.f0)).toFixed(1)),
    centroid,
  });
}
const distance = (line, profile) => {
  let sum = 0;
  for (let band = 0; band < bands; band += 1) sum += (line.vector[band] - profile.centroid[band]) ** 2;
  return Math.sqrt(sum / bands) + 0.5 * Math.abs(Math.log(line.f0 / profile.f0));
};
const reference = profiles.filter((profile) => profile.lines >= 5);
for (const profile of profiles) {
  const group = bySpeaker.get(profile.speaker);
  profile.own = group.map((line) => distance(line, profile));
  profile.ownMedian = Number(median(profile.own).toFixed(3));
}

const suspects = [];
for (const line of usable) {
  const own = profiles.find((profile) => profile.speaker === line.speaker);
  const ownDistance = distance(line, own);
  let nearest = null;
  let nearestDistance = Infinity;
  for (const profile of reference) {
    if (profile.speaker === line.speaker) continue;
    const value = distance(line, profile);
    if (value < nearestDistance) {
      nearestDistance = value;
      nearest = profile;
    }
  }
  line.ownDistance = Number(ownDistance.toFixed(3));
  line.nearest = nearest?.speaker;
  line.nearestDistance = Number(nearestDistance.toFixed(3));
  if (nearest && ownDistance > own.ownMedian * 2.5 && nearestDistance < ownDistance * 0.7) {
    suspects.push({
      index: line.index,
      scene: line.scene,
      speaker: line.speaker,
      text: line.text.slice(0, 40),
      f0: line.f0,
      ownDistance: line.ownDistance,
      nearest: nearest.speaker,
      nearestName: nearest.name,
      nearestF0: nearest.f0,
      nearestDistance: line.nearestDistance,
    });
  }
}

const gender = (f0) => (f0 < 150 ? '男声' : f0 > 185 ? '女声' : '存疑');
console.log('角色'.padEnd(12) + '音色'.padEnd(40) + '句数'.padEnd(6) + '基频中位'.padEnd(10) + '听感');
for (const profile of [...profiles].sort((a, b) => a.f0 - b.f0)) {
  console.log(
    profile.name.padEnd(12) + String(profile.voice_id).padEnd(40) + String(profile.lines).padEnd(6)
    + String(profile.f0).padEnd(10) + gender(profile.f0),
  );
}
console.log('缺缓存 ' + missing + ' 句；过短无法分析 ' + lines.filter((line) => line.tooShort).length + ' 句。');
console.log('疑似串音 ' + suspects.length + ' 句：');
for (const item of suspects.slice(0, 60)) {
  console.log(
    '  #' + item.index + ' 场' + item.scene + ' [' + item.speaker + ' ' + item.f0 + 'Hz] → 像 ' + item.nearestName
    + '（' + item.nearestF0 + 'Hz，距离 ' + item.nearestDistance + ' < ' + item.ownDistance + '）' + item.text,
  );
}
if (reportPath) {
  writeFileSync(reportPath, JSON.stringify({
    episode: episodePath,
    profiles: profiles.map(({ centroid, own, ...rest }) => rest),
    suspects,
    lines: lines.map(({ vector, ...rest }) => rest),
  }, null, 1));
  console.log('报告：' + reportPath);
}
