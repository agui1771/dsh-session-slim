#!/bin/bash
# 在写吗 —— 判「现在到底有没有人在往这个会话文件里写」。
#
# 用法: bash 在写吗.sh <会话文件.v4.jsonl.zstd>
#
# 三条判据，按可靠度排（2026-12-10 鲸鲸/小Q 两台机器上实测回礼）：
#   ① 文件 20 秒不涨字节   ← 最硬，用它
#   ② /proc/*/fd 里有没有它 ← 次之（进程还在，但可能已经关了写句柄）
#   ③ session.lock 存在与否 ← 只当参考，**它是个 0 字节空文件，存在不代表有人在写**
#
# 判定：三条都不像在写，才回「不像在写」。有任何一条像，一律回「先别动」。
set -u
f="${1:-}"
if [ -z "$f" ] || [ ! -f "$f" ]; then
  echo "用法: bash 在写吗.sh <会话文件.v4.jsonl.zstd>"; exit 1
fi

f="$(cd "$(dirname "$f")" && pwd)/$(basename "$f")"
size1=$(stat -c%s "$f" 2>/dev/null || echo 0)
sleep 20
size2=$(stat -c%s "$f" 2>/dev/null || echo 0)
if [ "$size2" -ne "$size1" ]; then
  echo "在写：20 秒里涨了 $((size2 - size1)) 字节（$size1 → $size2）。先别动。"; exit 0
fi

if ls -l /proc/*/fd/* 2>/dev/null | grep -qF "$f"; then
  echo "不像在写：20 秒没涨，但仍有进程开着它（可能只是读着）。要动就先把 DSH 停在 App 里。"; exit 0
fi

if [ -e "$(dirname "$f")/session.lock" ]; then
  echo "不像在写：20 秒没涨（$size2 字节），无进程打开；session.lock 存在但那是空文件，不算证据。"
else
  echo "不像在写：20 秒没涨（$size2 字节），无进程打开。"
fi
