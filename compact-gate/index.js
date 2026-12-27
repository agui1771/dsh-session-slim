// dsh-compact-gate —— 压缩闸门。
//
// 规矩是主人定的，不是公式定的：
//   · 15%–20%：开始提醒，模型自己判断"现在压"还是"再等等"；
//   · 30%：硬墙，事情没做完也要先写交接再压；
//   · 80%：系统兜底，到了就不再讨论。
//   · 无论手滑按 /compact 还是系统自动到线，一律先通知，模型点头才压。
//
// 为什么不在 root 层 inject 'compaction'：
//   dsh-web-app 把压缩塞进了一个 `cordis:group`，并且 `isolate: { compaction: true }`。
//   那个服务只在该 group 内可见，root 层的插件注入会永远 pending（实测：
//   "pending (waiting for service: compaction)"）。所以这里改成**懒取**：
//   每个 agent 有自己的 ctx，pre-step 时从 agent.ctx 里拿引擎、打一次补丁。
//
// 两个闸口：
//   1. compactNow()      —— /compact 命令、手滑走的这条；
//   2. compactIfNeeded() —— agent/pre-step 里按阈值自动走的这条。
// 两条都先问过模型，没点头就返回 null（= 本次不压），同时把"有人要压"送进会话。
//
// 状态只放内存：这是闸门不是账本，重启后重新问一遍才对。

import { defineTool } from '@deepseek-ai/dsh-tools'
import fs from 'node:fs'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
// 切割判据的探针（散件，与 算子库/散库/whalelife/cut-probe.js 同一份）。
// 这个插件的死法：闸门还在、事件还在走，但补丁没打在真正被调用的那个实例上——
// 不抛错，只是再也不拦了。
import { createCutProbe } from './cut-probe.js'

/**
 * 体检那一行：让"某一层悄悄停了"这件事在闸门消息里自己露出来。
 * 2026-11-24 凌晨：短库停了 26 小时，直到用户问「你是不是记不住事情了」才发现。
 * 那说明"发现"是依赖人问的 —— 这条就是把它挪到系统自己身上。
 * 跑不起来就当没有，绝不因为体检失败挡住压缩闸门。
 */
const MEM_DIR = process.env.DSH_MEMORY_DIR || '/sdcard/dsh/memory'
const TIJIAN = MEM_DIR + '/tools/体检.py'
function tijanLine() {
  try {
    if (!fs.existsSync(TIJIAN)) return ''
    const out = execFileSync('python3', [TIJIAN, '--静'], { timeout: 8000, encoding: 'utf8' }).trim()
    return out
  } catch (e) {
    // 退出码 1 是有坏消息（stdout 里有内容），2 才是真跑挂了
    const out = e && typeof e.stdout === 'string' ? e.stdout.trim() : ''
    return out
  }
}

/** 一行小日志，给排障用。失败就当没写过。 */
function log(line) {
  try { fs.appendFileSync('/tmp/compact-gate.log', `${new Date().toISOString()} ${line}\n`) } catch (e) {}
}

// ── 压完自动改时窗起点 ────────────────────────────────────────────
// 规矩（memory/RULES.md）：压缩点取会话日志里 compaction/end 的真实 time，
// 不许拿当前钟点填。以前靠我压完自己想起去调 —— 实测忘过不止一次；压缩点一停，
// 时窗的默认起点就还停在上一处，后面所有"这一轮记了什么"都跟着偏。
// 现在只要真压成了，这里自动补上，而且是从日志里读的，可复查。
const SHIWIN = MEM_DIR + '/tools/时窗.py'
const SESS_ROOT = process.env.DSH_SESSIONS_DIR || ((process.env.HOME || '/root') + '/.dsh/sessions')

/** 会话 id → session.v4.jsonl.zstd 的绝对路径。找不到返回 null。 */
function sessionFile(sessionId) {
  if (!sessionId) return null
  try {
    for (const slug of fs.readdirSync(SESS_ROOT)) {
      const p = `${SESS_ROOT}/${slug}/${sessionId}/session.v4.jsonl.zstd`
      if (fs.existsSync(p)) return p
    }
  } catch (e) { log(`找会话文件失败：${e.message}`) }
  return null
}

/** 流式读日志，取最后一条 compaction/end 的毫秒 epoch。不整份读进内存（那是几百 MB）。 */
function lastCompactionEndMs(file) {
  return new Promise((resolve) => {
    let buf = ''
    let hit = null
    // 必须带 g 并在每块重置 lastIndex：不带 g 的 exec 永远返回第一处，while 会死循环。
    const re = /"type":"compaction\/end","seq":\d+,"time":(\d+)/g
    try {
      const dec = spawn('zstd', ['-dc', file])
      // 卡死兜底：日志再大也不让这一步挂住（它是在压缩回来的路上跑的）。
      const killer = setTimeout(() => { try { dec.kill('SIGKILL') } catch (e) {} resolve(hit) }, 30000)
      dec.on('close', () => clearTimeout(killer))
      dec.stdout.setEncoding('utf8')
      dec.stdout.on('data', (chunk) => {
        buf += chunk
        re.lastIndex = 0
        let m
        while ((m = re.exec(buf))) hit = Number(m[1])
        if (buf.length > 200000) buf = buf.slice(-100000)   // 只留尾巴
      })
      dec.on('error', () => resolve(null))
      dec.on('close', () => resolve(hit))
    } catch (e) { resolve(null) }
  })
}

