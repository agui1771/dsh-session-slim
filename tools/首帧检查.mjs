// 装会话前的预检：不动任何文件，只读，列出一份"能不能装"的体检单。
// 用法: node 首帧检查.mjs <session.v4.jsonl.zstd>
import { readFileSync } from 'node:fs';
import * as zlib from 'node:zlib';

const file = process.argv[2];
if (!file) { console.error('用法: node 首帧检查.mjs <session.v4.jsonl.zstd>'); process.exit(2); }

const ZM = 4247762216;
function scanFrames(buf) {
  const frames = []; let o = 0;
  while (o < buf.length) {
    const start = o;
    if (buf.length - o < 4) return { frames, tornStart: start };
    if (buf.readUInt32LE(o) !== ZM) throw new Error(`第 ${o} 字节不是 zstd 帧头`);
    o += 4;
    const d = buf.readUInt8(o); o += 1;
    if ((d & 24) !== 0) throw new Error('帧头保留位非零');
    const csf = d >>> 6, ss = (d & 32) !== 0, ck = (d & 4) !== 0, df = d & 3;
    const db = df === 3 ? 4 : df, cb = csf === 0 ? (ss ? 1 : 0) : 1 << csf;
    o += (ss ? 0 : 1) + db + cb;
    for (;;) {
      if (buf.length - o < 3) return { frames, tornStart: start };
      const bh = buf.readUIntLE(o, 3); o += 3;
      const last = bh & 1, bt = (bh >>> 1) & 3, bs = bh >>> 3;
      if (bt === 3) throw new Error('保留块类型');
      o += bt === 1 ? 1 : bs;
      if (last) break;
    }
    if (ck) o += 4;
    frames.push({ start, end: o });
  }
  return { frames };
}

const raw = readFileSync(file);
const { frames, tornStart } = scanFrames(raw);
const problems = [];
const ok = (label, cond, detail = '') => {
  console.log(`${cond ? '✅' : '❌'} ${label}${detail ? '  ' + detail : ''}`);
  if (!cond) problems.push(label);
};

console.log(`文件 ${file}  ${raw.length} 字节  帧 ${frames.length}`);

// ① 首帧只装 header 一行（DSH: assertIndependentHeaderFrame）
const firstPlain = zlib.zstdDecompressSync(raw.subarray(frames[0].start, frames[0].end)).toString('utf8');
const firstLines = firstPlain.split('\n').filter((l) => l.length > 0);
ok('首帧只有 header 一行', firstLines.length === 1, `实际 ${firstLines.length} 行`);

const header = JSON.parse(firstLines[0]);

// ② 全量解出来做结构检查（大文件会吃内存，注意）
const plain = zlib.zstdDecompressSync(raw).toString('utf8');
const lines = plain.split('\n').filter((l) => l.length > 0);
const rows = lines.slice(1).map((l) => JSON.parse(l));
console.log(`   事件 ${rows.length}`);

// ③ seq 从 0 连续
let seqOk = true, expect = 0;
for (const r of rows) { if (r.seq !== expect) { seqOk = false; break; } expect += 1; }
ok('seq 从 0 连续、无缺无重', seqOk, seqOk ? `0..${rows.length - 1}` : `断在 ${expect}`);

// ④ turn/start ↔ turn/end 成对
const openTurns = new Set(); let pairOk = true;
for (const r of rows) {
  if (r.type === 'turn/start') openTurns.add(r.data?.turn);
  else if (r.type === 'turn/end') { if (!openTurns.has(r.data?.turn)) pairOk = false; openTurns.delete(r.data?.turn); }
}
const maxTurn = Math.max(0, ...rows.filter((r) => r.type === 'turn/start').map((r) => r.data?.turn ?? 0));
const onlyLastOpen = openTurns.size === 1 && openTurns.has(maxTurn);
if (onlyLastOpen) console.log(`⚠️ turn/start ↔ turn/end：最后一轮（第${maxTurn}轮）还开着 —— 快照截在回合中间，正常`);
else ok('turn/start ↔ turn/end 成对闭合', pairOk && openTurns.size === 0, openTurns.size ? `未闭合 ${openTurns.size} 个` : '');

// ⑤ 每轮 step 从 1 连续
const steps = new Map(); let stepOk = true;
for (const r of rows) {
  if (r.type === 'step/start') {
    const t = r.data?.turn, s = r.data?.step;
    const next = (steps.get(t) ?? 0) + 1;
    if (s !== next) stepOk = false;
    steps.set(t, s);
  }
}
ok('每轮 step 从 1 连续', stepOk);

// ⑥ 系统提示还在
ok('system/message 在', rows.some((r) => r.type === 'system/message'));

// ⑦ 图片引用
const imgs = rows.filter((r) => JSON.stringify(r).includes('"type":"image"')).length;
ok('没有 image 块（有的话发消息会 transport failed）', imgs === 0, imgs ? `${imgs} 处` : '');

// ⑧ 尾部完整
ok('没有撕裂的尾巴', tornStart === undefined, tornStart !== undefined ? `torn @${tornStart}` : '');

// ⑨ header 身份
const cwd = header.cwd ?? '';
const projectKey = '--' + cwd.replace(/[/\\:]+/g, '-').replace(/^-+|-+$/g, '') + '--';
console.log(`   header.id  ${header.id}`);
console.log(`   header.cwd ${cwd}`);
console.log(`   分组应为   ${projectKey}`);
console.log(`   末轮       ${steps.size}`);

console.log();
if (problems.length === 0) console.log('体检通过 —— 可以装');
else { console.log(`有 ${problems.length} 项不过：${problems.join('、')}`); process.exitCode = 1; }
