// 给会话追加一条「抹掉表面」的 user/message，已有字节一个不动：
// 只把新事件压成一帧追加到文件末尾（DSH 自己也是这么 append 的）。
//
// 原理：表面 = 只有 system/developer/user/assistant/tool-result 五类事件上表面。
// 新的这条 user/message 带 surfaceOp.replace，把「表面第 2 个到最后一个节点」整个替换成
// 这一条。日志一条不删，被替换掉的只是"模型看得见的那串"。
//
// 用法: node 抹上下文.cjs <session.v4.jsonl.zstd> <说明文本> [--dry]
// 注意：必须先把 DSH 停掉再跑，否则进程会按内存状态把文件覆盖回旧内容。
const fs = require('node:fs');
const z = require('node:zlib');
const crypto = require('node:crypto');

const [, , file, noteArg, mode] = process.argv;
if (!file || !noteArg) {
  console.error('用法: node 抹上下文.cjs <session.v4.jsonl.zstd> <说明文本> [--dry]');
  process.exit(2);
}
const dry = mode === '--dry';
const SURFACE = new Set(['system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result']);

const raw = fs.readFileSync(file);
const origLen = raw.length;
const plain = z.zstdDecompressSync(raw).toString('utf8');
const lines = plain.split('\n').filter(Boolean);

// 折叠表面：遇到已有的 replace 就先把它遮住的节点删掉，再 push 自己
const surface = [];
const surfaceEvent = new Map(); // seq -> event（只为了下面断点检查）
let lastSeq = -1;
let droppedByEarlier = 0;
let openTurnSince = null;
for (let i = 1; i < lines.length; i++) {
  const e = JSON.parse(lines[i]);
  if (typeof e.seq === 'number' && e.seq > lastSeq) lastSeq = e.seq;
  if (e.type === 'turn/start') openTurnSince = e.seq;
  else if (e.type === 'turn/end') openTurnSince = null;
  if (!SURFACE.has(e.type)) continue;
  const op = e.surfaceOp;
  if (op && op.op === 'replace') {
    // 和 dsh 的 foldSurface 一致：被遮住的节点在「原位置」换成这一条（不是追加到末尾）。
    // 范围按表面顺序（两端节点所在下标之间），不是数值区间。
    const startIdx = surface.indexOf(op.startSeq);
    const endIdx = surface.indexOf(op.endSeq);
    if (startIdx < 0 || endIdx < 0 || endIdx < startIdx) {
      console.error(JSON.stringify({
        ok: false,
        reason: `replace 的端点不在当前表面里（startSeq=${op.startSeq} endSeq=${op.endSeq}）——表面折法和内核不一致，不敢动`,
        seq: e.seq,
      }, null, 1));
      process.exit(4);
    }
    const removed = endIdx - startIdx + 1;
    surface.splice(startIdx, removed, e.seq);
    droppedByEarlier += removed;
    surfaceEvent.set(e.seq, e);
    continue;
  }
  surface.push(e.seq);
  surfaceEvent.set(e.seq, e);
}

// ── 断点保护（2026-12-27 的坑）──────────────────────────────────
// 日志停在一轮没结束、或表面停在一次「还没有结果」的工具调用上时，抹除帧只遮得到
// 当时的表面；那一轮稍后补写出来的 tool/result 会留在表面上，变成没有对应 tool/call 的
// 孤立结果 —— DeepSeek 适配器发请求前严格配对，会报
//   DeepSeek Messages tool result has no matching call (INVALID_REQUEST)
// 而别的模型不查，所以表现为"只有 DeepSeek 这个模型用不了"。
// 这种时候拒绝抹（要硬来加 --force）。
if (!process.argv.includes('--force')) {
  const lastAssistant = [...surface].reverse().find(s => {
    const e = surfaceEvent.get(s);
    return e && e.type === 'assistant/message';
  });
  let unresolved = [];
  if (lastAssistant !== undefined) {
    const a = surfaceEvent.get(lastAssistant);
    const content = (a.data && a.data.message && a.data.message.content) || [];
    const calls = content.filter(b => b.type === 'tool-call').map(b => b.id);
    if (calls.length) {
      const results = surface.slice(surface.indexOf(lastAssistant) + 1)
        .filter(s => { const e = surfaceEvent.get(s); return e && e.type === 'tool/result'; })
        .map(s => { const m = surfaceEvent.get(s).data && surfaceEvent.get(s).data.message; return m && m.toolCallId; });
      unresolved = calls.filter(id => !results.includes(id));
    }
  }
  if (openTurnSince !== null || unresolved.length) {
    console.error(JSON.stringify({
      ok: false,
      reason: '这一轮还没跑完 / 最后一次工具调用还没有结果，现在抹会留下孤立的 tool/result（DeepSeek 模型会报 tool result has no matching call）。等这一轮结束（或 DSH 停干净、重启一次）再抹；要硬来加 --force。',
      openTurnSince,
      unresolvedToolCalls: unresolved,
    }, null, 1));
    process.exit(3);
  }
}

if (surface.length < 2) {
  console.log(JSON.stringify({ ok: true, note: '表面已经只剩系统提示，不用抹', surfaceNodes: surface.length }, null, 1));
  process.exit(0);
}

// 第 1 个表面节点是系统提示，不能替换
const startSeq = surface[1];
const endSeq = surface[surface.length - 1];
const shadowed = surface.slice(1);

const event = {
  type: 'user/message',
  seq: lastSeq + 1,
  time: Date.now(),
  data: {
    content: [{ type: 'text', text: noteArg }],
    source: { kind: 'user' },
    role: 'user',
    id: crypto.randomUUID(),
  },
  surfaceOp: { op: 'replace', startSeq, endSeq },
  sourceEventSeqs: shadowed,
};

const summary = {
  日志事件: lines.length - 1, 最后seq: lastSeq, 新事件seq: event.seq,
  抹前表面节点: surface.length, 被遮住: shadowed.length,
  startSeq, endSeq, 之前已被replace遮掉: droppedByEarlier, dry,
};
if (dry) { console.log(JSON.stringify(summary, null, 1)); process.exit(0); }

const line = JSON.stringify(event) + '\n';
const frame = z.zstdCompressSync(Buffer.from(line, 'utf8'), {
  params: { [z.constants.ZSTD_c_checksumFlag]: 1 },
});
const tmp = file + '.tmp-wipe';
fs.writeFileSync(tmp, Buffer.concat([raw, frame]));
fs.renameSync(tmp, file);

// 自证：旧字节一个没动
const after = fs.readFileSync(file);
summary.旧字节未改 = after.subarray(0, origLen).equals(raw);
summary.追加帧字节 = frame.length;
summary.文件共 = after.length;
console.log(JSON.stringify(summary, null, 1));
