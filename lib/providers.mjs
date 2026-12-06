import { readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { deliveryModify } from './project.mjs';

const textParameters = {
  minimax: { budgets: [32768, 65536], options: { reasoning_split: true } },
  deepseek: { budgets: [8192], options: { response_format: { type: 'json_object' }, thinking: { type: 'disabled' } } },
};

// 可选：不想把密钥写进 .env 时，用 DSH_CREDENTIALS_FILE 指向一个 YAML 凭据文件，
// 程序只从中取 MiniMax 的 key，取不到就安静地退回环境变量。
// 不设置这个变量时完全不读任何凭据文件。
function credentialsKey(env = process.env) {
  const path = env.DSH_CREDENTIALS_FILE?.trim();
  if (!path) return undefined;
  const names = env.MINIMAX_REGION?.trim() === 'global'
    ? ['MINIMAX_GLOBAL_API_KEY', 'MINIMAX_CN_API_KEY']
    : ['MINIMAX_CN_API_KEY', 'MINIMAX_GLOBAL_API_KEY'];
  try {
    const text = readFileSync(path, 'utf8');
    for (const name of names) {
      const match = text.match(new RegExp('^\\s*' + name + '\\s*:\\s*(.+)$', 'm'));
      const value = match?.[1]?.trim().replace(/^["']|["']$/g, '');
      if (value) return value;
    }
  } catch {
    // 读不到凭据文件就当没有，不在这里报错。
  }
  return undefined;
}

export function minimaxSettings(need, env = process.env, requireKey = true) {
  const region = env.MINIMAX_REGION?.trim() || 'cn';
  const base = { cn: 'https://api.minimax.cn/v1', global: 'https://api.minimax.io/v1' }[region];
  if (!base) throw new Error('MINIMAX_REGION 应为 cn 或 global。');
  const speech = need !== 'text';
  const key = (speech ? env.MINIMAX_SPEECH_API_KEY?.trim() : '') || env.MINIMAX_API_KEY?.trim() || credentialsKey(env);
  if (!key && requireKey) throw new Error(speech ? '请设置 MINIMAX_API_KEY 或 MINIMAX_SPEECH_API_KEY。' : '请设置 MINIMAX_API_KEY。');
  return {
    base, key,
    model: speech
      ? env.MINIMAX_SPEECH_MODEL?.trim() || 'speech-2.8-hd'
      : env.MINIMAX_TEXT_MODEL?.trim() || 'MiniMax-M3.1-Flash',
  };
}

export function writerSettings(provider, env = process.env) {
  if (provider === 'minimax') return { provider, ...minimaxSettings('text', env) };
  if (provider !== 'deepseek') throw new Error('TEXT_PROVIDER 应为 minimax 或 deepseek。');
  const key = env.DEEPSEEK_API_KEY?.trim();
  if (!key) throw new Error('选择 DeepSeek 处理文本时，请设置 DEEPSEEK_API_KEY。');
  return { provider, key, base: 'https://api.deepseek.com', model: env.DEEPSEEK_MODEL?.trim() || 'deepseek-flash' };
}

async function post(settings, endpoint, payload, service, retry = true, timeoutMs = 180_000) {
  const multipart = payload instanceof FormData;
  const headers = { Authorization: 'Bearer ' + settings.key };
  if (!multipart) headers['Content-Type'] = 'application/json';
  const body = multipart ? payload : JSON.stringify(payload);
  for (let attempt = 0; ; attempt += 1) {
    let response;
    try {
      response = await fetch(settings.base + endpoint, {
        method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs), redirect: 'error',
      });
    } catch (error) {
      throw new Error(service + ' 连接失败或超时。检查网络后可以重跑，已保存的内容会复用。', { cause: error });
    }
    if ([429, 502, 503, 504].includes(response.status) && retry && attempt < 2) {
      const seconds = Number(response.headers.get('retry-after'));
      const delay = seconds > 0 ? Math.min(seconds, 30) * 1000 : 2000 * 2 ** attempt;
      settings.log?.(service + ' HTTP ' + response.status + '，' + (delay / 1000) + ' 秒后重试。');
      await response.body?.cancel().catch(() => {});
      await sleep(delay);
      continue;
    }
    if (!response.ok) {
      if ([400, 413, 422].includes(response.status)) {
        const error = await response.json().catch(() => ({}));
        if (response.status === 413 || /context.length|maximum.context|max.prompt|too many tokens|input.{0,20}too long|context window|上下文.{0,15}(超|过长)/i
          .test(String(error?.error?.code) + ' ' + String(error?.error?.message ?? error?.base_resp?.status_msg))) {
          throw Object.assign(new Error(service + ' 超出接口上下文容量。'), { code: 'CONTEXT_LIMIT' });
        }
      }
      const hint = [401, 403].includes(response.status) ? '，请检查密钥、账号地区及接口权限' : '';
      throw new Error(service + ' HTTP ' + response.status + hint + '。');
    }
    const data = await response.json().catch(() => { throw new Error(service + ' 返回的数据无法解析。'); });
    const code = data?.base_resp?.status_code;
    if (code === 1002 && retry && attempt < 4) {
      // 1002 多半是账号侧的并发或频率限制，退避后重试比直接失败划算。
      const delay = 2000 * 2 ** attempt;
      settings.log?.(service + ' 返回 1002（并发或频率限制），' + (delay / 1000) + ' 秒后重试。');
      await sleep(delay);
      continue;
    }
    if (code && code !== 0) {
      const detail = String(data?.base_resp?.status_msg ?? '').trim();
      throw Object.assign(new Error(service + ' 返回错误码 ' + Number(code) + (detail ? '（' + detail + '）' : '') + '。请在控制台检查接口权限和额度。'), { code: 'API_' + Number(code) });
    }
    return data;
  }
}

export async function writeScene(settings, messages, reading = false) {
  const deepseek = settings.provider === 'deepseek';
  const { budgets, options } = textParameters[deepseek ? 'deepseek' : 'minimax'];
  const service = (deepseek ? 'DeepSeek ' : 'MiniMax ') + (reading ? '通读' : '剧本');
  for (const [index, max_tokens] of budgets.entries()) {
    const data = await post(settings, '/chat/completions', {
      model: settings.model, messages, stream: false, max_tokens, ...options,
      ...(/^MiniMax-M3\.1-Flash$/i.test(settings.model) ? { reasoning_effort: 'low' } : {}),
    }, service, true, reading ? 900_000 : 300_000);
    const choice = data.choices?.[0];
    const message = typeof choice?.message?.content === 'string' ? choice.message.content.trim() : '';
    const atLimit = choice?.finish_reason === 'length';
    if (atLimit && message.length < 50) {
      if (index + 1 === budgets.length) {
        return { error: service + ' 的推理耗尽了输出预算（' + max_tokens + ' token）。', code: 'REASONING_LIMIT' };
      }
      settings.log?.(service + ' 推理耗尽 ' + max_tokens + ' token，将用 ' + budgets[index + 1] + ' token 重试当前片段。');
      continue;
    }
    if (!message) return { error: '模型没有返回有效的 JSON 正文。' };
    try {
      const json = message.replace(/^\x60{3}(?:json)?\s*/i, '').replace(/\s*\x60{3}$/, '');
      return { scene: JSON.parse(json) };
    } catch {
      const reason = atLimit ? '模型正文输出被截断。' : '模型输出无法解析为 JSON。';
      return { error: reason + '上次输出末尾 ' + message.slice(-300), truncated: atLimit };
    }
  }
}

// 语气词标签：MiniMax speech-2.8 支持，写进文本里能显著降低机械朗读感。
const TAG_PATTERN = /\((laughs|chuckle|coughs|clear-throat|groans|breath|pant|inhale|exhale|gasps|sniffs|sighs|snorts|burps|lip-smacking|humming|hissing|emm|sneezes)\)/;
// 停顿标记：<#0.3#> 表示插入 0.3 秒停顿。
const PAUSE_PATTERN = /<#(\d+(?:\.\d{1,2})?)#>/;

// 展示用文本：去掉语气标签和停顿标记，字幕和剧本稿里不能出现这些符号。
export function displayText(text) {
  return String(text ?? '')
    .replace(new RegExp(TAG_PATTERN.source, 'g'), ' ')
    .replace(new RegExp(PAUSE_PATTERN.source, 'g'), ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
}

export function speechPayload(model, line, voice) {
  const voice_setting = { voice_id: voice.voice_id, speed: voice.speed, pitch: voice.pitch, vol: 1 };
  // 情绪由 parseScene 算好（角色级情绪已经并进来）；旁白没指定时保持平实克制。
  const resolved = line.emotion === 'neutral' ? 'calm' : line.emotion;
  const emotion = resolved && resolved !== 'auto'
    ? resolved
    : line.speaker === 'narrator' ? 'calm' : resolved;
  // 只有明确的情绪才写入 emotion；auto 交给模型自己判断，比强行 calm 更有生气。
  if (emotion && emotion !== 'auto') voice_setting.emotion = emotion;
  const payload = {
    model, text: line.text, stream: false, language_boost: 'Chinese',
    output_format: 'hex', voice_setting,
    audio_setting: { sample_rate: 24000, format: 'wav', channel: 1 },
  };
  // 语气标签和停顿标记留在正文里才生效，但实测它们不影响正规化：
  // quality 模式下 (breath) 仍然多出 0.6 秒、<#1.5#> 仍然多出 2.15 秒。
  // 所以正文无条件走 quality，标点和数字的发音不会被降级。
  payload.text_normalization_mode = 'quality';
  // 声音效果器：削掉过亮的硬边，让音色更像真人说话。
  const modify = deliveryModify(voice.delivery);
  if (modify) payload.voice_modify = modify;
  return payload;
}

export async function synthesize(settings, payload) {
  const data = await post(settings, '/t2a_v2', payload, 'MiniMax 配音', settings.retry !== false);
  const hex = data.data?.audio;
  if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[\da-f]+$/i.test(hex)) {
    throw new Error('MiniMax 配音接口没有返回有效音频。');
  }
  const wav = Buffer.from(hex, 'hex');
  if (wav.length <= 44 || wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('MiniMax 返回的 WAV 文件无法识别。');
  }
  return wav;
}

export async function cloneVoice(settings, source, voiceId) {
  const extension = extname(source).toLowerCase();
  const types = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav' };
  if (!types[extension]) throw new Error('音色样本应为 MP3、M4A 或 WAV。');
  if ((await stat(source)).size > 20_000_000) throw new Error('音色样本应小于 20 MB。');
  if (!/^[a-z][a-z\d_-]{6,254}[a-z\d]$/i.test(voiceId)) {
    throw new Error('音色 ID 需为 8 至 256 位，英文开头，只含英文字母、数字、下划线和连字符，末位为字母或数字。');
  }
  const form = new FormData();
  form.append('purpose', 'voice_clone');
  form.append('file', new Blob([await readFile(source)], { type: types[extension] }), 'sample' + extension);
  const upload = await post(settings, '/files/upload', form, 'MiniMax 音色上传', false);
  const file_id = upload.file?.file_id;
  if (typeof file_id !== 'number' && typeof file_id !== 'string') throw new Error('MiniMax 未返回音色样本 ID。');
  await post(settings, '/voice_clone', { file_id, voice_id: voiceId, need_noise_reduction: true }, 'MiniMax 音色复刻', false);
  return voiceId;
}

export async function designVoice(settings, prompt, previewText) {
  const data = await post(settings, '/voice_design', { prompt, preview_text: previewText }, 'MiniMax 音色设计', false);
  if (typeof data.voice_id !== 'string' || !data.voice_id.trim()) throw new Error('MiniMax 未返回设计音色 ID。');
  const hex = data.trial_audio;
  const audio = typeof hex === 'string' && hex.length % 2 === 0 && /^[\da-f]+$/i.test(hex)
    ? Buffer.from(hex, 'hex') : null;
  return { id: data.voice_id, audio };
}