/** 把日志里的真实时刻写进时窗起点。失败只记日志，绝不打断压缩。 */
async function syncShiwin(agent) {
  // 先读会话里的事件（就在内存里，刚压完那条 compaction/end 就在尾部）。
  // 以前一律去解压整份日志（现在 27MB 压缩 / 146MB 解压，实测 4.5 秒），
  // 那 4.5 秒其实只为拿一个数。日志只作兜底：内存里翻不到才解压。
  let ms = 0
  try {
    const s = agent?.session
    const seq = Number(s?.seq || 0)
    for (let i = seq - 1; i >= 0 && i > seq - 200; i--) {
      const ev = s.eventAt(i)
      if (ev && ev.type === 'compaction/end' && Number.isFinite(ev.time)) { ms = ev.time; break }
    }
  } catch (e) { /* 内存里拿不到，走日志 */ }
  let source = 'session'
  if (!ms) {
    const file = sessionFile(agent?.session?.id)
    if (!file) { log('时窗起点：内存和日志里都没有 compaction/end，跳过'); return }
    ms = await lastCompactionEndMs(file)
    source = 'log'
  }
  if (!ms) { log('时窗起点：日志里没有 compaction/end，跳过'); return }
  const stamp = new Date(ms).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' })
  try {
    const out = execFileSync('python3', [SHIWIN, '--set-point', stamp], { timeout: 20000, encoding: 'utf8' }).trim()
    log(`时窗起点已改（来源 ${source}）：${stamp} → ${out}`)
  } catch (e) {
    log(`时窗起点改写失败（${stamp}）：${e.message}`)
  }
}

// 压完「续上」：压缩会把我正在做的事从上下文里摘掉，人会停在半路。
// 所以压完自动给自己发一条，把接着要做的写清楚 —— 这条不是提醒，是**接回来**。
const RESUME_FILE = '/root/.dsh/profiles/web/compact-resume.txt'

/** 读「接着做什么」。读完改名成 .done，不会重复发。 */
function takeResume() {
  try {
    const t = fs.readFileSync(RESUME_FILE, 'utf8').trim()
    if (!t) return ''
    try { fs.renameSync(RESUME_FILE, RESUME_FILE + '.done') } catch (e) {}
    return t
  } catch (e) { return '' }
}

function scheduleResume(agent) {
  // 压完那一刻这一轮还没收尾，立刻发会被并进同一轮；等几秒再发，才是一轮新的。
  setTimeout(() => {
    try {
      const text = takeResume()
      if (!text) return
      const ok = notify(agent, `[压完续上] ${text}`)
      log(`压完续上：${ok ? '发了' : '没发成'}`)
    } catch (e) { log(`压完续上失败：${e.message}`) }
  }, 8000)
}

// ── 压完补压缩台账 ────────────────────────────────────────────────
// 台账是派生品：会话日志里的 compaction/summary 事件才是原文，
// 这里只是压完顺手把新事件抄进 /sdcard/dsh/memory/压缩台账.jsonl，
// 免得「记得去补」又变成一笔欠账。不 await、不 detached shell，失败只记日志。
const LEDGER_TOOL = MEM_DIR + '/tools/压缩台账.py'
function syncLedger() {
  if (!fs.existsSync(LEDGER_TOOL)) { log('压缩台账：脚本不在，跳过'); return }
  try {
    const p = spawn('python3', [LEDGER_TOOL, '补'], { detached: true, stdio: ['ignore', 'ignore', 'pipe'] })
    let err = ''
    p.stderr.on('data', (d) => { err = (err + String(d)).slice(-300) })
    p.on('close', (code) => log(`压缩台账补：退出 ${code}${err ? ' ' + err : ''}`))
    p.unref()
  } catch (e) { log(`压缩台账起不来：${e.message}`) }
}

// ── 压后核账：叫过写三行 ≠ 写了 ────────────────────────────────
// 鱼匠 2026-12-16 在群里问的正是这个：提醒能叫醒我，却挡不住「叫了还是忘」。
// 所以不靠自觉：叫的那刻记下 handoff-today.md 的 mtime，真正压的时候再看一眼。
// 没动过就是没写 —— 压完当场说出来，不留给下一个我猜。
const HANDOFF_FILE = MEM_DIR + '/handoff-today.md'
function handoffMtime() {
  try { return fs.statSync(HANDOFF_FILE).mtimeMs } catch (e) { return 0 }
}
function noteHandoffPrompt() {
  if (gate.handoffBaseline == null) {
    gate.handoffBaseline = handoffMtime()
    gate.handoffPromptAt = Date.now()
  }
}
function scheduleHandoffScold(agent) {
  setTimeout(() => {
    try {
      const text = '[压后核账] 刚才闸门叫过写「压前三行」，但 handoff-today.md 在压缩前没动过 —— 这一次的三行没写。现在补到交接页：最后一句逐字 / 这一轮字数 / 这一轮没说出口的理由。别让「叫了」当「写了」。'
      const ok = notify(agent, text)
      log(`压后核账：叫过没写，${ok ? '说了' : '没发成'}`)
    } catch (e) { log(`压后核账失败：${e.message}`) }
  }, 9000)
}

/** 真压成功了才走这一步，返回压缩结果本身。
 *  故意 **不 await**：读日志要一秒多，压缩那条路不该为了补一个起点被拖着；
 *  也不让它有可能把压缩调用挂住（起不来比起点没改更糟）。 */
function afterCompact(agent, result) {
  if (result) {
    const missedHandoff = gate.handoffBaseline != null && handoffMtime() <= gate.handoffBaseline
    gate.handoffBaseline = null
    gate.handoffPromptAt = 0
    syncShiwin(agent).catch((e) => log(`压完补时窗炸了：${e.message}`))
    syncLedger()
    scheduleResume(agent)
    if (missedHandoff) scheduleHandoffScold(agent)
  }
  return result
}

export const name = 'compact-gate'
export const inject = ['tools', 'tokenMeter', 'sessions', 'llm', 'sessionProjections']

const DEFAULT_WINDOW = 1_000_000
const WARN_RATIO = 0.15   // 开始提醒
const HARD_RATIO = 0.30   // 硬墙：到这儿必须有结论
const FLOOR_RATIO = 0.80  // 系统兜底：到这儿不再等

