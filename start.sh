#!/usr/bin/env bash
# 制图画布一键启动：在项目根目录起一个只绑定本机的静态服务器。
# 用法：./start.sh [端口]   （默认 8000）
set -euo pipefail

cd "$(dirname "$0")"

PORT="${1:-${PORT:-8000}}"

if command -v python3 >/dev/null 2>&1; then
  PY=python3
elif command -v python >/dev/null 2>&1; then
  PY=python
else
  echo "未找到 python3/python。本项目是纯静态站点，也可用任意静态服务器，例如：" >&2
  echo "  npx --yes serve ." >&2
  exit 1
fi

echo "============================================================"
echo " 制图画布 · 三条支流的山谷图"
echo " 静态服务器: $PY -m http.server $PORT --bind 127.0.0.1"
echo " 浏览器打开: http://localhost:${PORT}/index.html"
echo " 按 Ctrl+C 停止"
echo "============================================================"

exec "$PY" -m http.server "$PORT" --bind 127.0.0.1
