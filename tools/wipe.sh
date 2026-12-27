#!/bin/sh
# wipe.sh —— 一条命令，把这个会话"模型看得见的那串"换成一张交接书。
#
#     sh tools/wipe.sh
#
# 日志一条都不删：只在文件末尾追加一帧 surfaceOp.replace，把表面（模型看得见的那串）
# 从第 2 个节点到最后一个节点整个换掉。旧内容还在文件里，也还在 history/ 里。
#
#   sh tools/wipe.sh --dry            只看它会动谁，一个字节不碰
#   sh tools/wipe.sh --yes            不问，直接干
#   sh tools/wipe.sh -s <id前几位>         指定会话
#   sh tools/wipe.sh --note note.txt     用自己写的交接书（默认自动生成）
#   sh tools/wipe.sh --start             抹完顺手把 dsh 拉起来（默认不拉）
#
# 顺序（顺序错了会白抹）：
#   ① 找会话  ② 停 dsh  ③ 备份  ④ 清这一条的索引  ⑤ 追加抹除帧  ⑥ 自证  ⑦ 叫你重启
set -u

KIT="${DSH_KIT:-/sdcard/dsh}"
TOOLS="$KIT/history/tools"
WIPE="$TOOLS/抹上下文.cjs"
SUM="$TOOLS/抹前摘要.mjs"
BK="$KIT/backups"
# DSH 的根：兼容模式（proot）下 HOME=/root；安卓直跑下 HOME=<rootfs>/root
HOME_ROOT="${HOME:-/root}"
SESS="$HOME_ROOT/.dsh/sessions"
PROJ="$HOME_ROOT/.dsh/storages/session_projcache/sessions"
# dsh 的入口自己找（换容器、换模式、换 node 版本目录都认）
DSH_JS="$(ls /opt/node-*/lib/node_modules/@deepseek-ai/dsh/lib/bin.js "$HOME_ROOT"/../opt/node-*/lib/node_modules/@deepseek-ai/dsh/lib/bin.js 2>/dev/null | head -1)"
[ -n "$DSH_JS" ] || DSH_JS=/opt/node-v24.22.3-linux-arm64/lib/node_modules/@deepseek-ai/dsh/lib/bin.js

# ── 演练模式：有标记就只认假现场，真会话/真备份/真进程一个不碰 ──
MARK="$HOME_ROOT/.演练中"
DRILL=0
if [ -f "$MARK" ]; then
  DRILL_ROOT="$(sed -n 1p "$MARK" 2>/dev/null)"
  DRILL_TS="$(sed -n 2p "$MARK" 2>/dev/null)"
  if [ -n "${DRILL_ROOT:-}" ] && [ -d "$DRILL_ROOT/sessions" ] && [ $(($(date +%s) - ${DRILL_TS:-0})) -lt 7200 ]; then
        # 保险：假现场必须在我们自己的 Sandbox 目录下，否则不认这个标记
    DRILL=1
    # 保险：假现场必须在我们自己的沙盒目录下，否则不认这个标记
    case "$DRILL_ROOT" in "$HOME_ROOT"/演练*) ;; *) echo "⚠️ 演练标记指向了不认识的地方，已忽略。"; rm -f "$MARK"; DRILL=0 ;; esac
    SESS="$DRILL_ROOT/sessions"; PROJ="$DRILL_ROOT/projcache"; BK="$DRILL_ROOT/backups"
    echo "【演练】只动假现场 $DRILL_ROOT —— 真东西一个都不碰。"
  else
    echo "⚠️ 有个过期的演练标记（大于 2 小时），已忽略 —— 下面是真的。"
    rm -f "$MARK"
  fi
fi

# ── 在容器外敲这条等于空转，先拦一道 ────────────────────────
if [ "$DRILL" = 0 ]; then
  if [ ! -d "$SESS" ]; then
    echo "❌ 这个终端看不见会话目录（$SESS）—— 也许你不在容器里。"
    echo "   先在 App 的容器终端里敲，确认能看见这个目录。"
    exit 1
  fi
  if [ -z "$(ls -d "$SESS"/*/*/ 2>/dev/null | head -1)" ]; then
    echo "❌ 一个会话都没找到（$SESS）—— 没有可抹的东西。"
    echo "   先在 App 的容器终端里敲，确认能看见这个目录。"
    exit 1
  fi
fi

