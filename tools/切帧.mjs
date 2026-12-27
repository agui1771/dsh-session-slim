// 把一个大 jsonl 切成多帧 zstd，帧与帧首尾相接拼成一个文件。
//
// 关键约束（DSH 源码 assertIndependentHeaderFrame）：
//   **第一帧必须只装一行 header**，多一行都会被判 corrupt:
//   "first frame is not exactly one header line"
// 所以这里第一帧单独切出来，剩下的行再按 N 行一帧。
//
// 用法: node 切帧.mjs <in.jsonl> <out.zstd> [每帧行数，默认1000]
import { readFileSync, writeFileSync } from 'node:fs';
import * as zlib from 'node:zlib';

const [inp, outp, LINES = '1000'] = process.argv.slice(2);
const per = Number(LINES);
const text = readFileSync(inp, 'utf8');
const lines = text.split('\n');
if (lines[lines.length - 1] === '') lines.pop();
if (lines.length === 0) { console.error('空文件'); process.exit(1); }

const frames = [];
const enc = (s) => zlib.zstdCompressSync(Buffer.from(s, 'utf8'));

frames.push(enc(lines[0] + '\n'));            // 第 1 帧：只有 header
for (let i = 1; i < lines.length; i += per) {
  frames.push(enc(lines.slice(i, i + per).join('\n') + '\n'));
}
writeFileSync(outp, Buffer.concat(frames));
console.log('行', lines.length, '帧', frames.length,
  '原始', (text.length / 1048576).toFixed(2), 'MB',
  '压缩', (frames.reduce((a, b) => a + b.length, 0) / 1048576).toFixed(2), 'MB');
