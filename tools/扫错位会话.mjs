// 扫「错位会话」：session 目录所在的分组名，必须等于由 header.cwd 推出来的 projectKey。
// 对不上就是错位 —— DSH 启动时 workspaceRegistry 会直接抛
//   Error: corrupt session log "…": header id "…" and cwd identify "另一个分组/…"
// 然后 workspaceRegistry 不激活 → session-controller / workspace-controller 全部 pending
// → 侧栏「暂无会话」+ 选工作区目录报 "Service directoryPickerController is unavailable"。
//
// 用法：
//   node 扫错位会话.mjs              # 只报告
//   node 扫错位会话.mjs --apply      # 把错位的会话目录整个挪到 /sdcard 备份区
//
// 分组名规则：cwd 去掉开头 '/'，中间的 '/' 折成 '-'，两边各加 '--'
//   /root/deepseek -> --root-deepseek--      /sdcard/dsh -> --sdcard-dsh--

import { readdirSync, statSync, readFileSync, existsSync, mkdirSync, renameSync, cpSync, rmSync } from 'node:fs';
import { join, basename } from 'node:path';
import { homedir } from 'node:os';
import * as zlib from 'node:zlib';

const APPLY = process.argv.includes('--apply');
const HOME = process.env.HOME || homedir();
const S = join(process.env.DSH_HOME || join(HOME, '.dsh'), 'sessions');
const WS = process.env.WS || '/sdcard/dsh';
const DEST = `${WS}/backups/错位会话-${new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '')}`;
const ZM = 4247762216;

function firstFrameHeader(buf) {
  let o = 4;
  if (buf.readUInt32LE(0) !== ZM) throw new Error('不是 zstd 帧');
  const d = buf.readUInt8(o); o += 1;
  const csf = d >>> 6;
  const ss = (d & 32) !== 0;
  const ck = (d & 4) !== 0;
  const df = d & 3;
  const db = df === 3 ? 4 : df;
  const cb = csf === 0 ? (ss ? 1 : 0) : 1 << csf;
  o += (ss ? 0 : 1) + db + cb;
  for (;;) {
    const bh = buf.readUIntLE(o, 3); o += 3;
    const last = bh & 1;
    const bt = (bh >>> 1) & 3;
    const bs = bh >>> 3;
    o += bt === 1 ? 1 : bs;
    if (last) break;
  }
  if (ck) o += 4;
  const txt = zlib.zstdDecompressSync(buf.subarray(0, o)).toString('utf8');
  return JSON.parse(txt.split('\n').find((x) => x.trim()));
}

// 分组名规则（照 DSH 的实现）：
//   · 开头 '/' 去掉，中间的 '/' 折成 '-'
//   · 非 ASCII 字符（中文等）按 UTF-16 码元转成 "~" + 4 位大写十六进制
//     例：「（记忆库）」-> ~FF08~8BB0~5FC6~5E93~FF09~
//   · 两边各加 '--'
//   /root/deepseek                -> --root-deepseek--
//   /sdcard/dsh/memory（记忆库）   -> --sdcard-dsh-memory~FF08~8BB0~5FC6~5E93~FF09--
const projectKey = (cwd) => {
  const body = String(cwd).replace(/^\/+/, '');
  let out = '';
  for (const ch of body) {
    if (ch === '/') out += '-';
    else if (ch.charCodeAt(0) >= 0x20 && ch.charCodeAt(0) <= 0x7e) out += ch;
    else out += '~' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
  }
  return '--' + out + '--';
};

if (!existsSync(S)) {
  console.error(`✗ 没有 ${S}`);
  process.exit(2);
}

const bad = [];
const dupIds = new Map();
let total = 0;

for (const g of readdirSync(S, { withFileTypes: true })) {
  if (!g.isDirectory()) continue;
  const group = g.name;
  const gd = join(S, group);
  for (const s of readdirSync(gd, { withFileTypes: true })) {
    if (!s.isDirectory()) continue;
    const dir = join(gd, s.name);
    const f = join(dir, 'session.v4.jsonl.zstd');
    if (!existsSync(f)) continue;
    total++;
    dupIds.set(s.name, [...(dupIds.get(s.name) || []), group]);
    let h;
    try {
      h = firstFrameHeader(readFileSync(f));
    } catch (err) {
      bad.push({ group, sid: s.name, dir, mb: 0, why: `首帧读不出（${err.message}）`, want: '?' });
      continue;
    }
    const want = projectKey(h.cwd);
    if (want !== group) {
      const mb = +(statSync(f).size / 1048576).toFixed(2);
      bad.push({ group, sid: s.name, dir, mb, why: `header.cwd=${h.cwd}`, want });
    }
  }
}

console.log(`扫描 ${S}`);
console.log(`会话 ${total} 个；错位 ${bad.length} 个\n`);

for (const b of bad) {
  console.log(`✗ ${b.sid}  ${b.mb} MB`);
  console.log(`   现在在分组：${b.group}`);
  console.log(`   应该在分组：${b.want}   （${b.why}）`);
  console.log(`   目录：${b.dir}`);
}

const dups = [...dupIds.entries()].filter(([, gs]) => gs.length > 1);
if (dups.length) {
  console.log(`\n⚠ 同一个 id 出现在多个分组（这本身也可能让 DSH 报错）：`);
  for (const [sid, gs] of dups) console.log(`   ${sid} → ${gs.join(' , ')}`);
}

if (!bad.length && !dups.length) {
  console.log('没有错位，也没有重复 —— 那问题不在这里。');
  process.exit(0);
}

if (!APPLY) {
  console.log('\n（预演。确认后加 --apply：把上面这些「错位」的会话目录整个挪到 /sdcard 备份区，不删）');
  process.exit(0);
}

mkdirSync(DEST, { recursive: true });
console.log(`\n挪到：${DEST}`);

// proot 下 /root 和 /sdcard 是不同挂载点，rename 会 EXDEV ——
// 那就 cp -a + 校验字节数 + 删源，杜绝"半拷贝"。
const dirBytes = (p) => {
  let total = 0;
  for (const e of readdirSync(p, { withFileTypes: true })) {
    const q = join(p, e.name);
    total += e.isDirectory() ? dirBytes(q) : statSync(q).size;
  }
  return total;
};

for (const b of bad) {
  const to = join(DEST, `${b.group}__${b.sid}`);
  try {
    let how = 'rename';
    try {
      renameSync(b.dir, to);
    } catch (err) {
      if (err.code !== 'EXDEV') throw err;
      how = 'cp+rm';
      const before = dirBytes(b.dir);
      cpSync(b.dir, to, { recursive: true, force: true, preserveTimestamps: true });
      const after = dirBytes(to);
      if (before !== after) {
        throw new Error(`拷贝字节数不一致（${before} != ${after}），源目录保留未删`);
      }
      rmSync(b.dir, { recursive: true, force: true });
    }
    console.log(`· 已挪走 ${b.group}/${b.sid}（${how}）`);
  } catch (err) {
    console.log(`· 挪失败 ${b.group}/${b.sid}：${err.message}`);
  }
}
console.log('\n完成。现在重启 DSH，看启动日志里还有没有 "did not activate" / "pending"。');
