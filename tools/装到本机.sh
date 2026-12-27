#!/bin/bash
# 把工具箱装到 <工作区>/history/tools/。重复跑是安全的（覆盖同名文件）。
#   bash 装到本机.sh [目标目录]      （默认 ${WS:-/sdcard/dsh}/history/tools）
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
WS="${WS:-/sdcard/dsh}"
dest="${1:-$WS/history/tools}"
mkdir -p "$dest"
for f in "$here"/*.sh "$here"/*.py "$here"/*.mjs "$here"/*.cjs; do
  [ -f "$f" ] || continue
  cp "$f" "$dest/$(basename "$f")" && echo "装 $(basename "$f")"
done
echo "工具箱已装到 $dest"
