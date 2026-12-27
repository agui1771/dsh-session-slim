#!/bin/bash
# 一键瘦身：把一个胀大的会话文件，做成一个「校验通过、可直接装」的包。
#
#   bash 一键瘦身.sh <源会话.v4.jsonl.zstd> [轮数 all] [每帧行数 1000]
#
# 产物在 ./out-<时间戳>/ 下：
#   session.v4.jsonl.zstd   瘦身后的会话（多帧）
#   安装.sh                 装到 ~/.dsh/sessions/<分组>/<id>/
#   说明.txt                这一包的数字与取舍
#
# 五步流程（每一步失败都会立刻停下，不会带着半成品往下走）：
#   ① 解压源          ①.5 抽块（增量）  ② 生成瘦身版
#   ③ 切帧            ④ 严格校验        ⑤ 打包+写安装脚本
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
src="${1:-}"
rounds="${2:-all}"
per="${3:-1000}"

if [ -z "$src" ] || [ ! -f "$src" ]; then
  echo "用法: sh 一键瘦身.sh <源会话.v4.jsonl.zstd> [轮数 all] [每帧行数 1000]"
  exit 1
fi

stamp="$(date +%m%d-%H%M)"
work="$here/out-$stamp"
mkdir -p "$work"
echo "工作目录 $work"

echo "① 解压……"
# 解压出来是几百 MB 的纯文本，放缓存里复用；/sdcard 是 FUSE，不支持软链接，别用 ln。
mkdir -p "$here/cache"
SRCJSON="$here/cache/src.jsonl"
if [ -f "$SRCJSON" ] && [ "$(stat -c%s "$SRCJSON" 2>/dev/null || echo 0)" -gt 0 ]; then
  echo "  复用缓存 $SRCJSON（要重新解就删掉它）"
elif [ "${src##*.}" = "zstd" ]; then
  node "$here/解压.mjs" "$src" "$SRCJSON"
else
  cp "$src" "$SRCJSON"      # 已经是纯 jsonl
fi

echo "①.5 先把原文切块（**必须**在瘦身之前）……"
# 瘦身会把长工具输出换成 `〔… 第N轮〕` 这种指针，原文就只剩这份备份了。
# 指针能不能兑现，全看这一步有没有跑过 —— 2026-12-10 查出 8929–9299 这四百轮
# 指针在、块没有，就是当时没在瘦身前抽。切块是增量的，已有的轮不重切。
python3 "$here/切块.py" "$SRCJSON" || echo "  ⚠ 切块失败：瘦身照做，但那些指针会指不到原文"

echo "② 生成瘦身版（轮数 $rounds）……"
PTR_LEN="${PTR_LEN:-100}" SRC="$SRCJSON" \
  python3 "$here/瘦身生成器.py" "$rounds" "$work/slim.jsonl" "" ""

echo "③ 切帧（每帧 $per 行）……"
node "$here/切帧.mjs" "$work/slim.jsonl" "$work/session.v4.jsonl.zstd" "$per"

echo "④ 严格校验……"
node "$here/验会话.mjs" "$work/session.v4.jsonl.zstd" > "$work/verify.log" 2>&1 || true
if ! grep -q '^OK ' "$work/verify.log"; then
  echo "校验没过 —— 停在这里，不要装。看 $work/verify.log"
  tail -5 "$work/verify.log"
  exit 2
fi
grep -E '^(帧|status|OK)' "$work/verify.log" || true

echo "⑤ 打包……"
node -e '
const fs=require("fs"),path=require("path");
const w=process.argv[1];
const text=fs.readFileSync(path.join(w,"slim.jsonl"),"utf8").split("\n")[0];
const h=JSON.parse(text);
const id=h.id, cwd=h.cwd||"";
const projectKey = "--" + cwd.replace(/[\/\\:]+/g,"-").replace(/^-+|-+$/g,"") + "--";
const size=fs.statSync(path.join(w,"session.v4.jsonl.zstd")).size;
fs.writeFileSync(path.join(w,"元信息.txt"), JSON.stringify({id,cwd,projectKey,size,rounds:process.argv[2]},null,2));
console.log("会话 id ", id);
console.log("分组     ", projectKey || "(空 cwd，装的时候自己挑分组)");
console.log("字节     ", size);
' "$work" "$rounds"

sid=$(node -e 'const fs=require("fs");console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).id)' "$work/元信息.txt")
size=$(node -e 'const fs=require("fs");console.log(JSON.parse(fs.readFileSync(process.argv[1],"utf8")).size)' "$work/元信息.txt")

cat > "$work/安装.sh" <<EOF
#!/bin/bash
# 装这一包。分组名由 元信息.txt 里的 projectKey（header.cwd 推出来的）决定，不靠猜。
# 12-11 教训：以前是「扫第一个含这个会话的分组」，扫不到就默认第一个分组 ——
# 装错分组 = 头里 cwd 与目录名对不上 = DSH 的 workspaceRegistry 直接抛，
# 所有会话都不显示、新会话也建不了。所以这里改成：只认 cwd，有歧义就拒绝。
set -u
here="\$(cd "\$(dirname "\$0")" && pwd)"
SID="$sid"
WANT_SIZE=$size
root="\$HOME/.dsh/sessions"
[ -d "\$root" ] || { echo "找不到 \$root"; exit 1; }

