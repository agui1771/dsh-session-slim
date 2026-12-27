#!/system/bin/sh
# 回滚「瘦身包」：把 session.v4.jsonl.zstd 换成装之前那份，清掉锁和项目缓存。
# 用法: sh 回滚这一包.sh <会话id>
#
# 默认会先把当前文件另存一份（.slim-copy-<时间>），不会直接丢东西；
# 但换文件之前你必须先停 DSH —— 脚本检测到 dsh 在跑会拒绝执行。

set -u
here="$(cd "$(dirname "$0")" && pwd)"
WS="${WS:-/sdcard/dsh}"
SID="${1:-}"
if [ -z "$SID" ]; then echo "用法: sh $0 <会话id>"; exit 1; fi
H="${HOME}/.dsh"
S="$H/sessions"

echo "HOME  = $HOME"
echo "会话  = $SID"
echo

D=""
for d in "$S"/*/"$SID"; do
  [ -d "$d" ] || continue
  D="$d"
  break
done
if [ -z "$D" ]; then
  echo "✗ 没找到会话目录：$S/*/$SID"
  echo "  先跑 查会话哪去了.sh 看看装到哪了。"
  exit 1
fi
echo "目录  = $D"
echo

if pgrep -f "dsh/lib/bin.js" >/dev/null 2>&1; then
  echo "✗ 还有 dsh 在跑（pid: $(pgrep -f 'dsh/lib/bin.js' | tr '\n' ' ')）"
  echo "  换文件前必须退出 DSH，否则会往被替换的文件里继续写，越弄越坏。"
  echo "  退出 DSH 后再运行本脚本。"
  exit 2
fi

# 备份源：优先最新的 .bak，其次 /sdcard 里的瘦身前快照
SRC=""
for b in $(ls -t "$D"/session.v4.jsonl.zstd.bak-* 2>/dev/null); do
  SRC="$b"; break
done
FROM="脚本备份"
if [ -z "$SRC" ]; then
  for c in "$WS"/backups/瘦身前-*.zstd; do
    [ -e "$c" ] || continue
    SRC="$c"; break
  done
  FROM="/sdcard 快照"
fi
if [ -z "$SRC" ]; then
  echo "✗ 找不到可回滚的备份（既没有 .bak，也没有 $WS/backups/瘦身前-*.zstd）"
  exit 3
fi

CUR="$D/session.v4.jsonl.zstd"
echo "回滚源 = $SRC  （$FROM，$(stat -c%s "$SRC" 2>/dev/null) 字节）"
echo "将被换 = $CUR  （现在 $(stat -c%s "$CUR" 2>/dev/null) 字节）"
echo
printf "确认回滚？(y/N) "
read -r a
case "$a" in
  y|Y|yes|YES) ;;
  *) echo "已取消，什么都没改。"; exit 0 ;;
esac

# 当前文件先另存，方便反悔
if [ -e "$CUR" ]; then
  KEEP="$CUR.slim-copy-$(date +%s)"
  cp -p "$CUR" "$KEEP" && echo "· 当前文件已另存：$KEEP"
fi

cp "$SRC" "$CUR" || { echo "✗ 拷贝失败"; exit 4; }
chmod 600 "$CUR"
echo "· 已回滚：$(stat -c%s "$CUR") 字节"

# 旧锁会让 DSH 以为会话还被占用
if [ -e "$D/session.lock" ]; then
  rm -f "$D/session.lock" && echo "· 已清掉 session.lock（会重建）"
fi

# 索引是按旧的帧/seq 记的，换回内容后必须重建
P="$H/storages/session_projcache/sessions/${SID}.json"
if [ -e "$P" ]; then
  rm -f "$P" && echo "· 已删 projcache 索引（DSH 会重建）"
fi

echo
echo "=== 回滚后的体检 ==="
chk="$here/首帧检查.mjs"
if [ -f "$chk" ] && command -v node >/dev/null 2>&1; then
  node "$chk" "$CUR" 2>&1 | sed 's/^/  /'
else
  echo "（没有 node 或检查脚本，跳过）"
fi

echo
echo "下一步：重启 App（或重启 DSH），再看会话列表。"
echo "如果还看不到，把 查会话哪去了.sh 的输出发出来。"
