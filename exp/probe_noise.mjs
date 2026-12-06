// 量成品里「人声」和「句间空隙」的音量差，判断背景环境声到底有多大。
// 用法：node exp/probe_noise.mjs <集目录>（需要其中的 timeline.json 与 episode.mp3）
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('用法：node exp/probe_noise.mjs <集目录>');
  process.exit(1);
}
const timeline = JSON.parse(fs.readFileSync(path.join(dir, 'timeline.json'), 'utf8'));
const audio = path.join(dir, 'episode.mp3');
const RATE = 48000;

function pcm(startSec, durSec) {
  const raw = execFileSync('ffmpeg', [
    '-v', 'error', '-nostdin', '-ss', String(startSec), '-t', String(durSec),
    '-i', audio, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-',
  ], { maxBuffer: 1 << 28 });
  const out = new Float32Array(Math.floor(raw.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = raw.readInt16LE(i * 2) / 32768;
  return out;
}
const rms = (a) => Math.sqrt(a.reduce((s, v) => s + v * v, 0) / (a.length || 1));
const db = (v) => (v > 0 ? (20 * Math.log10(v)).toFixed(1) : '-inf');
const slice = (a, from, to) => a.subarray(Math.max(0, from), Math.min(a.length, to));

// 每种环境声各取第一场，量前 60 秒里「人声段」与「句间空隙段」的 RMS。
const ambiences = [...new Set(timeline.scenes.map((scene) => scene.ambience))];
for (const want of ambiences) {
  const scene = timeline.scenes.find((s) => s.ambience === want);
  if (!scene) continue;
  const lines = scene.events.filter((e) => e.type === 'line');
  const startSec = scene.start_ms / 1000;
  const durSec = Math.min(60, (scene.end_ms - scene.start_ms) / 1000);
  const data = pcm(startSec, durSec);
  const speech = [];
  const gaps = [];
  for (let i = 0; i < lines.length - 1; i += 1) {
    const a = lines[i].start_ms / 1000 - startSec;
    const b = lines[i].end_ms / 1000 - startSec;
    const next = lines[i + 1].start_ms / 1000 - startSec;
    if (b > durSec || next > durSec) break;
    if (b - a > 0.4) speech.push(rms(slice(data, Math.round((a + 0.15) * RATE), Math.round((b - 0.15) * RATE))));
    if (next - b > 0.25) gaps.push(rms(slice(data, Math.round((b + 0.05) * RATE), Math.round((next - 0.02) * RATE))));
  }
  const avg = (list) => (list.length ? list.reduce((s, v) => s + v, 0) / list.length : 0);
  console.log(`[ambience=${want}] ${scene.title}`);
  console.log(`  人声 RMS 均值 ${db(avg(speech))} dBFS（${speech.length} 段）`);
  console.log(`  空隙 RMS 均值 ${db(avg(gaps))} dBFS（${gaps.length} 段）`);
  console.log(`  人声比空隙高 ${(20 * Math.log10(avg(speech) / (avg(gaps) || 1e-9))).toFixed(1)} dB`);
}
