#!/system/bin/sh
# 只读体检：那条会话现在在哪、文件多大、有没有备份、索引还在不在。
# 用法: sh 查会话哪去了.sh <会话id>
# 不改任何文件，随便跑。

here="$(cd "$(dirname "$0")" && pwd)"
SID="${1:-}"
if [ -z "$SID" ]; then echo "用法: sh $0 <会话id>"; exit 1; fi
H="${HOME}/.dsh"
S="$H/sessions"

echo "HOME  = $HOME"
echo "会话  = $SID"
echo

echo "=== 1) 现有的分组 ==="
ls -d "$S"/*/ 2>/dev/null || echo "（没有 $S/sessions 目录）"
echo

echo "=== 2) 这条会话的文件在哪些分组里 ==="
found=0
for d in "$S"/*/; do
  [ -d "${d}${SID}" ] || continue
  found=1
  echo "· ${d}${SID}"
  ls -la "${d}${SID}" 2>/dev/null | sed 's/^/    /'
done
if [ "$found" = 0 ]; then
  echo "（没找到同 id 的目录 —— 说明装到别处了，或者被改名了）"
  echo "  全盘找一下同 id 的会话文件："
  find "$S" -maxdepth 2 -name "session.v4.jsonl.zstd" 2>/dev/null | while read -r f; do
    sz=$(stat -c%s "$f" 2>/dev/null)
    echo "    $sz  $f"
  done
fi
echo

echo "=== 3) 这个会话的索引/缓存 ==="
P="$H/storages/session_projcache/sessions/${SID}.json"
if [ -e "$P" ]; then
  echo "· projcache 存在：$(stat -c '%s 字节  %y' "$P")"
else
  echo "· 没有 projcache 文件（$P）"
fi
echo
echo "· 其它 storages 里引用到该 id 的文件："
for f in "$H"/storages/*.json "$H"/storages/*.db "$H"/storages/session_projcache/*.json; do
  [ -e "$f" ] || continue
  if grep -q "$SID" "$f" 2>/dev/null; then echo "    $f"; fi
done
echo

echo "=== 4) dsh 进程 ==="
if pgrep -f "dsh/lib/bin.js" >/dev/null 2>&1; then
  echo "· 有 dsh 在跑（pid: $(pgrep -f 'dsh/lib/bin.js' | tr '\n' ' ')）—— 换文件前必须先停"
else
  echo "· 没有 dsh 在跑"
fi
echo

echo "=== 5) 候选文件的健康检查 ==="
chk="$here/首帧检查.mjs"
if [ -f "$chk" ] && command -v node >/dev/null 2>&1; then
  for d in "$S"/*/"$SID"; do
    f="$d/session.v4.jsonl.zstd"
    [ -e "$f" ] || continue
    echo "--- $f"
    node "$chk" "$f" 2>&1 | sed 's/^/    /'
    for b in "$d"/session.v4.jsonl.zstd.bak-*; do
      [ -e "$b" ] || continue
      echo "--- 备份 $b"
      node "$chk" "$b" 2>&1 | sed 's/^/    /'
    done
  done
else
  echo "（没有 node 或没有 $chk，跳过）"
fi