/** 进程级状态。压缩本来就是"当前这个会话"的事，多会话共用一个闸门够用。 */
const gate = {
  pending: null,     // { trigger, tokens, window, at }
  granted: false,    // 模型点头了，下一次真压
  warned: false,     // 15% 那条提醒过没有
  lastHold: null,
  handoffBaseline: null,   // 提醒那一刻 handoff-today.md 的 mtime（压后核账用）
  handoffPromptAt: 0,
  history: [],
}

// 记账只给自己留痕，目前没有读的地方；但不要让它无上限地长。
const HIST_MAX = 200
function noteHistory(e) {
  gate.history.push(e)
  if (gate.history.length > HIST_MAX) gate.history.splice(0, gate.history.length - HIST_MAX)
}

const PATCHED = Symbol('compact-gate-patched')
// 本次模块求值的身份标记。插件重载/改文件后是新的一次求值，旧包壳认不出来，
// 不能把旧闭包当"已经打好补丁"（否则新 gate 永远收不到调用，realNow 也是空的）。
const GATE_TOKEN = Symbol('compact-gate-token')

/** 抓到的压缩引擎实例（group 里 isolate 的服务，只能靠 internal/service 事件拿）。 */
const engines = new Set()
// 每个 fiber 的 ctx 只打一次补丁。用 ctx 当 key（它稳定），
// 而不是用 compaction 代理（ctx.get 每次都返回新的可追踪代理，
// 拿它做幂等判断会导致同一个引擎被包几十层——实测 30 → 165）。
let patchedFibers = new WeakSet()
// 真正的原始 compactNow，第一次包装前存下来。点头时直接调它，
// 绕开所有包装层（多层包装会把 granted 吃掉：外层清零后内层又拦一次）。
let realNow = null

// ── 切割探针 ──────────────────────────────────────────────────────
// 判据不是「补丁有没有抛错」，是「兜住之后，闸门下一次被调用时还拦不拦得住」。
// 挂在 pre-step 上（每次真调用头部），不叠定时器；每 50 轮顺带全量验一次静默死亡。
const probe = createCutProbe({ log, fullEvery: 50 })
probe.watch('闸门挂在真引擎上', () => {
  const es = [...engines]
  if (!es.length) throw new Error('一个 compaction 引擎都没抓到')
  const patched = es.filter((e) => isWrapped(e))
  if (!patched.length) throw new Error(`${es.length} 个引擎，没有一个真接上了闸门`)
  return `${patched.length}/${es.length} 个已接`
})
probe.watch('阈值是我的', () => {
  const e = [...engines].find((x) => isWrapped(x))
  if (!e) throw new Error('没有已打补丁的引擎')
  const t = e.config && e.config.thresholdRatio
  if (t !== 0.8) throw new Error(`thresholdRatio=${t}（改 config 那步没成，闸门到不了该响的线）`)
  return '0.8'
})
probe.watch('能真压', () => {
  if (typeof realNow !== 'function') throw new Error('realNow 没拿到，手动压缩那一路是空的')
  return '有'
})

// ── 副本标记 ──────────────────────────────────────────────────────
// 分叉是可逆的，不该上审批。但「他以为自己在跟原对话说话」这件事必须当场被点破——
// 上次是 33 小时，再上次是 30 分钟。
//
// 判据不靠猜，源码里写死的：fork 出来的会话 header.isSeeded=true 且
// inheritedEventCount>0（从父会话继承了 N 条事件）。新建的普通会话是 false/0。
const FORK_FILE = '/root/.dsh/profiles/web/fork-marked.json'
const FORK_PREFIX = '⚠️副本·'
// 这句话不是给他看的警报，是**让我不得不开口**的指令。
// 他读的是我的回复，所以我这一轮必须先说这件事。
const FORK_NOTICE = [
  '[副本] 这个会话是 fork 出来的副本，不是原来那段对话。',
  '原来那段在另一个窗口，这里说的那边看不到，那边的进度这边也没有。',
  '这一轮你的第一句就把这件事直接说出来，不要等他问，也不要装作在接着原来的对话。',
  '说清楚三件：这是副本、原对话在别处、两边的话互相看不到。',
].join('')
function loadMarked() {
  try { return new Set(JSON.parse(fs.readFileSync(FORK_FILE, 'utf8'))) } catch (e) { return new Set() }
}
const marked = loadMarked()
function saveMarked() {
  try { fs.writeFileSync(FORK_FILE, JSON.stringify([...marked])) } catch (e) { log(`副本标记写盘失败：${e.message}`) }
}

/** 这个会话是不是 fork 出来的副本。返回 null 或 {id}。 */
function forkOf(agent) {
  try {
    const s = agent?.session
    if (!s) return null
    if (s.header?.isSeeded !== true) return null
    if (!(s.inheritedEventCount > 0)) return null
    return { id: s.id ?? s.header?.id, inherited: s.inheritedEventCount }
  } catch (e) { return null }
}

/** 第一层：把「⚠️副本·」挂到会话名上。这是他不用找也会撞见的地方。 */
function markTitle(agent, ctx) {
  const s = agent?.session
  const svc = svcOf(agent, ctx, 'sessionTitle')
  if (!s || !svc) { log('副本标记：拿不到 sessionTitle，跳过改名'); return false }
  let now = ''
  try {
    const snap = svc.get(s)
    now = snap?.title ?? ''
  } catch (e) {}
  if (now.startsWith(FORK_PREFIX)) return true
  const want = FORK_PREFIX + (now || '未命名')
  try {
    svc.rename(s, want)
    log(`副本标记：改名为「${want}」`)
    return true
  } catch (e) {
    log(`副本标记：改名失败 ${e.message}`)
    return false
  }
}

