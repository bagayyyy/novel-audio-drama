#!/usr/bin/env bash
# 串行渲染一个书目录下的各集。
# 用法：bash exp/render_queue.sh <书目录> [集名…]
#   例：bash exp/render_queue.sh output/某书
#       bash exp/render_queue.sh output/某书 第一集 第二集
# 不给集名时渲染该目录下全部「第X集」。同一输出目录不能并发渲染（会撞 .in-progress 锁），
# 并发还会加重 MiniMax 的 1002 限流，所以多集一律排队跑。
set -u
cd "$(dirname "$0")/.."

book="${1:-}"
if [ -z "$book" ]; then
  echo "用法：bash exp/render_queue.sh <书目录> [集名…]" >&2
  exit 1
fi
shift || true

if [ "$#" -gt 0 ]; then
  episodes=("$@")
else
  # 按中文数字集号排序（第一集…第十一集），目录名不是这个格式时按名称排序兜底。
  mapfile -t episodes < <(node -e "
const { readdirSync } = require('node:fs');
const digits = '零一二三四五六七八九';
const parse = (text) => {
  if (!text) return NaN;
  if (text === '十') return 10;
  const at = text.indexOf('十');
  if (at < 0) return text.length === 1 ? digits.indexOf(text) : NaN;
  return (at === 0 ? 1 : digits.indexOf(text[0])) * 10 + (at === text.length - 1 ? 0 : digits.indexOf(text[at + 1]));
};
const names = readdirSync(process.argv[1], { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && /^第.+集\$/.test(entry.name))
  .map((entry) => entry.name);
names.sort((a, b) => (parse(/^第(.+)集\$/.exec(a)?.[1]) - parse(/^第(.+)集\$/.exec(b)?.[1])) || a.localeCompare(b, 'zh-CN'));
console.log(names.join('\n'));
" "$book")
fi

if [ "${#episodes[@]}" -eq 0 ]; then
  echo "没有找到任何「第X集」目录：$book" >&2
  exit 1
fi

status=0
for ep in "${episodes[@]}"; do
  out="$book/$ep"
  echo "[队列] === $ep 开始 $(date +%H:%M:%S)"
  if node drama.mjs render "$out/episode.json" --out "$out" --confirm-charge; then
    echo "[队列] === $ep 完成 $(date +%H:%M:%S)"
  else
    echo "[队列] === $ep 失败（退出码 $?）$(date +%H:%M:%S)"
    status=1
  fi
done

echo "[队列] 全部结束 $(date +%H:%M:%S)"
exit "$status"
