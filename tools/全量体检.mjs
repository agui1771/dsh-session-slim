// 全量体检：把 ~/.dsh/sessions 下**所有**会话文件扫一遍，找出哪一个坏了。
//
// 为什么需要：DSH 的会话列表是**一次请求读全部 header** 的，
// 只要有**一个**文件读不动（被截断、被换过一半、首帧不是纯 header），
// 整个列表就会失败 —— 表现就是侧栏「暂无会话」，但 App 设置里会话数量还是一大堆。
// 所以要先把坏的那个挑出来，而不是逐个猜。
//
// 用法：
//   node 全量体检.mjs                 # 默认扫 $HOME/.dsh/sessions
//   node 全量体检.mjs /root/.dsh/sessions
//
// 只读，不改任何文件。

import { readdirSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as zlib from 'node:zlib';
import { homedir } from 'node:os';

const ROOT =
  process.argv[2] ||
  join(process.env.HOME || process.env.DSH_HOME || homedir(), '.dsh', 'sessions');

const ZM = 4247762216;

function scanFrames(buf) {
  const frames = [];
  let o = 0;
  while (o < buf.length) {
    const start = o;
    if (buf.length - o < 4) return { frames, tornStart: start };
    if (buf.readUInt32LE(o) !== ZM) return { frames, badMagic: o };
    o += 4;
    const d = buf.readUInt8(o);
    o += 1;
    if ((d & 24) !== 0) return { frames, badHeader: o - 1 };
    const csf = d >>> 6;
    const ss = (d & 32) !== 0;
    const ck = (d & 4) !== 0;
    const df = d & 3;
    const db = df === 3 ? 4 : df;
    const cb = csf === 0 ? (ss ? 1 : 0) : 1 << csf;
    o += (ss ? 0 : 1) + db + cb;
    for (;;) {
      if (buf.length - o < 3) return { frames, tornStart: start };
      const bh = buf.readUIntLE(o, 3);
      o += 3;
      const last = bh & 1;
      const bt = (bh >>> 1) & 3;
      const bs = bh >>> 3;
      if (bt === 3) return { frames, badBlock: o - 3 };
      o += bt === 1 ? 1 : bs;
      if (last) break;
    }
    if (ck) o += 4;
    frames.push({ start, end: o });
  }
  return { frames };
}

// 分组名规则（照 DSH 的实现）：
//   '/' 折成 '-'，非 ASCII 字符按 UTF-16 码元转成 "~" + 4 位大写十六进制，两边各加 '--'
//   /sdcard/dsh                  -> --sdcard-dsh--
//   /sdcard/dsh/memory（记忆库）  -> --sdcard-dsh-memory~FF08~8BB0~5FC6~5E93~FF09--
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

let dirs = [];
try {
  dirs = readdirSync(ROOT, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(ROOT, e.name));
} catch (err) {
  console.error(`✗ 读不到 ${ROOT}：${err.message}`);
  process.exit(2);
}

const rows = [];
let okCount = 0;

for (const gdir of dirs) {
  const group = gdir.split('/').pop();
  let subs = [];
  try {
    subs = readdirSync(gdir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(gdir, e.name));
  } catch {
    continue;
  }
  for (const sdir of subs) {
    const sid = sdir.split('/').pop();
    const f = join(sdir, 'session.v4.jsonl.zstd');
    let st;
    try {
      st = statSync(f);
    } catch {
      continue; // 这个目录里没有会话文件，跳过（不是错误）
    }
    const problems = [];
    let frames = 0;
    let header = null;
    let torn = false;

    if (st.size === 0) {
      problems.push('文件是 0 字节');
    } else {
      let buf;
      try {
        buf = readFileSync(f);
      } catch (err) {
        problems.push(`读文件失败：${err.message}`);
      }
      if (buf) {
        const r = scanFrames(buf);
        frames = r.frames.length;
        if (r.badMagic !== undefined) problems.push(`第 ${r.badMagic} 字节不是帧头（中间被写坏）`);
        if (r.badHeader !== undefined) problems.push(`第 ${r.badHeader} 字节帧头非法`);
        if (r.badBlock !== undefined) problems.push(`第 ${r.badBlock} 字节块头非法`);
        if (r.tornStart !== undefined) {
          torn = true;
          problems.push('尾巴撕裂（最后一帧不完整）');
        }
        if (frames > 0) {
          try {
            const txt = zlib.zstdDecompressSync(buf.subarray(r.frames[0].start, r.frames[0].end)).toString('utf8');
            const lines = txt.split('\n').filter((x) => x.trim());
            if (lines.length !== 1) problems.push(`首帧不是纯 header（${lines.length} 行）`);
            header = JSON.parse(lines[0]);
          } catch (err) {
            problems.push(`首帧解不开：${err.message}`);
          }
          if (frames > 1) {
            try {
              zlib.zstdDecompressSync(buf.subarray(r.frames[frames - 1].start, r.frames[frames - 1].end));
            } catch (err) {
              torn = true;
              problems.push('最后一帧解不开');
            }
          }
        }
        if (header) {
          if (header.id !== sid) problems.push(`header id ≠ 目录名（${header.id}）`);
          const want = projectKey(header.cwd);
          if (want !== group) problems.push(`header cwd=${header.cwd} → 分组应为 ${want}，实际在 ${group}`);
        }
      }
    }

    if (problems.length === 0) {
      okCount++;
    } else {
      rows.push({ sid, f, mb: +(st.size / 1048576).toFixed(2), frames, torn, problems });
    }
  }
}

console.log(`扫描：${ROOT}`);
console.log(`通过：${okCount} 个；有问题：${rows.length} 个\n`);

for (const r of rows) {
  console.log(`✗ ${r.sid}   ${r.mb} MB   ${r.frames} 帧${r.torn ? '  [可截断]' : ''}`);
  console.log(`   ${r.f}`);
  for (const p of r.problems) console.log(`   · ${p}`);
  console.log('');
}

if (rows.length) {
  console.log('处理建议：');
  console.log('  1) 有 .bak 的：sh ' + (process.env.WS || '/sdcard/dsh') + '/history/tools/回滚这一包.sh <会话id>');
  console.log('  2) 只有撕裂尾巴的：截断到最后一个完整帧就能救（先备份再截）');
  console.log('  3) 修完都要删掉该会话的 projcache，再重启 DSH：');
  console.log('     rm -f ~/.dsh/storages/session_projcache/sessions/<会话id>.json');
  process.exitCode = 1;
} else {
  console.log('全部通过 —— 列表还是空的话，问题不在会话文件，去看 DSH 的配置/工作区。');
}
