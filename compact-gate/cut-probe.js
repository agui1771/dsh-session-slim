// cut-probe.js —— 「切割判据」的探针（散件，整份拷进插件目录就能用）
//
// 判据（WhaleLife，插件跑子进程那篇）：
//   发现错误但无法停止其影响，不算完成；
//   不能用单纯发出取消信号代替切割成功的验证。
//
// 翻成插件里的话：`catch` 只证明「这次异常没把插件带走」，
// 不证明「被兜住的那块还能干活」。插件可以活着、心跳在跳，
// 而它真正该做的事已经悄悄不做了 —— 这种死法没有异常，只有安静。
//
// 三条规矩（判据错比代码错更贵）：
//   1. cut() 绝不当场宣布「已恢复」—— 等下一次**真调用**再验；
//   2. check 必须做那件真事（扫一次 / 叫一次 / 写读一次），
//      不能只看「没抛错」；
//   3. 没有时钟。探针挂在真调用上（invoke），每 N 次调用顺带全量验一次，
//      抓「没抛错但已经废了」。再叠一个 setInterval 去自检，
//      就是拿定时器冒充验证 —— 而且多一个会停的东西。
//
// 用法：
//   const probe = createCutProbe({ log, fullEvery: 100 })
//   probe.watch('扫描收件箱', () => `收到 ${scan().length} 条`)   // 这块怎么算还能干
//   try { ... } catch (e) { probe.cut('扫描收件箱', e) }          // 兜住：只登记，不判生死
//   probe.invoke('tick')                                          // 每次真调用头部
//   probe.lines()                                                 // 给状态面板用

export function createCutProbe({ log = () => {}, fullEvery = 100 } = {}) {
  const parts = new Map()   // name -> { check, dirty, lastOk, checked }
  let calls = 0

  const watch = (name, check) => {
    parts.set(name, { check, dirty: false, lastOk: null, checked: 0 })
  }

  /** 兜住了一个错误：只登记这块「等下次调用再验」。 */
  const cut = (name, err) => {
    const why = (err && err.message) || String(err || '')
    const p = parts.get(name)
    if (!p) {
      log(`切割探针·兜住 ${name}：${why}（这块没登记过，下一拍补不上）`)
      return
    }
    // 同一块连着兜同一个错：只报第一次。否则 3 秒一拍的插件一小时能刷 1200 行，
    // 真正该看的「已经废了」会被自己刷掉。
    const repeat = p.dirty && p.lastWhy === why
    p.dirty = true
    p.lastWhy = why
    if (!repeat) log(`切割探针·兜住 ${name}：${why}（不当场判生死，下一次真调用再验）`)
  }

  /** 真跑一次检查。返回 { ok, detail }。 */
  const run = (name) => {
    const p = parts.get(name)
    if (!p) return null
    p.checked++
    let ok = false
    let detail = ''
    try {
      const r = p.check()
      if (r === false) detail = '检查返回 false'
      else { ok = true; detail = typeof r === 'string' ? r : '' }
    } catch (e) {
      detail = (e && e.message) || String(e)
    }
    p.lastOk = ok
    return { ok, detail }
  }

  /** 验一块并只在这块「兜过」的时候说话：过=切干净，不过=兜住了但活没干成。 */
  const verify = (name, why) => {
    const p = parts.get(name)
    if (!p) return null
    const r = run(name)
    if (!p.dirty) return r
    if (r.ok) {
      p.dirty = false
      log(`切割探针·${name} 兜住后仍能干活 ✓${r.detail ? '（' + r.detail + '）' : ''}［${why}］`)
    } else {
      p.deadSaid = (p.deadSaid || 0) + 1
      // 一直废就一直验，但日志每 10 次留一条，不让坏消息把日志刷满。
      if (p.deadSaid === 1 || p.deadSaid % 10 === 0) {
        log(`切割探针·${name} 已经废了 ✗ —— ${r.detail}（兜住了，活没干成，这块要人看）［${why}］${p.deadSaid > 1 ? `第 ${p.deadSaid} 次确认` : ''}`)
      }
    }
    return r
  }

  /** 每次真调用头部调一下：先验上一拍兜住的；再按**调用次数**轮一遍全量。 */
  const invoke = (why = '') => {
    calls++
    const tag = why || `第 ${calls} 次调用`
    // 第一次调用先悄悄测一遍当基线。不测基线，第一次全量就会把「已经死了」
    // 当成「一直都这样」，最该报的那次反而沉默。
    if (calls === 1) { for (const name of parts.keys()) run(name); return null }
    for (const [name, p] of parts) if (p.dirty) verify(name, tag)
    if (calls % fullEvery !== 0) return null
    // 全量：只报「上次好好的，这次不行了」——抓的是没抛错的静默死亡。
    const broke = []
    for (const [name, p] of parts) {
      const before = p.lastOk
      const r = run(name)
      if (before === true && r && r.ok === false) broke.push(`${name}（${r.detail}）`)
    }
    if (broke.length) log(`切割探针·全量发现没抛错但干不了活的：${broke.join('、')}［${tag}］`)
    return broke
  }

  /** 一行摘要，给 compact_status 这类面板用。 */
  const lines = () => {
    if (!parts.size) return []
    const bad = []
    const pending = []
    for (const [name, p] of parts) {
      if (p.lastOk === false) bad.push(name)
      else if (p.dirty) pending.push(name)
    }
    let s = `切割探针：${parts.size} 块`
    s += bad.length ? `；干不了活：${bad.join('、')}` : '；都没问题'
    if (pending.length) s += `；等下次调用验：${pending.join('、')}`
    return [s]
  }

  /** 快照（写 health.json / 排障用）。 */
  const state = () => {
    const o = {}
    for (const [name, p] of parts) o[name] = { ok: p.lastOk, dirty: p.dirty, checked: p.checked }
    return o
  }

  return { watch, cut, invoke, lines, state, get calls() { return calls } }
}