pk="\$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1])).get("projectKey") or "")' "\$here/元信息.txt" 2>/dev/null)"
[ -n "\$pk" ] || { echo "元信息.txt 里没有 projectKey —— 拒绝安装，不猜分组。"; exit 1; }
grp="\$root/\$pk"

hits="\$(ls -d "\$root"/*/"\$SID" 2>/dev/null | while read -r p; do dirname "\$p"; done)"
n="\$(printf '%s' "\$hits" | grep -c . || true)"
if [ "\${n:-0}" -gt 1 ]; then
  echo "⚠ 同一个会话出现在多个分组，拒绝安装（装错一个就会全盘不显示）："
  echo "\$hits"
  echo "先清掉多余的那份，再来装。"
  exit 1
fi
if [ -n "\$hits" ] && [ "\$hits" != "\$grp" ]; then
  echo "⚠ 这份会话现在在 \$hits，但 header.cwd 说它属于 \$grp"
  echo "  两者必须一致，否则 DSH 起不来。先用 扫错位会话.mjs 看一眼，再来装。"
  exit 1
fi

if [ "\${1:-}" = "--dry" ]; then
  echo "分组：\$pk"
  echo "目标：\$grp/\$SID"
  echo "（--dry，没有写任何文件）"
  exit 0
fi

D="\$grp/\$SID"
mkdir -p "\$D"
if [ -e "\$D/session.v4.jsonl.zstd" ]; then
  cp -p "\$D/session.v4.jsonl.zstd" "\$D/session.v4.jsonl.zstd.bak-\$(date +%s)"
  echo "旧文件已备份"
fi
cp "\$here/session.v4.jsonl.zstd" "\$D/session.v4.jsonl.zstd"
chmod 600 "\$D/session.v4.jsonl.zstd"
got="\$(stat -c%s "\$D/session.v4.jsonl.zstd")"
if [ "\$got" != "$size" ]; then
  echo "❌ 字节数不对：\$got ≠ $size —— 装失败了，把备份拷回去"
  exit 1
fi
echo "装好了：\$got 字节"
echo "分组    ：\$pk（由 header.cwd 推出，不是猜的）"
echo
# 会话懒加载插件：换了会话文件后自动重建侧车，并移走旧 rows/surface 快照
LAZY_DIR="\${DSH_LAZY_SIDECAR_DIR:-/sdcard/dsh/lazy-session/sidecar}"
LAZY_TOOL="\$HOME/.dsh/profiles/web/node_modules/dsh-lazy-session/tools/build-sidecar.mjs"
if [ -d "\$LAZY_DIR" ] && [ -f "\$LAZY_TOOL" ]; then
  echo "检测到会话懒加载侧车，正在按新文件重建……"
  if command -v node >/dev/null 2>&1; then
    OLD="\$LAZY_DIR/archive-\$SID-\$(date +%s)"
    files="\$(ls "\$LAZY_DIR"/"\$SID".*.rows.json "\$LAZY_DIR"/"\$SID".*.surface.json 2>/dev/null || true)"
    if [ -n "\$files" ]; then
      mkdir -p "\$OLD"
      for f in \$files; do mv "\$f" "\$OLD/" 2>/dev/null || true; done
      echo "旧 rows/surface 快照已移到 \$OLD"
    fi
    if node "\$LAZY_TOOL" "\$D/session.v4.jsonl.zstd" "\$LAZY_DIR" "\$SID"; then
      echo "侧车已重建；rows/surface 快照下次首次打开自动补齐（首开稍慢，之后恢复懒加载）"
    else
      echo "⚠ 侧车重建失败：不影响启动（会自动退回原生加载），可稍后手动重建"
    fi
  else
    echo "⚠ 没找到 node，跳过侧车重建（不影响启动）"
  fi
fi
echo
echo "重启 DSH 后第一件事：看侧栏还有没有会话。"
echo "如果一个会话都没有，立刻回滚（拷回最近一份备份再重启）："
echo "  B=\$(ls -t "\$D"/session.v4.jsonl.zstd.bak-* 2>/dev/null | head -1)"
echo "  cp -p \"\$B\" \"\$D/session.v4.jsonl.zstd\""
EOF
chmod +x "$work/安装.sh"

cat > "$work/说明.txt" <<EOF
瘦身会话包（一键瘦身.sh 生成，$stamp）

会话 id   $sid
字节      $size
轮数      $rounds
每帧行数  $per
指针长度  ${PTR_LEN:-100} 字（按标点断，截断加「…」）

校验日志见 verify.log，结尾必须是 OK 事件数 …。

装法：
  cd $work && sh 安装.sh --dry    # 先干跑，只打印分组，不写文件
  cd $work && sh 安装.sh          # 分组不对会直接拒绝，装错位置会让所有会话不显示
然后重启 DSH，第一件事看侧栏会话还在不在。

回滚：安装脚本会把旧文件备份成 session.v4.jsonl.zstd.bak-<时间戳>，
     拷回去再重启即可。源文件没有被动过。

若装了会话懒加载插件：安装脚本会自动按新文件重建侧车，
旧 rows/surface 快照会移到 sidecar/archive-<id>-<时间戳>/。
EOF

echo
echo "完成：$work"
ls -la "$work"
