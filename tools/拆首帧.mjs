// 修「首帧不是纯 header」的会话文件。
//
// DSH 的读取路径里有硬断言（dsh-session-persistence-jsonl/lib/index.js）：
//   if (plaintext.length === 0 || plaintext.indexOf(10) !== plaintext.length - 1)
//       throw new Error("corrupt Zstandard session log: first frame is not exactly one header line")
// 也就是说：**第一个 zstd 帧里必须只有 header 一行**（且以 \n 结尾）。
// 只要有一个会话文件违反这条，读它的时候就会抛错 —— 而 workspaceRegistry 是在启动时
// 把所有会话 header 都读一遍的，于是一抛就把整个登记表带崩：
//   workspace … corrupt session log …
//   session-controller / workspace-controller … pending (waiting for service: workspaceRegistry)
//   → 侧栏「暂无会话」+ 选择目录报 Service directoryPickerController is unavailable
//
// 本脚本把第一个帧拆成「header 单独一帧 + 其余内容按 N 行一帧」，内容一行不改。
//
// 用法：
//   node 拆首帧.mjs <session.v4.jsonl.zstd>            # 只检查并预演
//   node 拆首帧.mjs <session.v4.jsonl.zstd> --apply    # 真改（先备份 .bak-<时间戳>）
//
// 会打印改前/改后的帧数、行数、字节数，并做一次「首帧是否只剩一行」的自检。

import { readFileSync, writeFileSync, statSync, existsSync, copyFileSync, renameSync } from 'node:fs';
import * as zlib from 'node:zlib';

const file = process.argv[2];
const APPLY = process.argv.includes('--apply');
if (!file || !existsSync(file)) {
  console.error('用法: node 拆首帧.mjs <session.v4.jsonl.zstd> [--apply]');
  process.exit(2);
}

const ZM = 4247762216;
const CHUNK_LINES = 1000;

function scanFrames(buf) {
  const frames = [];
  let o = 0;
  while (o < buf.length) {
    const start = o;
    if (buf.readUInt32LE(o) !== ZM) throw new Error(`第 ${o} 字节不是 zstd 帧头`);
    o += 4;
    const d = buf.readUInt8(o); o += 1;
    if ((d & 24) !== 0) throw new Error('帧头保留位非零');
    const csf = d >>> 6, ss = (d & 32) !== 0, ck = (d & 4) !== 0, df = d & 3;
    const db = df === 3 ? 4 : df, cb = csf === 0 ? (ss ? 1 : 0) : 1 << csf;
    o += (ss ? 0 : 1) + db + cb;
    for (;;) {
      const bh = buf.readUIntLE(o, 3); o += 3;
      const last = bh & 1, bt = (bh >>> 1) & 3, bs = bh >>> 3;
      if (bt === 3) throw new Error('保留块类型');
      o += bt === 1 ? 1 : bs;
      if (last) break;
    }
    if (ck) o += 4;
    frames.push({ start, end: o });
  }
  return frames;
}

const buf = readFileSync(file);
const frames = scanFrames(buf);
console.log(`文件      ${file}`);
console.log(`原始       ${(buf.length / 1048576).toFixed(2)} MB · ${frames.length} 帧`);

// 全部解压，拼成行
let text = '';
for (const f of frames) text += zlib.zstdDecompressSync(buf.subarray(f.start, f.end)).toString('utf8');
const lines = text.split('\n');
if (lines[lines.length - 1] === '') lines.pop();
console.log(`行数       ${lines.length}`);

// 首帧现状
const firstText = zlib.zstdDecompressSync(buf.subarray(frames[0].start, frames[0].end)).toString('utf8');
const firstLines = firstText.split('\n').filter((x) => x.length > 0).length;
let header;
try {
  header = JSON.parse(lines[0]);
} catch (err) {
  console.error(`✗ 第一行不是合法 JSON：${err.message}`);
  process.exit(3);
}
console.log(`首帧        ${firstLines} 行  ${firstLines === 1 ? '（已经合规）' : '（违规：必须只有 header 一行）'}`);
console.log(`header      id=${header.id}  cwd=${header.cwd}`);

if (firstLines === 1) {
  console.log('\n首帧已经是纯 header，不需要拆。');
  process.exit(0);
}

// 重新分帧：header 单独一帧，其余每 CHUNK_LINES 行一帧
const out = [];
out.push(zlib.zstdCompressSync(Buffer.from(lines[0] + '\n', 'utf8')));
for (let i = 1; i < lines.length; i += CHUNK_LINES) {
  const chunk = lines.slice(i, i + CHUNK_LINES).join('\n') + '\n';
  out.push(zlib.zstdCompressSync(Buffer.from(chunk, 'utf8')));
}
const total = out.reduce((a, b) => a + b.length, 0);
console.log(`\n将重排为 ${out.length} 帧（首帧 1 行 + 其余每 ${CHUNK_LINES} 行一帧），共 ${(total / 1048576).toFixed(2)} MB`);

if (!APPLY) {
  console.log('\n（预演。确认后加 --apply）');
  process.exit(0);
}

// 自检：新的第一帧解出来必须是恰好一行
const check = zlib.zstdDecompressSync(out[0]).toString('utf8');
if (check.indexOf('\n') !== check.length - 1) {
  console.error('✗ 自检失败：重排后首帧仍不是单行，放弃写入');
  process.exit(4);
}

const bak = `${file}.bak-${Date.now()}`;
copyFileSync(file, bak);
console.log(`\n· 已备份 → ${bak}（${statSync(bak).size} 字节）`);

const tmp = `${file}.tmp-${process.pid}`;
writeFileSync(tmp, Buffer.concat(out));
renameSync(tmp, file);
console.log(`· 已写入 → ${file}（${statSync(file).size} 字节，${out.length} 帧）`);
console.log('· 现在可以重启 DSH 了。');