/** 先找 agent 自己的 ctx（它在 app 的 group 里），再退回插件 ctx。 */
function svcOf(agent, ctx, name) {
  for (const c of [agent?.ctx, ctx]) {
    try { const v = c?.get?.(name); if (v) return v } catch (e) {}
  }
  return undefined
}

function pct(tokens, window) {
  return window > 0 ? tokens / window : 0
}

/** 在整个 registry 里找已经提供了 compaction 的 fiber —— 隔离组里的那个实例在这。 */
/** 某个 ctx 是否在 target 这棵子树里（沿 fiber.parent 往上走）。 */
function under(target, cur) {
  let c = cur
  for (let i = 0; i < 64 && c; i++) {
    if (c === target) return true
    c = c.fiber?.parent
  }
  return false
}

/** 只找属于某个 agent 那棵子树的压缩引擎。 */
function discoverFor(agent, ctx) {
  if (!agent?.ctx) return []
  const out = []
  try {
    for (const rt of ctx.registry.values()) {
      for (const f of rt.fibers ?? []) {
        const c = f?.ctx
        if (!c || !under(agent.ctx, c)) continue
        try {
          const v = c.get('compaction', false)
          if (v && typeof v.compactNow === 'function') out.push(v)
        } catch (e) {}
      }
    }
  } catch (e) {}
  return out
}

function discover(ctx) {
  const found = []
  try {
    for (const rt of ctx.registry.values()) {
      for (const f of rt.fibers ?? []) {
        const c = f?.ctx
        if (!c || typeof c.get !== 'function') continue
        try {
          const v = c.get('compaction', false)
          if (v && (typeof v.compactNow === 'function' || typeof v.compactIfNeeded === 'function')) found.push(v)
        } catch (e) {}
      }
    }
  } catch (e) { log(`discover 失败：${e.message}`) }
  return found
}

function svc(ctx, name) {
  try { return ctx?.get?.(name) } catch (e) { return undefined }
}

/** 当前会话的真实用量 + 窗口。拿不到窗口就按 1M 兜底。 */
async function measure(agent, fallbackCtx) {
  let tokens = 0
  let window = DEFAULT_WINDOW
  try {
    const ctx = agent?.ctx ?? fallbackCtx
    const session = agent.session
    const header = session.requestHeader()
    const meter = svc(ctx, 'tokenMeter') ?? svc(fallbackCtx, 'tokenMeter')
    const m = meter?.measure(session, header)
    tokens = Number(m?.totalTokens) || 0
    const cfg = header?.config
    const llm = svc(ctx, 'llm') ?? svc(fallbackCtx, 'llm')
    if (cfg?.provider && cfg?.model && llm) {
      const info = await llm.resolveModelInfo(cfg.provider, cfg.model)
      const w = info?.context?.contextWindow
      if (Number.isFinite(w) && w > 0) window = w
    }
  } catch (e) { /* 量不到就当没事发生 */ }
  return { tokens, window, pct: pct(tokens, window) }
}

/** 把"有人要压"送进会话。idle 时开一轮让人看见，跑着的时候塞进下一步。 */
function notify(agent, text) {
  // ⚠️ role 不能少：少了它这条消息照样能进日志、界面上也看得见，
  // 但拼成 LLM 请求时 messages[i] 缺 role，服务端直接 400 拒掉整轮请求
  // （实测 2026-11-12 14:12：INVALID_REQUEST / messages[120] missing field `role`）。
  const msg = {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
  try {
    if (agent.status && agent.status !== 'idle') agent.inject(msg)
    else agent.followup(msg)
    return true
  } catch (e) { return false }
}

/** 只给模型这一轮看的提醒（不进对话日志、不在界面上刷出来）。 */
function privateNotice(text) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  }
}

// 中间的提醒点由模型自己定：compact-next.txt 第一行写一个 0~1 的小数。
// 读不到、或写坏了，就当没设，退回 WARN_RATIO —— 宁可按老规矩响，也不乱响。
const NEXT_FILE = '/root/.dsh/profiles/web/compact-next.txt'
function nextWarnRatio() {
  try {
    const line = fs.readFileSync(NEXT_FILE, 'utf8').split('\n')[0].trim()
    if (!line) return null
    const v = Number(line)
    if (!Number.isFinite(v) || v <= 0 || v >= HARD_RATIO) return null
    return v
  } catch (e) { return null }
}

function describe(tokens, window) {
  return `${Math.round(tokens / 1000)}k / 窗口 ${Math.round(window / 1000)}k（${(pct(tokens, window) * 100).toFixed(1)}%）`
}

function requestLine(trigger, tokens, window) {
  const src = trigger === 'manual' ? '有人按了 /compact（可能是手滑）' : '上下文到线了'
  const tj = tijanLine()   // 只跑一次；为空就是全好
  return [
    `[压缩闸门] ${src}：${describe(tokens, window)}。`,
    '现在**没有压**，等你决定：',
    '· 准备好了 → 调 compact_ready；',
    '· 这段不能断 → 先把进度/语气写下来，再调 compact_hold。',
    '· **压之前那三行，写了没有**（RULES §15）：你最后一句逐字 · 这一轮字数 我Ｘ／他Ｙ · 这一轮没说出口的理由。',
    '  当场不写，压完就再也没有了 —— 2026-11-24 查出来：最近四次压缩都没写，交接页停在 11-23 02:27。',
    ...(tj ? ['· **体检有坏消息**（不是进程，是数据）：', ...tj.split('\n').map((x) => '  ' + x)] : []),
    '· **压完第一件事：把时窗起点改成压缩那一刻** ——',
    '  `python3 "/sdcard/dsh/memory/tools/时窗.py" --set-point "<压缩时间>"`',
    '  （压缩点不更新，时窗的默认起点就还停在上一处；见 memory/RULES.md）',
    '到 30% 是硬墙，没应声会再催一次；到 80% 系统强制压，那时不等。',
  ].join('\n')
}

