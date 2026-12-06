// 打印 episode.json 的结构与来源信息。
// 用法：node exp/inspect_episode.mjs <episode.json> [...]
import fs from 'node:fs/promises';

for (const file of process.argv.slice(2)) {
  const data = JSON.parse(await fs.readFile(file, 'utf8'));
  const events = data.events ?? [];
  const kinds = new Map();
  for (const event of events) kinds.set(event.type, (kinds.get(event.type) ?? 0) + 1);
  const lines = events.filter((event) => event.type === 'line');
  const speakers = new Map();
  for (const line of lines) speakers.set(line.speaker, (speakers.get(line.speaker) ?? 0) + 1);
  const meta = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'events' || key === 'cast') continue;
    meta[key] = typeof value === 'object' ? JSON.stringify(value).slice(0, 200) : value;
  }
  console.log('=== ' + file);
  console.log('meta:', meta);
  console.log('event kinds:', Object.fromEntries(kinds));
  console.log('speakers:', lines.length, JSON.stringify(Object.fromEntries(speakers)));
  console.log('first line:', JSON.stringify(lines[0]));
  console.log('sample keys:', Object.keys(lines[0] ?? {}).join(','));
}
