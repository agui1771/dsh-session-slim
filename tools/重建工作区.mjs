// 重建 workspace.json 里的「工作区 → 会话」映射。
//
// 背景：DSH 侧栏读的是 ~/.dsh/storages/workspace.json；
//   workspace.json 丢了/空了，即使 90 个会话文件都在磁盘上，侧栏也是「暂无会话」。
//   本脚本按每个会话 header 里的 cwd，把它们重新挂回对应路径的工作区。
//
// 行为：
//   node 重建工作区.mjs            # 只打印「打算改成什么样」，不动文件
//   node 重建工作区.mjs --apply    # 真写；写之前自动备份 workspace.json.bak-<时间戳>
//
// 保留：已有工作区的 id、title、顺序，以及 archivedSessionIds / pinnedSessionIds。
// 不动：sessions 目录里的任何会话文件（只读它们的第一帧取 header）。

import { readFileSync, readdirSync, existsSync, writeFileSync, renameSync, copyFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import * as zlib from 'node:zlib';

const APPLY = process.argv.includes('--apply');
const HOME = process.env.HOME || homedir();
const H = process.env.DSH_HOME || join(HOME, '.dsh');
const S = join(H, 'sessions');
const WSF = join(H, 'storages', 'workspace.json');

const ZM = 4247762216;

function firstFrameText(buf) {
  let o = 0;
  if (buf.readUInt32LE(0) !== ZM) throw new Error('不是 zstd 帧');
  o = 4;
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
  return zlib.zstdDecompressSync(buf.subarray(0, o)).toString('utf8');
}

// 1) 扫盘：id -> {cwd, createdAt}
const sessions = new Map();
if (existsSync(S)) {
  for (const g of readdirSync(S, { withFileTypes: true })) {
    if (!g.isDirectory()) continue;
    const gd = join(S, g.name);
    for (const s of readdirSync(gd, { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const f = join(gd, s.name, 'session.v4.jsonl.zstd');
      if (!existsSync(f)) continue;
      try {
        const txt = firstFrameText(readFileSync(f));
        const first = txt.split('\n').find((x) => x.trim());
        const h = JSON.parse(first);
        sessions.set(s.name, {
          cwd: h.cwd,
          createdAt: Number(h.createdAt) || statSync(f).mtimeMs,
        });
      } catch (err) {
        console.log(`⚠ 读不出 header，跳过：${s.name}（${err.message}）`);
      }
    }
  }
}

const byCwd = new Map();
for (const [id, meta] of sessions) {
  if (!byCwd.has(meta.cwd)) byCwd.set(meta.cwd, []);
  byCwd.get(meta.cwd).push({ id, createdAt: meta.createdAt });
}
for (const arr of byCwd.values()) arr.sort((a, b) => b.createdAt - a.createdAt);

// 2) 读旧 registry（允许不存在 / 坏掉）
let old = null;
if (existsSync(WSF)) {
  try {
    old = JSON.parse(readFileSync(WSF, 'utf8'));
  } catch (err) {
    console.log(`⚠ 旧 workspace.json 解析失败（${err.message}），将整份重建`);
  }
}
const oldTables = old?.tables?.workspaces || {};
const oldIds = old?.global?.workspaceIds || [];
const idByPath = new Map();
for (const wid of oldIds) {
  const w = oldTables[wid];
  if (w?.path) idByPath.set(w.path, wid);
}

// 3) 组装新 registry
const workspaces = {};
const workspaceIds = [];
for (const [cwd, arr] of byCwd) {
  const wid = idByPath.get(cwd) || randomUUID();
  const prev = oldTables[wid];
  workspaces[wid] = {
    path: cwd,
    title: prev?.title || cwd.split('/').filter(Boolean).pop() || cwd,
    sessionIds: arr.map((x) => x.id),
    createdAt: prev?.createdAt || new Date(arr[arr.length - 1].createdAt).toISOString(),
    updatedAt: new Date().toISOString(),
  };
  workspaceIds.push(wid);
}
// 旧顺序优先
workspaceIds.sort((a, b) => {
  const ia = oldIds.indexOf(a);
  const ib = oldIds.indexOf(b);
  return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
});

const next = {
  unit: old?.unit || { name: 'workspace', version: 2 },
  global: {
    initialized: true,
    workspaceIds,
    archivedSessionIds: (old?.global?.archivedSessionIds || []).filter((id) => sessions.has(id)),
    pinnedSessionIds: (old?.global?.pinnedSessionIds || []).filter((id) => sessions.has(id)),
    ...(old?.global?.defaultWorkspaceId ? { defaultWorkspaceId: old.global.defaultWorkspaceId } : {}),
  },
  tables: { workspaces },
};

// 4) 打印
console.log(`DSH_HOME = ${H}`);
console.log(`扫到会话 ${sessions.size} 个，归出 ${workspaceIds.length} 个工作区\n`);
for (const wid of workspaceIds) {
  const w = workspaces[wid];
  console.log(`· ${w.path}  （title=${w.title}，${w.sessionIds.length} 个会话）`);
  for (const id of w.sessionIds.slice(0, 3)) console.log(`    ${id}`);
  if (w.sessionIds.length > 3) console.log(`    …另有 ${w.sessionIds.length - 3} 个`);
}
const covered = new Set(workspaceIds.flatMap((wid) => workspaces[wid].sessionIds));
const orphan = [...sessions.keys()].filter((id) => !covered.has(id));
console.log(`\n没归进任何工作区的会话：${orphan.length} 个`);
for (const id of orphan.slice(0, 10)) console.log(`  ${id}`);

if (!APPLY) {
  console.log('\n（这是预演。确认无误后加 --apply 真写）');
  process.exit(0);
}

// 5) 写：先备份，再原子替换
if (existsSync(WSF)) {
  const bak = `${WSF}.bak-${Date.now()}`;
  copyFileSync(WSF, bak);
  console.log(`\n· 已备份 → ${bak}`);
}
const tmp = `${WSF}.tmp-${process.pid}`;
writeFileSync(tmp, JSON.stringify(next, null, 2));
renameSync(tmp, WSF);
console.log(`· 已写入 ${WSF}（${statSync(WSF).size} 字节）`);
console.log('重启 DSH 后看侧栏。');