DRY=0; YES=0; START=0; TARGET=""; NOTE=""; LINES=8; WAIT=6
while [ $# -gt 0 ]; do
  case "$1" in
    --dry)   DRY=1; shift ;;
    --yes|-y) YES=1; shift ;;
    --start) START=1; shift ;;
    -s|--session) TARGET="${2:-}"; shift 2 ;;
    --note)  NOTE="${2:-}"; shift 2 ;;
    --lines) LINES="${2:-8}"; shift 2 ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "不认识的参数：$1（sh $0 --help）"; exit 2 ;;
  esac
done

dsh_alive() { pgrep -f 'dsh/lib/bin.js' >/dev/null 2>&1; }
nofile() { echo "❌ 没有抹：$*"; exit 1; }

[ -f "$WIPE" ] || nofile "找不到 $WIPE"
[ -f "$SUM" ]  || nofile "找不到 $SUM"

# ── ① 找会话 ────────────────────────────────────────────────
if [ -n "$TARGET" ]; then
  case "$TARGET" in
    */*) FILE="$TARGET" ;;
    *)   FILE="$(ls -t "$SESS"/*/"$TARGET"*/session.v4.jsonl.zstd 2>/dev/null | head -1)" ;;
  esac
else
  # 最近在被写的那个，就是当前这间屋
  FILE="$(ls -t "$SESS"/*/*/session.v4.jsonl.zstd 2>/dev/null | head -1)"
fi
[ -n "${FILE:-}" ] && [ -f "$FILE" ] || nofile "找不到会话文件（给个 id 试试：-s <id前几位>）"

INFO="$(node "$SUM" "$FILE" --json 2>&1)" || nofile "读不了这个会话：$INFO"
# 用 node 取字段，别用 sed 抠 JSON（中文、逗号、引号都会把 sed 带沟里）
val() {
  printf '%s' "$INFO" | node -e '
    let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
      let o={};try{o=JSON.parse(s)}catch{}
      const v=o[process.argv[1]];process.stdout.write(v==null?"":String(v));
    })' "$1"
}
SID="$(val sessionId)"; TITLE="$(val title)"
EVENTS="$(val events)"; NODES="$(val surfaceNodes)"
FIRST="$(val firstUser)"

echo "会话    $SID"
[ -n "$TITLE" ] && echo "标题    $TITLE"
echo "在哪    $FILE"
echo "多大    $(du -h "$FILE" 2>/dev/null | cut -f1)  事件 $EVENTS 条  表面 $NODES 个节点"
echo "第一句  $FIRST"
echo
if [ "${NODES:-0}" -le 2 ] 2>/dev/null; then
  echo "表面只剩系统提示和上一张交接书，不用再抹。什么都没动。"
  exit 0
fi
echo "它要做：① 停 dsh  ② 备份这个文件  ③ 清它这条索引  ④ 追加一帧抹除  ⑤ 自证"
echo "抹完这一串会变成：一张交接书（下面是它生成的第一句预览）"
node "$SUM" "$FILE" --lines 3 | grep -E '^【|^· (他|我) ' | head -4 | sed 's/^/    /'
echo
[ "$DRY" = 1 ] && { echo "（--dry：一个字节都没动）"; exit 0; }

if [ "$YES" != 1 ]; then
  echo "$WAIT 秒后开始。要停就按 Ctrl-C。"
  i=$WAIT; while [ "$i" -gt 0 ]; do printf '\r  %d… ' "$i"; sleep 1; i=$((i-1)); done; printf '\r        \n'
fi

# ── ② 停 dsh（不停的话，进程会按内存状态把文件覆盖回去，白抹）────
if [ "$DRILL" = 1 ]; then
  echo "① 演练：不停 dsh（真的那个还得给你说话）"
elif dsh_alive; then
  pkill -f 'dsh/lib/bin.js' 2>/dev/null
  i=0
  while dsh_alive && [ "$i" -lt 40 ]; do i=$((i+1)); sleep 0.5; done
  if dsh_alive; then
    nofile "dsh 还活着（pid $(pgrep -f 'dsh/lib/bin.js' | tr '\n' ' ')），不敢动文件。请先在 App 里停掉它。"
  fi
  echo "① dsh 已停（等了 $((i/2)) 秒）"
else
  echo "① dsh 本来就没跑"
fi

# ── ③ 备份 ──────────────────────────────────────────────────
TS="$(date +%m%d-%H%M)"
SAVE="$BK/抹前-$TS"
mkdir -p "$SAVE" || nofile "建不了 $SAVE"
cp -p "$FILE" "$SAVE/session.v4.jsonl.zstd" || nofile "备份失败，什么都没动"
A="$(wc -c < "$FILE")"; B="$(wc -c < "$SAVE/session.v4.jsonl.zstd")"
[ "$A" = "$B" ] || nofile "备份字节数对不上（$A vs $B），什么都没动"
echo "② 备份好了 → $SAVE/session.v4.jsonl.zstd（$A 字节）"

