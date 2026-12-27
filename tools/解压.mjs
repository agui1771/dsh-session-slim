// 把 .jsonl.zstd（可能多帧）流式解压成纯 .jsonl。
// 为什么不用 zstd 命令：有的环境（比如安卓 su 直跑模式）根本没有 zstd 可执行文件，
// Node 24 自带 zlib zstd，走这条就不依赖任何外部命令。
// 用法: node 解压.mjs <in.jsonl.zstd> <out.jsonl>
import { createReadStream, createWriteStream } from 'node:fs';
import { createZstdDecompress } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

const [inp, outp] = process.argv.slice(2);
if (!inp || !outp) {
  console.error('用法: node 解压.mjs <in.jsonl.zstd> <out.jsonl>');
  process.exit(1);
}
await pipeline(createReadStream(inp), createZstdDecompress(), createWriteStream(outp));
console.log('解压完成 ->', outp);
