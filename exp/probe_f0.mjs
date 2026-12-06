// 估算若干音频文件的基频中位数，用来判断试听音色是男声还是女声。
// 用法：node exp/probe_f0.mjs 文件1.wav [文件2.wav ...]
// 只读，不联网，不计费。
import { spawnSync } from 'node:child_process';

function pcm8k(file) {
  const run = spawnSync('ffmpeg', ['-v', 'error', '-nostdin', '-i', file, '-ac', '1', '-ar', '8000', '-f', 's16le', '-'],
    { maxBuffer: 1 << 28 });
  if (run.status !== 0) throw new Error('ffmpeg 读取失败：' + file + ' ' + String(run.stderr));
  const buf = run.stdout;
  const out = new Float32Array(Math.floor(buf.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = buf.readInt16LE(i * 2) / 32768;
  return out;
}

function medianF0(samples) {
  const frame = 640; // 80ms
  const hop = 320;
  const minLag = Math.floor(8000 / 400);
  const maxLag = Math.floor(8000 / 60);
  const values = [];
  for (let start = 0; start + frame + maxLag < samples.length; start += hop) {
    let energy = 0;
    for (let i = 0; i < frame; i += 1) energy += samples[start + i] ** 2;
    if (Math.sqrt(energy / frame) < 0.02) continue; // 静音帧跳过
    let best = 0;
    let bestLag = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let sum = 0;
      for (let i = 0; i < frame; i += 1) sum += samples[start + i] * samples[start + i + lag];
      const norm = sum / (frame - lag);
      if (norm > best) { best = norm; bestLag = lag; }
    }
    if (bestLag && best / (energy / frame) > 0.45) values.push(8000 / bestLag);
  }
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  return { median: values[Math.floor(values.length / 2)], frames: values.length };
}

for (const file of process.argv.slice(2)) {
  const samples = pcm8k(file);
  const f0 = medianF0(samples);
  const seconds = (samples.length / 8000).toFixed(2);
  if (!f0) { console.log(file + '：有效帧不足，无法判断（' + seconds + 's）'); continue; }
  const label = f0.median < 165 ? '男声' : '女声';
  console.log(file + '：' + seconds + 's，基频中位 ' + f0.median.toFixed(1) + ' Hz（' + f0.frames + ' 帧）→ ' + label);
}
