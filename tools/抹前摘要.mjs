// 抹前摘要.mjs —— 读一个 session.v4.jsonl.zstd，吐出两样东西：
//   1) --json   ：这到底是哪个会话（id / 标题 / 事件数 / 表面几条 / 第一句谁说的）
//   2) 默认     ：一段可以直接当"交接书"的中文文本，给抹.sh 塞进 surfaceOp.replace
//
// 口径和 抹上下文.cjs 保持一致：表面 = 按 surfaceOp.replace 折叠之后剩下的那些节点，
// node 0 是系统提示（不摘），只看后面。
//
// 用法:
//   node 抹前摘要.mjs <会话文件> --json
//   node 抹前摘要.mjs <会话文件> [--lines 6]
import fs from 'node:fs'
import z from 'node:zlib'

const WS = process.env.WS || '/sdcard/dsh'

const [, , file, a2, a3] = process.argv
if (!file) {
  console.error('用法: node 抹前摘要.mjs <session.v4.jsonl.zstd> [--json | --lines N]')
  process.exit(2)
}

const SURFACE = new Set([
  'system/message', 'developer/message', 'user/message', 'assistant/message', 'tool/result',
])

const raw = fs.readFileSync(file)
const plain = z.zstdDecompressSync(raw).toString('utf8')
const lines = plain.split('\n').filter(Boolean)

let header = null
let title = null
let lastSeq = -1
let turns = 0
let ctxTokens = 0 // 最后一次请求吃进去多少 token ≈ 现在上下文多大
const surface = [] // {seq, type, time, text, turn}

for (let i = 0; i < lines.length; i++) {
  let e
  try { e = JSON.parse(lines[i]) } catch { continue }
  if (i === 0 && e && e.type === 'session') { header = e; continue }
  if (typeof e.seq === 'number' && e.seq > lastSeq) lastSeq = e.seq
  if (e.type === 'assistant/message' && e.data && e.data.usage) {
    const t = Number(e.data.usage.totalTokens)
    if (Number.isFinite(t)) ctxTokens = t
  }
  if (e.type === 'session/title') {
    const t = e.data && (e.data.title ?? e.data.val ?? e.data.text)
    if (typeof t === 'string' && t.trim()) title = t.trim()
    continue
  }
  if (e.type === 'turn/start') turns += 1
  if (!SURFACE.has(e.type)) continue

  const op = e.surfaceOp
  if (op && op.op === 'replace' && typeof op.startSeq === 'number' && typeof op.endSeq === 'number') {
    const lo = Math.min(op.startSeq, op.endSeq)
    const hi = Math.max(op.startSeq, op.endSeq)
    for (let k = surface.length - 1; k >= 0; k--) {
      const s = surface[k].seq
      if (s >= lo && s <= hi) surface.splice(k, 1)
    }
  }
  surface.push({
    seq: e.seq, type: e.type, time: e.time, turn: turns, text: textOf(e),
  })
}

function textOf(e) {
  // user/message 在 data.content；assistant/message 在 data.message.content（外面还套一层 message）
  const d = e.data || {}
  const c = e.type === 'assistant/message' ? (d.message && d.message.content) : d.content
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  // 只要 text 段：reasoning 是思考链、tool-call 是工具参数，摘进交接书里全是噪音
  return c.filter((p) => p && p.type === 'text' && typeof p.text === 'string')
    .map((p) => p.text).join('')
}

// 记忆召回 / 念头 / 联想 / 压缩闸门 / 系统提醒 / 时间戳 这些是引擎塞进来的旁白，不是他说话
const NOISE = [
  '【长期记忆', '【我想过的', '【联想', '【压缩闸门', '【上下文已清空',
  '<system-reminder', 'Time sampled while preparing',
]
const isNoise = (t) => NOISE.some((p) => String(t).trimStart().startsWith(p))

/** 掐到 n 个字符，尽量在标点处断。 */
function clip(s, n, cutMark = '…') {
  const t = String(s).replace(/\s+/g, ' ').trim()
  if (t.length <= n) return t
  const head = t.slice(0, n)
  const m = head.match(/[。！？；，、,.!?;：:\s][^。！？；，、,.!?;：:\s]*$/)
  const keep = m ? head.slice(0, m.index + 1) : head
  return keep.trim() + cutMark
}

function who(e) {
  if (e.type === 'user/message') return '他'
  if (e.type === 'assistant/message') return '我'
  return null
}

const sid = (header && header.id) || '（读不到 id）'
const firstUser = (surface.find((s) => s.type === 'user/message') || {}).text || ''

if (a2 === '--json') {
  console.log(JSON.stringify({
    sessionId: sid, title, events: lines.length - 1, lastSeq,
    surfaceNodes: surface.length, ctxTokens,
    firstUser: clip(firstUser, 30), file,
  }, null, 1))
  process.exit(0)
}

const wantLines = (() => {
  const i = [a2, a3].indexOf('--lines')
  if (i < 0) return 6
  const v = Number([a2, a3][i + 1])
  return Number.isFinite(v) && v > 0 ? v : 6
})()

// 只要"人说的话"，工具输出/空轮/旁白不要（那玩意一坨，摘了也没用）
const talk = surface.slice(1).filter((s) =>
  who(s) && s.text.trim() && !(s.type === 'user/message' && isNoise(s.text)))
const tail = talk.slice(-wantLines)

// 容器里是 UTC，交接书一律写北京时间（UTC+8）
const BJ = 8 * 3600 * 1000
const pad = (n) => String(n).padStart(2, '0')
const hhmm = (ms) => {
  if (!ms) return '??:??'
  const d = new Date(ms + BJ) // 用 getUTC* 读，才不会被容器时区带偏
  return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes())
}

const now = new Date(Date.now() + BJ)
const stamp = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())} ${pad(now.getUTCHours())}:${pad(now.getUTCMinutes())}`
const head = '【上下文已清空 · ' + stamp + ' 北京时间】'

const rows = tail.map((s) => `· ${who(s)} ${hhmm(s.time)}「${clip(s.text, 40)}」· 第${s.turn}轮`)
if (tail.length === 0) rows.push('· （表面本来就干净，没有可摘的几轮）')

console.log([
  head,
  '',
  '不是删日志。日志一条没少，只是"模型看得见的那串"被换成了这一条；',
  '旧内容全在文件里，也全在 ' + WS + '/history/ 里。',
  '',
  '这次是在终端手动执行的抹除（不是引擎压缩，也不是模型自己触发的）。',
  '会话 ' + sid + (title ? '（' + title + '）' : '') + '。',
  '抹之前表面 ' + surface.length + ' 个节点，摘了下面这几轮：',
  '',
  rows.join('\n'),
  '',
  '要查更早的，别猜，去这两处：',
  '· 块索引：' + WS + '/history/blocks/NNNN.jsonl（NNNN = 轮号 // 100）；',
  '  python3 ' + WS + '/history/tools/取块.py <轮号>  或  取块.py 找 "关键词"',
  '· 全量对话：' + WS + '/history/ 里导出的原话（如 会话-最瘦-全量.jsonl）',
  '· 操作手册：docs/操作手册-安装与抹除.md',
  '',
  '现在时间就是 ' + stamp + '（北京时间，UTC+8）。按这个走，不用再去读日志确认时间。',
].join('\n'))