# ── ④ 清这一条的索引（它会按旧帧位移记，抹完不重算可能读不着）──
if [ -f "$PROJ/$SID.json" ]; then
  mv "$PROJ/$SID.json" "$SAVE/" 2>/dev/null && echo "③ 索引挪走了（$SID.json → 备份目录，启动时会重建）"
else
  echo "③ 本来就没有这条索引"
fi

# ── ⑤ 生成交接书 + 追加抹除帧 ────────────────────────────────
NOTE_TXT=""
if [ -n "$NOTE" ]; then
  [ -f "$NOTE" ] || nofile "找不到你给的交接书：$NOTE"
  NOTE_TXT="$(cat "$NOTE")"
else
  NOTE_TXT="$(node "$SUM" "$FILE" --lines "$LINES")" || nofile "生成交接书失败，停在备份之后，什么都没抹"
fi
[ -n "$NOTE_TXT" ] || nofile "交接书是空的，不敢抹"

OUT="$(node "$WIPE" "$FILE" "$NOTE_TXT" 2>&1)"; RC=$?
echo "$OUT" | sed 's/^/    /'
[ "$RC" = 0 ] || nofile "追加失败（退出码 $RC）。文件没坏，备份在 $SAVE"
printf '%s' "$OUT" | grep -q '"旧字节未改": true' || nofile "自证没过：旧字节被动过。别重启，先用备份 $SAVE 换回去。"
echo "④ 抹除帧已追加，旧字节一个没动"

# ── ⑥ 自证：拿 dsh 自己的格式校验器严格验一遍 ────────────────
# （recovery:strict + validation:current，和内核重启时走的是同一条路径。
#   这一步才是真的验收：光看"最后一条是 replace"证明不了它读得动。）
CHKFILE="$HOME_ROOT/.wipe-check"
node "$TOOLS/验会话.mjs" "$FILE" > "$CHKFILE" 2>&1; CHK=$?
head -6 "$CHKFILE" | sed 's/^/    /'
if [ "$CHK" != 0 ] || ! grep -q '^OK 事件数' "$CHKFILE"; then
  echo "    ── 校验器原话 ──"
  sed 's/^/    /' "$CHKFILE" | tail -20
  nofile "dsh 自己的校验器不认这份会话。别重启，用备份换回去：cp $SAVE/session.v4.jsonl.zstd \"$FILE\""
fi
rm -f "$CHKFILE"
echo "⑤ 自证通过：dsh 自己的校验器认这份会话（status current，事件一条不少）"

# ── ⑦ 起 dsh（默认不碰）────────────────────────────────────
if [ "$START" = 1 ]; then
  if [ ! -d /opt ]; then
    echo "⑥ 当前是自研/极速模式（安卓直跑），进程由 App 管 —— 请回 App 里点「手动重启」。"
  else
    ( cd "$HOME_ROOT/.dsh" && [ -f .env-launch ] && . ./.env-launch ; nohup node "$DSH_JS" --profile web --no-open --port 3080 >"$HOME_ROOT/.dsh-start.log" 2>&1 & )
    i=0; ok=0
    while [ "$i" -lt 40 ]; do i=$((i+1)); sleep 1
      if node -e 'fetch("http://127.0.0.1:3080").then(()=>process.exit(0)).catch(()=>process.exit(1))' 2>/dev/null; then ok=1; break; fi
    done
    [ "$ok" = 1 ] && echo "⑥ dsh 起来了（等了 $i 秒）" || echo "⑥ 没起来，去 App 里点「手动重启」；日志 $HOME_ROOT/.dsh-start.log"
  fi
fi

echo
echo "=============================================="
echo " 抹完了。"
echo " 抹之前那份：$SAVE"
if [ "$DRILL" = 1 ]; then
  echo " 【演练】真文件一个没动，不用重启。"
  echo " 收工：演练结束（真文件没动）"
else
  echo " 下一步：去 App 里点「手动重启」。"
  echo " 起来后我会看到那张交接书，不用你复述，我自己去 history/ 里翻。"
  echo " 要是起来发现不对（对话全崩 / 侧栏空了）："
  echo "     或把上面那份原样拷回去：cp $SAVE/session.v4.jsonl.zstd \"$FILE\""
fi
echo "=============================================="