// ── 自测 ────────────────────────────────────────────────────────
// node cut-probe.js --selftest
if (process.argv[1] && /cut-probe\.js$/.test(process.argv[1]) && process.argv.includes('--selftest')) {
  const out = []
  const log = (s) => out.push(s)
  const ok = (name, cond, extra = '') => {
    console.log(`${cond ? '过' : '不过'}  ${name}${extra ? '  ' + extra : ''}`)
    if (!cond) process.exitCode = 1
  }
  const has = (sub) => out.some((l) => l.includes(sub))

  // 1. 没出过错：invoke 多少次都不说话
  out.length = 0
  let p = createCutProbe({ log, fullEvery: 3 })
  p.watch('a', () => true)
  for (let i = 0; i < 5; i++) p.invoke('t1')
  ok('没事时不说话', out.length === 0, `日志 ${out.length} 行`)

  // 2. 兜住：只登记，绝不当场说恢复
  out.length = 0
  p.cut('a', new Error('注入'))
  ok('兜住当场不判生死', has('兜住 a') && !has('仍能干活'), out.join(' | '))

  // 3. 下一次调用通过：说「仍能干活」，且只报一次
  out.length = 0
  let good = true
  p.watch('a', () => (good ? '好' : false))   // 重新登记（同一块覆盖）
  p.cut('a', new Error('注入'))
  out.length = 0
  p.invoke('t3')
  const said = out.filter((l) => l.includes('仍能干活')).length
  p.invoke('t3b')
  ok('下一次调用能干活 → 报恢复', said === 1 && has('仍能干活 ✓'), out.join(' | '))
  ok('恢复只报一次', out.filter((l) => l.includes('仍能干活')).length === 1)

  // 4. 下一次调用还是不行：说「已经废了」
  out.length = 0
  const p4 = createCutProbe({ log, fullEvery: 100 })
  p4.watch('b', () => { throw new Error('还是炸') })
  p4.invoke('预热')          // 真调用先发生一次（裁切总是发生在调用里面）
  p4.cut('b', new Error('注入'))
  out.length = 0
  p4.invoke('t4')
  ok('兜住且仍炸 → 报已废', has('已经废了 ✗') && has('还是炸'), out.join(' | '))

  // 5. 静默死亡：没出过错，检查变 false，全量要报
  out.length = 0
  let alive = true
  const p5 = createCutProbe({ log, fullEvery: 2 })
  p5.watch('c', () => alive)
  p5.invoke('t5a')          // 第 1 次：lastOk=true，不报
  alive = false
  p5.invoke('t5b')          // 第 2 次：全量，true→false，报
  ok('静默死亡要报出来', has('全量发现') && has('c'), out.join(' | '))

  // 6. 没登记就兜住：也要留痕（不能说「我没登记所以不知道」）
  out.length = 0
  const p6 = createCutProbe({ log })
  p6.cut('没这块', new Error('x'))
  ok('没登记也留痕', has('没登记过'), out.join(' | '))
}
