#!/system/bin/sh
# 安全装瘦身包：先确认 DSH 已停 → 备份 → 装 → 清索引 → 体检。
# 用法: sh 安全安装.sh <包目录>
#   例: sh 安全安装.sh <工作区>/history/tools/out-1211-0246
#
# 和包里的 安装.sh 的区别（那几个坑都补上了）：
#   · DSH 还在跑就拒绝装（否则 cp 会把正在写的文件截断，装完就坏）
#   · 找不到同 id 的分组就报错，不再「默认装到第一个分组」
#   · 装完清 session.lock 和 projcache 索引（索引按旧帧位移记的，不清理会看不到会话）
#   · 装完跑首帧检查，字节数对不上就停

set -u
here="$(cd "$(dirname "$0")" && pwd)"
PKG="${1:-}"
if [ -z "$PKG" ] || [ ! -f "$PKG/session.v4.jsonl.zstd" ]; then
  echo "用法: sh $0 <包目录>（目录里要有 session.v4.jsonl.zstd）"
  exit 1
fi

SID="$(sed -n 's/.*"id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$PKG/元信息.txt" 2>/dev/null | head -1)"
[ -n "$SID" ] || SID="$(sed -n 's/.*"id":"\([^"]*\)".*/\1/p' "$PKG/元信息.txt" 2>/dev/null | head -1)"
[ -n "$SID" ] || { echo "✗ 从 $PKG/元信息.txt 读不到会话 id"; exit 1; }

H="${HOME}/.dsh"
S="$H/sessions"
echo "包    = $PKG"
echo "会话  = $SID"

if pgrep -f "dsh/lib/bin.js" >/dev/null 2>&1; then
  echo "✗ dsh 还在跑（pid: $(pgrep -f 'dsh/lib/bin.js' | tr '\n' ' ')），先停掉再装："
  echo "    pkill -f 'dsh/lib/bin.js'"
  echo "  （在容器终端里停，别在聊天界面里等它自己停）"
  exit 2
fi

D=""
for d in "$S"/*/"$SID"; do
  [ -d "$d" ] || continue
  D="$d"; break
done
if [ -z "$D" ]; then
  echo "✗ 找不到这条会话的目录：$S/*/$SID"
  echo "  不会替你猜分组（猜错就是「会话找不到了」）。先跑 查会话哪去了.sh。"
  exit 3
fi
echo "目录  = $D"

CUR="$D/session.v4.jsonl.zstd"
if [ -e "$CUR" ]; then
  BAK="$CUR.bak-$(date +%s)"
  cp -p "$CUR" "$BAK" && echo "· 旧文件已备份：$BAK（$(stat -c%s "$BAK") 字节）"
fi

cp "$PKG/session.v4.jsonl.zstd" "$CUR" || { echo "✗ 拷贝失败"; exit 4; }
chmod 600 "$CUR"
echo "· 已装：$(stat -c%s "$CUR") 字节（应为 $(stat -c%s "$PKG/session.v4.jsonl.zstd")）"

if [ -e "$D/session.lock" ]; then
  rm -f "$D/session.lock" && echo "· 已清 session.lock"
fi
P="$H/storages/session_projcache/sessions/${SID}.json"
if [ -e "$P" ]; then
  rm -f "$P" && echo "· 已清 projcache 索引（DSH 会重建）"
fi

echo
echo "=== 装完体检 ==="
chk="$here/首帧检查.mjs"
if [ -f "$chk" ] && command -v node >/dev/null 2>&1; then
  node "$chk" "$CUR" 2>&1 | sed 's/^/  /'
else
  echo "（没有 node 或检查脚本，跳过）"
fi

echo
echo "下一步：启动 App / DSH，再看会话列表和这条会话能不能打开。"
echo "要回滚：sh $here/回滚这一包.sh $SID"
