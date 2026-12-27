// 工作区体检：侧栏「暂无会话」但设置里数得出会话数量时，先跑这个。
//
// 只说结论：DSH 侧栏不是直接扫 sessions 目录，而是读
//   ~/.dsh/storages/workspace.json（工作区 → sessionIds 列表）
// 所以「文件都在、侧栏却空」通常是这两处对不上：
//   · workspace.json 里没有工作区 / 工作区的 sessionIds 是空的
//   · workspace.json 引用的会话 id 在磁盘上找不到（或 header 读不出来被过滤掉）
//
// 用法: node 工作区体检.mjs
// 只读，不改任何文件。

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

const HOME = process.env.HOME || homedir();
const H = process.env.DSH_HOME || join(HOME, '.dsh');
const S = join(H, 'sessions');
const WSF = join(H, 'storages', 'workspace.json');

const line = (s = '') => console.log(s);
line(`HOME       = ${HOME}`);
line(`DSH_HOME   = ${H}`);
line(`sessions   = ${S}`);
line('');

// 1) 磁盘上有多少会话
const diskIds = new Map(); // id -> file path
const groups = [];
if (existsSync(S)) {
  for (const g of readdirSync(S, { withFileTypes: true })) {
    if (!g.isDirectory()) continue;
    const gd = join(S, g.name);
    const ids = [];
    for (const s of readdirSync(gd, { withFileTypes: true })) {
      if (!s.isDirectory()) continue;
      const f = join(gd, s.name, 'session.v4.jsonl.zstd');
      if (!existsSync(f)) continue;
      ids.push(s.name);
      diskIds.set(s.name, f);
    }
    groups.push({ name: g.name, ids });
  }
}
line(`=== 1) 磁盘上的会话：${diskIds.size} 个，${groups.length} 个分组 ===`);
for (const g of groups) {
  const sizes = g.ids.map((id) => statSync(diskIds.get(id)).size);
  const mb = (sizes.reduce((a, b) => a + b, 0) / 1048576).toFixed(1);
  line(`  ${g.name}  ${g.ids.length} 个 / ${mb} MB`);
}
line('');

// 2) workspace.json
let ws = null;
line('=== 2) workspace.json ===');
if (!existsSync(WSF)) {
  line(`  ✗ 不存在：${WSF}`);
  line('    说明工作区注册表没了 —— 侧栏会空，但会话文件还在。');
} else {
  try {
    ws = JSON.parse(readFileSync(WSF, 'utf8'));
    line(`  ✓ 可解析，${statSync(WSF).size} 字节，改于 ${statSync(WSF).mtime.toISOString()}`);
  } catch (err) {
    line(`  ✗ 解析失败：${err.message}`);
    line('    这就是侧栏空的直接原因。');
  }
}
line('');

const refIds = new Set();
if (ws) {
  const g = ws.global || {};
  const tables = ws.tables || {};
  const wss = tables.workspaces || {};
  const ids = g.workspaceIds || [];
  line(`  initialized = ${g.initialized}   workspaceIds = ${ids.length} 个工作区`);
  line(`  archivedSessionIds = ${(g.archivedSessionIds || []).length}   pinnedSessionIds = ${(g.pinnedSessionIds || []).length}`);
  line(`  defaultWorkspaceId = ${g.defaultWorkspaceId ?? '（未设）'}`);
  line('');
  for (const wid of ids) {
    const w = wss[wid];
    if (!w) {
      line(`  ✗ 工作区 ${wid} 在 workspaceIds 里，但 tables.workspaces 里没有记录`);
      continue;
    }
    const sess = w.sessionIds || [];
    for (const id of sess) refIds.add(id);
    const onDisk = sess.filter((id) => diskIds.has(id)).length;
    line(`  工作区 ${wid}`);
    line(`    path      = ${w.path}`);
    line(`    title     = ${w.title}`);
    line(`    sessionIds= ${sess.length} 个（磁盘上找得到 ${onDisk} 个）`);
    line(`    updatedAt = ${w.updatedAt}`);
  }
  for (const wid of Object.keys(wss)) {
    if (!ids.includes(wid)) {
      const sess = wss[wid].sessionIds || [];
      for (const id of sess) refIds.add(id);
      line(`  ⚠ tables 里还留着不在 workspaceIds 里的工作区 ${wid}（${wss[wid].path}，${sess.length} 个会话）`);
    }
  }
}
line('');

// 3) 双向对账
line('=== 3) 对账 ===');
const notInWs = [...diskIds.keys()].filter((id) => !refIds.has(id));
const missingOnDisk = [...refIds].filter((id) => !diskIds.has(id));
line(`  磁盘上有、但不在任何工作区里的会话：${notInWs.length} 个`);
if (notInWs.length && notInWs.length <= 12) for (const id of notInWs) line(`    · ${id}`);
if (notInWs.length > 12) line(`    （太多，只列前 12 个见上）`);
line(`  工作区引用、但磁盘上找不到的会话：${missingOnDisk.length} 个`);
for (const id of missingOnDisk.slice(0, 12)) line(`    · ${id}`);
line('');

// 4) projcache
const PC = join(H, 'storages', 'session_projcache', 'sessions');
let pc = 0;
if (existsSync(PC)) pc = readdirSync(PC).filter((f) => f.endsWith('.json')).length;
line(`=== 4) projcache 索引：${pc} 个（会话 ${diskIds.size} 个）===`);
line('');

// 5) 结论
line('=== 5) 结论 ===');
if (ws && (ws.global?.workspaceIds || []).length === 0) {
  line('  workspace.json 里一个工作区都没有 → 侧栏必然空。');
  line('  修法（择一）：');
  line('    a) 有 workspace.json 备份 → 拷回去再重启 DSH；');
  line('    b) 没有备份 → 在 DSH 侧栏点「+」新建工作区，路径填回原来的目录，');
  line('       会话会按 header.cwd 自动归位（前提是 header 能读出来，见第 1 步）。');
} else if (ws && refIds.size === 0) {
  line('  有工作区，但没有任何 sessionIds → 侧栏空。');
  line('  修法：把 workspace.json 里的 sessionIds 补回磁盘上那些 id，或新建一个指向同目录的工作区。');
} else if (ws && notInWs.length) {
  line(`  有 ${notInWs.length} 个会话没挂进任何工作区（可能是新装的、或工作区被重建过）。`);
  line('  修法：新建一个工作区指向原来的目录，或把 id 补进 workspace.json。');
} else if (ws) {
  line('  工作区和会话看起来对得上 —— 侧栏还是空的话，问题在客户端或 DSH 启动阶段，');
  line('  先看 dsh 启动日志，再试重启 DSH / 换个浏览器打开。');
}