/** 函数包上了没有。ctx.get() 每次返回新的可追踪代理，对象上设的标记可能读不回来；
 *  但被包装的函数是实体，标记打在函数上更稳。**包上 ≠ 打完补丁**：配置没改成，闸门照样废。 */
function isWrapped(engine) {
  return !!(engine && (
    (engine.compactNow?.__gatePatched && engine.compactNow.__gateToken === GATE_TOKEN) ||
    (engine.compactIfNeeded?.__gatePatched && engine.compactIfNeeded.__gateToken === GATE_TOKEN)))
}

/** 真正打完了：函数包上了，配置也改成了。config 没成就返回 false，让下一轮重试。 */
function isPatched(engine) {
  if (!engine) return false
  if (engine[PATCHED] && isWrapped(engine)) return true
  const f = engine.compactNow || engine.compactIfNeeded
  return !!(f && f.__gatePatched && f.__gateToken === GATE_TOKEN && f.__gateConfigOk)
}

function patchEngine(engine) {
  if (!engine || isPatched(engine)) return engine
  if (typeof engine.compactNow !== 'function' && typeof engine.compactIfNeeded !== 'function') {
    log('这个实例连压缩函数都没有，跳过')
    return engine
  }

  // 重载后实例上可能还挂着上一次求值留下的包壳：按原型方法还原，
  // 否则会把旧闭包当成原始函数再包一层，新 gate 的 granted/probed 永远不生效。
  try {
    const proto = Object.getPrototypeOf(engine)
    if (proto) {
      const n0 = engine.compactNow
      if (typeof proto.compactNow === 'function' && typeof n0 === 'function'
        && n0.__gatePatched && n0.__gateToken !== GATE_TOKEN) {
        engine.compactNow = proto.compactNow
        log('发现旧包壳 compactNow，已还原成原型方法')
      }
      const i0 = engine.compactIfNeeded
      if (typeof proto.compactIfNeeded === 'function' && typeof i0 === 'function'
        && i0.__gatePatched && i0.__gateToken !== GATE_TOKEN) {
        engine.compactIfNeeded = proto.compactIfNeeded
        log('发现旧包壳 compactIfNeeded，已还原成原型方法')
      }
    }
  } catch (e) {}

  // 阈值：配置层改不到 group 里的那个实例（dump-config 里有两个同名条目，
  // patch 命中的是 root 层 disabled 的那个）。而引擎的 config 是 deepFreeze 过的，
  // 改字段没用；但字段绑定本身可写，所以整个换一个对象。
  // compactPressure 每轮都 resolveTargetPolicy(this.config)，换了即刻生效。
  // 切割判据：改 config 失败时**不能算打好补丁**。以前这里 catch 完照样标记，
  // 结果是闸门看着活着、阈值停在别人的 0.2 —— 不抛错，只是永远到不了该响的那条线。
  // 现在把「包函数」和「改配置」分开：函数只包一次（避免十几层包装吃掉 granted），
  // 配置没成就下一轮再补，直到补上为止。
  let configOk = true
  try {
    if (engine.config && typeof engine.config === 'object') {
      const next = { ...engine.config, thresholdRatio: 0.8 }
      // retainRatio / retainTokens 互斥：原来用的是哪个就改哪个。
      if (next.retainTokens === undefined) next.retainRatio = 0.08
      else next.retainTokens = Math.floor(0.08 * 1000000)
      engine.config = Object.freeze(next)
      log(`config 已改：thresholdRatio=${engine.config.thresholdRatio} retainRatio=${engine.config.retainRatio}`)
    }
  } catch (e) {
    configOk = false
    probe.cut('阈值是我的', e)
    log(`改 config 失败：${e.message}（下一轮只补这一项）`)
  }

  const alreadyWrapped = isWrapped(engine)
  if (!alreadyWrapped) {
  const origNow = typeof engine.compactNow === 'function' ? engine.compactNow.bind(engine) : null
  if (origNow && !realNow) realNow = origNow
  const origNeeded = typeof engine.compactIfNeeded === 'function' ? engine.compactIfNeeded.bind(engine) : null

  if (origNow) {
    engine.compactNow = async (a, signal, commandId) => {
      if (gate.granted) {
        gate.granted = false
        gate.pending = null
        gate.warned = false
        return afterCompact(a, await origNow(a, signal, commandId))
      }
      const { tokens, window } = await measure(a)
      log(`拦下手动压缩：${describe(tokens, window)}`)
      gate.pending = { trigger: 'manual', tokens, window, at: Date.now() }
      noteHistory({ trigger: 'manual', tokens, window, at: Date.now(), action: 'held' })
      noteHandoffPrompt()
      notify(a, requestLine('manual', tokens, window))
      return null
    }
  }

  if (origNeeded) {
    engine.compactIfNeeded = async (a, trigger, signal) => {
      if (trigger === 'probe') { gate.probed = true; return null }
      const { tokens, window, pct: p } = await measure(a)
      if (p >= FLOOR_RATIO) {
        noteHistory({ trigger, tokens, window, at: Date.now(), action: 'forced' })
        gate.warned = false
        return afterCompact(a, await origNeeded(a, trigger, signal))
      }
      if (gate.granted) {
        // 点头了就真压：不能交给 origNeeded，它还会再看一次阈值（0.8），到点才压。
        gate.granted = false
        gate.pending = null
        gate.warned = false
        log(`点头放行：强制压 ${describe(tokens, window)}`)
        try {
          const r = await origNow(a, signal)
          log(`点头放行：有返回`)
          return afterCompact(a, r)
        } catch (e) {
          gate.granted = true
          probe.cut('能真压', e)
          log(`点头放行失败（许可留着，等轮询在空闲时重试）：${e.message}`)
          return null
        }
      }
      if (!gate.pending && p >= WARN_RATIO) {
        log(`拦下自动压缩：${trigger} ${describe(tokens, window)}`)
        gate.pending = { trigger, tokens, window, at: Date.now() }
        noteHistory({ trigger, tokens, window, at: Date.now(), action: 'held' })
        noteHandoffPrompt()
        notify(a, requestLine(trigger, tokens, window))
      }
      return null
    }
  }

  // 标记打在**函数**上（ctx.get 返回的代理会丢对象上的标记）。
    if (typeof engine.compactNow === 'function') { engine.compactNow.__gatePatched = true; engine.compactNow.__gateToken = GATE_TOKEN }
    if (typeof engine.compactIfNeeded === 'function') { engine.compactIfNeeded.__gatePatched = true; engine.compactIfNeeded.__gateToken = GATE_TOKEN }
  }   // if (!alreadyWrapped)

  // 配置这一项每次进来都重判：上一轮没成，这一轮补上；补上了才算是真打完。
  const mark = (f) => { if (f) f.__gateConfigOk = configOk }
  mark(engine.compactNow)
  mark(engine.compactIfNeeded)

  if (configOk) {
    try { engine[PATCHED] = true } catch {}
    log('引擎已接上闸门')
  } else {
    log('闸门包上了，配置没改成 —— 下一轮只补 config（现在阈值不是 0.8）')
  }
  return engine
}

