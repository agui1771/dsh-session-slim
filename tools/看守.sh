#!/bin/bash
# 会话看守：看一眼正在用的会话有多大，到线就自动出一个瘦身包（不装）。
#
#   bash 看守.sh [阈值MB，默认 8]
#
# 为什么不自动装：装必须停掉 DSH 才能换文件，而 DSH 停了这条会话也停了。
# 所以这里只做「自动出包 + 告诉你三条命令」，切换永远是人按的。
#
# 出包是只读源文件 + 另存副本，随时可以删，不会碰正在用的那份。
set -eu

here="$(cd "$(dirname "$0")" && pwd)"
TH="${1:-8}"
WS="${WS:-/sdcard/dsh}"
OUTROOT="$WS/history/slim-out"
mkdir -p "$OUTROOT"

# 找当前正在写的会话文件（最近修改的那个）
LIVE="$(ls -t "$HOME"/.dsh/sessions/*/*/session.v4.jsonl.zstd 2>/dev/null | head -1 || true)"
if [ -z "$LIVE" ]; then echo "没找到会话文件"; exit 1; fi

SIZE=$(stat -c%s "$LIVE")
MB=$((SIZE / 1048576))
LIMIT=$((TH * 1048576))

# 数一下有多少事件（大文件才数，省时间）
echo "会话   $LIVE"
echo "大小   $SIZE 字节（${MB} MB，阈值 ${TH} MB）"

if [ "$SIZE" -lt "$LIMIT" ]; then
  REMAIN=$(( (LIMIT - SIZE) / 1048576 ))
  echo "结论   还没到线，还差 ${REMAIN} MB。不动。"
  exit 0
fi

# 已经出过比源文件更新的包就不再出（避免重复跑）
LATEST_PKG="$(ls -t "$OUTROOT"/out-*/session.v4.jsonl.zstd 2>/dev/null | head -1 || true)"
if [ -n "$LATEST_PKG" ]; then
  PKG_MT=$(stat -c%Y "$LATEST_PKG")
  SRC_MT=$(stat -c%Y "$LIVE")
  if [ "$PKG_MT" -ge "$SRC_MT" ]; then
    echo "结论   已有比源文件更新的包：$LATEST_PKG（不再重复出）"
    exit 0
  fi
fi

echo "结论   到线了，开始出包（源文件只读，不动）"
SNAP="$OUTROOT/snap-$(date +%m%d-%H%M).zstd"
cp "$LIVE" "$SNAP"

# KEEP_TAIL=8：最近 8 轮保持原样，保证新窗口接得上
# 清缓存：一键瘦身.sh 会复用 cache/src.jsonl，看守每次都是新快照，不清就会拿旧数据出包
rm -f "$here/cache/src.jsonl"
cd "$here"
if KEEP_TAIL=8 bash "$here/一键瘦身.sh" "$SNAP" all 1000 > "$OUTROOT/run-$(date +%m%d-%H%M).log" 2>&1; then
  PKG="$(ls -td "$here"/out-* | head -1)"
  echo "出包成功  $PKG"
  echo "--- 预检 ---"
  node "$here/首帧检查.mjs" "$PKG/session.v4.jsonl.zstd" | tail -12
  echo "--- 安装三条命令（要你自己按） ---"
  echo "  # ① 停 DSH"
  echo "  # ② 备份 + 换文件："
  echo "  cp -p \"$LIVE\" $WS/backups/瘦身前-\$(date +%m%d%H%M).zstd"
  echo "  cp \"$PKG/session.v4.jsonl.zstd\" \"$LIVE\""
  echo "  chmod 600 \"$LIVE\""
  echo "  # ③ 起 DSH"
  # 只留最近 3 个包，别越堆越多
  ls -td "$OUTROOT"/out-* 2>/dev/null | tail -n +4 | xargs -r rm -rf
  ls -td "$here"/out-* 2>/dev/null | tail -n +4 | xargs -r rm -rf
else
  echo "出包失败 —— 看 $OUTROOT/run-*.log，别自己手改"
  exit 2
fi