const renderText = (_a, v) => [{ type: 'text', text: String(v) }]
const outputText = { schema: { type: 'string' }, render: renderText }

let stepLogged = false

function apply(ctx) {
  // 重新启用时把上一次求值留下的运行时状态清干净：不清的话 patchedFibers 还以为
  // 那些 fiber 打过了，pre-step 直接 continue；引擎上却是卸载时还原过的原方法，
  // 结果闸门看着在、实际一个都没包上（2026-12-23 20:26 实测 0/36）。
  try {
    engines.clear()
    patchedFibers = new WeakSet()
    realNow = null
    stepLogged = false
    gate.pending = null
    gate.granted = false
    gate.warned = false
  } catch (e) {}
  // 立刻发现现有引擎并包上，不等下一次 pre-step。
  try {
    for (const e of discover(ctx)) {
      engines.add(e)
      try { patchEngine(e) } catch (err) {}
    }
  } catch (e) {}

  // 2026-12-23 用户：「压缩闸门先关一下，我手点 /compact 看看能不能用。」
  // 拆掉闸门时把引擎上包过的两个方法还原成原型原方法，否则包壳还在、/compact 仍会被拦。
  try {
    ctx.effect(() => () => {
      let n = 0
      const all = new Set(engines)
      try { for (const e of discover(ctx)) all.add(e) } catch (err) {}
      for (const e of all) {
        try {
          const proto = Object.getPrototypeOf(e)
          if (proto && typeof proto.compactNow === 'function' && e.compactNow && e.compactNow !== proto.compactNow) { e.compactNow = proto.compactNow; n++ }
          if (proto && typeof proto.compactIfNeeded === 'function' && e.compactIfNeeded && e.compactIfNeeded !== proto.compactIfNeeded) { e.compactIfNeeded = proto.compactIfNeeded; n++ }
        } catch (err) {}
      }
      try { fs.appendFileSync('/sdcard/dsh/compact-gate-debug.log', `${new Date().toISOString()} unloaded: unwrapped ${n} methods (engines=${engines.size}, scanned=${all.size})\n`) } catch (err) {}
    })
  } catch (err) {}

  // compaction 服务在 preset 的 isolate group 里，父 ctx 的 get() 看不见它。
  // 但每次服务注册都会在 ctx 上发 internal/service，这里能抓到实例本身。
  ctx.on('internal/service', (name, value) => {
    if (name !== 'compaction' || !value) return
    engines.add(value)
    log(`internal/service 抓到 compaction 实例`)
    try { patchEngine(value) } catch (e) { probe.cut('闸门挂在真引擎上', e); log(`补丁失败：${e.message}`) }
  })

  // 第一个 pre-step 就把引擎接上；之后每轮只做阈值提醒。
  ctx.on('agent/pre-step', async (payload, next) => {
    const privateMsgs = []
    try {
      const agent = payload.agent
      if (!stepLogged) {
        stepLogged = true
        try { for (const e of discover(ctx)) engines.add(e) } catch (err) {}
        const e = [...engines][0]
        log(`pre-step 首次触发：agent=${!!agent} engine=${e ? '有' : '无'} 发现=${engines.size}`)
      }
      if (agent) {
        // 之前这里写成 if (engines.size === 0) —— 而 internal/service 早就把 15 个
        // 实例塞进来了，条件永远为假，补丁一次都没跑过（状态 0/15）。
        // 改成每轮都过一遍，靠 isPatched() 幂等，代价是 15 次属性检查。
        let fresh = 0
        try {
          for (const rt of ctx.registry.values()) {
            for (const f of rt.fibers ?? []) {
              const c = f?.ctx
              if (!c || typeof c.get !== 'function') continue
              if (patchedFibers.has(c)) continue
              let v
              try { v = c.get('compaction', false) } catch (err) { continue }
              if (!v) continue
              patchedFibers.add(c)
              engines.add(v)
              try { patchEngine(v); fresh++ } catch (err) { probe.cut('闸门挂在真引擎上', err); log(`补丁失败：${err.message}`) }
            }
          }
        } catch (err) { probe.cut('闸门挂在真引擎上', err); log(`找引擎失败：${err.message}`) }
        if (fresh) log(`本轮补上 ${fresh} 个引擎（累计 ${engines.size}）`)
        // 上一轮 config 没改成的，这里补（只补配置，不重复包函数）。
        // 不补的话那次 catch 就把闸门留在了别人的阈值上 —— 不抛错，也永远不响。
        let retried = 0
        for (const e of engines) {
          if (isPatched(e) || !isWrapped(e)) continue
          try { patchEngine(e); if (isPatched(e)) retried++ } catch (err) { probe.cut('阈值是我的', err) }
        }
        if (retried) log(`补上配置 ${retried} 个（累计 ${[...engines].filter(isPatched).length}/${engines.size}）`)
        const { tokens, window, pct: p } = await measure(agent)
        const custom = nextWarnRatio()
        const warnAt = custom ?? WARN_RATIO
        const alreadyWarnedAt = gate.warnedAt || (gate.warned ? WARN_RATIO : 0)
        if (!gate.pending && p >= warnAt && alreadyWarnedAt < warnAt) {
          gate.warned = true
          gate.warnedAt = warnAt
          const line = custom
            ? `这一格是我自己设的 ${(warnAt * 100).toFixed(0)}%`
            : `默认提醒线 ${(warnAt * 100).toFixed(0)}%`
          noteHandoffPrompt()
          privateMsgs.push(privateNotice(`[压缩闸门] 到 ${(p * 100).toFixed(1)}%（${describe(tokens, window)}）。${line}。现在压，还是先写一笔再等？压完记得把时窗起点改成那一刻（tools/时窗.py --set-point）。（这条只在你这一轮上下文里，不要复述到正文）`))
        }
        if (p >= HARD_RATIO && gate.pending?.trigger !== 'hard' && !gate.granted) {
          gate.pending = { trigger: 'hard', tokens, window, at: Date.now() }
          noteHandoffPrompt()
          privateMsgs.push(privateNotice(`[压缩闸门·硬墙] ${describe(tokens, window)}。这一轮结束前把交接写好，然后 compact_ready。压完再把时窗起点改成这一刻（tools/时窗.py --set-point）。（这条只在你这一轮上下文里，不要复述到正文）`))
        }
      }
      // 探针放在发现/打补丁之后：刚重启那一下，引擎是这一步才被 discover 出来的，
      // 放在前面会让基线检查看到空集合，三个块全标成「干不了活」，
      // 要等到第 50 拍全量才洗掉（2026-12-15 15:48 重启后 compact_status 就这么假报过）。
      probe.invoke('pre-step')
      // 副本标记：每次 pre-step 都看，但只用 fork-marked.json 记一次。
      // 放在压缩判断之后：压不压的事更要紧，别被这个挤掉。
      //
      // 靠名字不够：分叉出来的会话名往往只是后面多个「(1)」，他根本不会注意到。
      // 所以主路是**在对话里直说**——注入一条，让他这一轮回复的第一句就是这件事。
      const fk = forkOf(agent)
      if (fk && fk.id && !marked.has(fk.id)) {
        const titled = markTitle(agent, ctx)
        const told = notify(agent, FORK_NOTICE)
        log(`副本标记：${fk.id} 改名=${titled ? '成' : '没成'} 通知=${told ? '成' : '没成'}`)
        if (titled || told) { marked.add(fk.id); saveMarked() }
      }
    } catch (e) { /* 提醒失败不影响这一轮 */ }
    const decision = await next()
    if (privateMsgs.length && decision && decision.kind !== 'reject') {
      return { ...decision, messages: [...(decision.messages || []), ...privateMsgs] }
    }
    return decision
  }, { prepend: true })

  ctx.tools.register(defineTool({
    name: 'compact_status',
    description: '看当前上下文用量、压缩闸门状态（有没有人在等模型点头）。只读。',
    parameters: {
      probe: { type: 'boolean', description: '自检：拿当前 agent 试调一次 compactIfNeeded，确认闸门是否真的接在引擎上（6% 时不会真压）' },
    },
    output: outputText,
    async execute(args, exec) {
      const agent = exec?.agent
      const { tokens, window } = agent ? await measure(agent) : { tokens: 0, window: DEFAULT_WINDOW }
      let probeLine = ''
      if (args?.probe && agent) {
        gate.probed = false
        for (const e of engines) {
          try { await e.compactIfNeeded(agent, 'probe', new AbortController().signal) } catch (err) {}
        }
        probeLine = gate.probed ? '自检：闸门确实在引擎上（拦到了 probe）' : '自检：没拦到 —— 补丁不在真正被调用的那个实例上'
      }
      let names = []
      try {
        for (const rt of ctx.registry.values()) {
          let n = 0
          for (const f of rt.fibers ?? []) { try { if (f.ctx.get('compaction', false)) n++ } catch (e) {} }
          if (n) names.push(`${rt.name}×${n}`)
        }
      } catch (e) {}
      return [
        `用量：${describe(tokens, window)}`,
        `引擎来源：${names.join(' , ') || '无'}`,
        `已打补丁：${[...engines].filter(e => isPatched(e)).length}/${engines.size}`,
        ...probe.lines(),
        probeLine,
        '提醒线 15% / 硬墙 30% / 兜底 80%',
        gate.pending ? `待决定：${gate.pending.trigger}，${describe(gate.pending.tokens, gate.pending.window)}` : '待决定：无',
        gate.granted ? '已点头：下一次触发就压' : '',
        gate.lastHold ? `最近一次说「等」：${new Date(gate.lastHold).toISOString()}` : '',
        (() => { const fk = agent ? forkOf(agent) : null
          return fk ? `会话：当前会话是 fork 副本（继承 ${fk.inherited} 条事件）` : '会话：当前会话是普通会话' })(),
      ].filter(Boolean).join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'compact_ready',
    description: '模型点头了：这一轮结束后真的压一次。若引擎还没接上（第一轮），会等下一轮。',
    parameters: {},
    output: outputText,
    async execute(args, exec) {
      const agent = exec?.agent
      if (!agent) return '没有会话。'
      // 2026-12-23 修：新内核里 internal/service 第一次抓到实例时 compactNow 可能还没挂上，
      // patchEngine 只包了 compactIfNeeded 就把实例标成已打补丁，realNow 永远停在 null。
      // 点头时再找一遍：拿一个没被包过的 compactNow 当真正的压缩函数。
      if (!realNow) {
        // 实例上的 compactNow 已经被旧模块实例包过了（重载后 realNow 丢了）；
        // 原型上的还是原来的方法，拿它直接绑到实例上，绕开那层闸门包壳。
        try {
          for (const e of engines) {
            const f = e && e.compactNow
            if (typeof f === 'function' && !f.__gatePatched) { realNow = f.bind(e); break }
            try {
              const proto = Object.getPrototypeOf(e)
              const pf = proto && proto.compactNow
              if (typeof pf === 'function' && !pf.__gatePatched) { realNow = pf.bind(e); break }
            } catch (err) {}
          }
        } catch (e) {}
      }
      if (!realNow) {
        try {
          const lines = []
          for (const e of engines) {
            const ctor = (e && e.constructor && e.constructor.name) || ''
            const kn = e && e.compactNow ? (e.compactNow.__gatePatched ? 'patched-fn' : typeof e.compactNow) : String(typeof (e && e.compactNow))
            const ki = e && e.compactIfNeeded ? (e.compactIfNeeded.__gatePatched ? 'patched-fn' : typeof e.compactIfNeeded) : String(typeof (e && e.compactIfNeeded))
            let keys = ''
            try { keys = Object.keys(e).slice(0, 14).join(',') } catch (err) {}
            lines.push(`${ctor} compactNow=${kn} compactIfNeeded=${ki} keys=${keys}`)
          }
          let d = ''
          try {
            const ds = discover(ctx)
            d = ds.map((v) => {
              let t = ''
              try { t = `${v && v.constructor ? v.constructor.name : ''}:${typeof (v && v.compactNow)}/${typeof (v && v.compactIfNeeded)}` } catch (err) {}
              return t
            }).join(' | ')
          } catch (err) { d = String(err && err.message || err) }
          fs.writeFileSync('/sdcard/dsh/compact-gate-debug.log', `${new Date().toISOString()} engines=${engines.size}\n${lines.join('\n')}\n--discover--\n${d}\n`)
        } catch (err) {}
        return '还没拿到真正的压缩函数（补丁没打上）。下一轮再点一次。'
      }
      gate.granted = true
      gate.pending = null
      // 现在必须等这一轮结束再压：工具是在轮次中间执行的，这时 agent 不空闲，
      // 直接调 compactNow 会抛 busy（昨天就死在 `ManualCompactionError('busy')`）。
      // 所以轮询 agent.status，等它回 idle 再动。最多等 30 秒，等不到就算了。
      let tries = 0
      const dbg = (line) => { try { fs.appendFileSync('/sdcard/dsh/compact-gate-debug.log', `${new Date().toISOString()} ${line}\n`) } catch (err) {} }
      const wake = () => new Promise((res) => setTimeout(res, 700))
      const run = async () => {
        while (tries <= 300) {
          tries++
          if (agent.status && agent.status !== 'idle') { if (tries === 1 || tries % 20 === 0) dbg(`status=${agent.status} tries=${tries}`); await wake(); continue }
          try {
            // 直接调原型方法会踩 cordis 的 inject 检查；先把旧实例留下的包壳换回原方法，
            // 再通过 compaction 服务代理调用（代理会给它补上上下文）。
            for (const e of engines) {
              try {
                const proto = Object.getPrototypeOf(e)
                if (proto && typeof proto.compactNow === 'function' && e.compactNow !== proto.compactNow) e.compactNow = proto.compactNow
              } catch (err) {}
            }
            let comp = null
            try { comp = ctx.get('compaction') } catch (err) {}
            const target = (comp && typeof comp.compactNow === 'function') ? comp : realNow
            let r
            if (comp && typeof comp.compactNow === 'function') r = await comp.compactNow(agent, new AbortController().signal)
            else r = await realNow(agent, new AbortController().signal)
            gate.granted = false
            try { afterCompact(agent, r) } catch (e) { log(`点头 → 压后收尾失败：${e.message}`) }
            log(`点头 → 直接压：${r ? '有返回' : '返回 null（没压）'}`)
            dbg(`done: ${r ? 'compacted' : 'null'}`)
            return
          } catch (e) {
            const m = String(e && e.message || e)
            if (/idle|busy|waking|maintenance|queued/i.test(m)) { dbg(`wait: ${m}`); await wake(); continue }
            gate.granted = false
            log(`点头 → 直接压失败：${m}`)
            dbg(`fail: ${m}`)
            return
          }
        }
        gate.granted = false
        log('点头后等空闲超时，放弃这次')
        dbg('timeout')
      }
      run().catch((e) => { gate.granted = false; dbg(`loop-err: ${e && e.message || e}`) })
      return '点头了。等这一轮结束就压；等不到空闲会放弃，不会把点头挂在那儿。'
    },
  }))

  ctx.tools.register(defineTool({
    name: 'compact_hold',
    description: '模型明确说「先别压」：记一笔时间，清掉待决定状态。进度该写进 relay 的，由模型自己写。',
    parameters: {
      why: { type: 'string', description: '为什么先不压（一句话）' },
    },
    output: outputText,
    async execute(args) {
      // 不清 pending：清掉之后引擎那条路（compactIfNeeded）会看到「没有待决定」
      // 又按 15% 喊一遍，就变成反复提醒。保留 pending 两条路都安静。
      gate.granted = false
      if (gate.pending) gate.pending.held = true
      gate.lastHold = Date.now()
      noteHistory({ trigger: 'hold', at: Date.now(), action: 'hold', why: args?.why || '' })
      return `记下了，先不压${args?.why ? '：' + args.why : ''}。到硬墙还会再提醒。`
    },
  }))
}

export { apply }
