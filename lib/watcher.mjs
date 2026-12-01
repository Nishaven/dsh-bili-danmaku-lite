/**
 * lib/watcher.mjs —— 「挂着听」的房内管理器（纯 Node，进程内）
 * ============================================================================
 * 参考插件为每个房间 spawn 一个 Python worker 进程；这里改成宿主进程内的异步管理器：
 * 不再有孤儿进程、不再要求 Python —— 插件停它就停（这正是 lite 的承诺）。
 * 落盘文件布局与参考插件逐字一致（live-chat/<房间>/ 下）：
 *   danmaku.jsonl 弹幕流（src:"history"=回填）  hint.json   每次 judge 覆盖
 *   queue.jsonl   待发队列（head-first）         sent.jsonl  已发
 *   wake.jsonl    叫醒记录                       watch.json  运行元数据
 *   armed.json    放行凭据（缺它不开工）         stop.flag   收工请求
 *   closed.jsonl  停摆原因                       cursor.txt  judge 增量字节游标
 *   worker.log    日志（内存里也留最近 200 行）
 * ============================================================================
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { LiveFeed, parseDanmaku } from './feed.mjs'
import { localTs, parseLocalTs } from './store.mjs'
import { isAllowed } from './webhook.mjs'
import { parseEnter, renderWelcome } from './enter.mjs'

const JUNK = new Set(['6666', '666', '签到', '打卡', '抽奖', '点歌', '来了', '来了来了', '好耶'])
const substantive = (text) => {
  const t = String(text || '')
  if (t.length < 4) return false
  if (JUNK.has(t.trim())) return false
  if (/^[\d\W_]+$/.test(t)) return false
  return /[0-9A-Za-z\u4e00-\u9fff]/.test(t)
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

export class RoomWatcher {
  /**
   * @param {{bili:import('./bili.mjs').BiliLive, store:import('./store.mjs').Store,
   *          room:number, dir:string, opts:{webhook?:string, wakeCooldown?:number, judgeSec?:number, maxWakesPerHour?:number, anchor?:string, mid?:number},
   *          sendFn:(room:number, text:string)=>Promise<object>, log?:Function}} cfg
   */
  constructor({ bili, store, room, dir, opts = {}, sendFn, log }) {
    this.bili = bili
    this.store = store
    this.room = Number(room)
    this.dir = dir
    this.opts = {
      webhook: String(opts.webhook || ''),
      wakeCooldown: clamp(Number(opts.wakeCooldown) || 90, 10, 3600),
      judgeSec: clamp(Number(opts.judgeSec) || 60, 10, 600),
      maxWakesPerHour: clamp(Number(opts.maxWakesPerHour) || 30, 1, 1000),
      anchor: opts.anchor || '',
      mid: Number(opts.mid) || 0,
    }
    this.sendFn = sendFn
    this.log = (m) => {
      const line = '[' + localTs() + '] ' + String(m)
      this.tail.push(line)
      if (this.tail.length > 200) this.tail.splice(0, this.tail.length - 200)
      try { appendFileSyncSafe(join(this.dir, 'worker.log'), line + '\n') } catch { /* 日志不致命 */ }
      log && log('watch:' + this.room + ' ' + String(m))
    }
    this.tail = []
    this.stopping = false
    this.stopped = false
    this.feed = null
    this.timers = []
    this.cursor = 0
    this.seen = new Set() // (uname|text) 去重（环形上限）
    this.seenOrder = []
    this.wakeTimes = []
    this.lastWakeAt = 0
    this.welcomeDedupe = new Map()  // uid → 上次欢迎时刻（同窗口内不重复）
    this.startedAt = localTs()
    this.counts = { danmaku: 0, sent: 0, wake: 0, enter: 0, follow: 0, welcome: 0 }
    this.note = ''
  }

  get connected() { return this.feed && this.feed.connected }

  /** autoTick 判的是这个（不是 snapshot 里的字段）—— 没有它整个自动陪聊永远空转 */
  get alive() { return !this.stopped }

  file(name) { return join(this.dir, name) }

  async start() {
    try { mkdirSync(this.dir, { recursive: true }) } catch (e) { this.log('建房间目录失败：' + (e?.message ?? e)) }
    writeFileSync(this.file('armed.json'), JSON.stringify({
      allow: true, room: this.room, mid: this.opts.mid,
      granted_by: 'live-allow.json（已放行名单）', granted_at: localTs(), scope: this.opts.anchor || String(this.room),
    }, null, 2), 'utf8')
    writeFileSync(this.file('watch.json'), JSON.stringify({
      pid: process.pid, in_process: true, room: this.room, mid: this.opts.mid, anchor: this.opts.anchor,
      webhook: this.opts.webhook, judge_sec: this.opts.judgeSec, wake_cooldown: this.opts.wakeCooldown,
      max_wakes_per_hour: this.opts.maxWakesPerHour, started_at: this.startedAt, dir: this.dir,
    }, null, 2), 'utf8')
    this.log('worker 上线（进程内） room=' + this.room + (this.opts.webhook ? ' webhook=' + this.opts.webhook : ' 不叫醒任何人'))

    this.feed = new LiveFeed(this.bili, {
      roomId: this.room,
      selfName: this.store.cfg.botName,
      keepAlive: true,
      log: this.log,
      onEvent: (cmd, data) => this.onEvent(cmd, data),
      onClose: () => { /* feed 自己重连 */ },
    })
    this.feed.start().catch((e) => { this.note = '连不上：' + String(e?.message ?? e); this.log(this.note) })

    this.every(this.opts.judgeSec * 1000, () => this.judgeTick())
    this.every(45_000, () => this.liveTick())
    this.every(20_000, () => this.backfillTick())
    this.every(1_000, () => this.queueTick())
    this.every(5_000, () => { if (existsSync(this.file('stop.flag'))) this.stop('stop_flag') })
    this.every(30_000, () => { try { this.store.flushSeen() } catch { /* 落盘失败不影响监听 */ } })
    // 首轮回填 + 首次 judge
    setTimeout(() => { this.backfillTick().catch(() => {}) }, 1500)
  }

  every(ms, fn) {
    const t = setInterval(() => {
      if (this.stopping) return
      Promise.resolve(fn()).catch((e) => this.log('tick 出错：' + String(e?.message ?? e)))
    }, ms)
    if (typeof t.unref === 'function') t.unref()
    this.timers.push(t)
  }

  /* ── 弹幕入库 ── */

  remember(key) {
    if (this.seen.has(key)) return false
    this.seen.add(key)
    this.seenOrder.push(key)
    if (this.seenOrder.length > 3000) {
      const cut = this.seenOrder.splice(0, 1500)
      for (const k of cut) this.seen.delete(k)
    }
    return true
  }

  onEvent(cmd, data) {
    if (cmd === 'DANMU_MSG') {
      const d = parseDanmaku(data.info, this.store.cfg.botName)
      const own = this.bili.credential.dedeuserid && String(d.uid) === String(this.bili.credential.dedeuserid)
      if (own) return
      const key = d.uname + '|' + d.text
      if (!this.remember(key)) return
      const line = { ts: localTs(new Date((d.ts || Math.floor(Date.now() / 1000)) * 1000)), uid: String(d.uid || ''), uname: d.uname, text: d.text }
      if (d.atSelf) line.at_me = true
      appendFileSyncSafe(this.file('danmaku.jsonl'), JSON.stringify(line) + '\n')
      this.counts.danmaku++
      return
    }
    // 进场：B站 现在发 INTERACT_WORD_V2（protobuf 负载），旧的明文 JSON 已不再下发
    if (cmd === 'INTERACT_WORD' || cmd === 'INTERACT_WORD_V2') this.handleEnter(cmd, data)
  }

  /** 进场 → 记账；开着欢迎就排一条（新人用新模板，账本认得的用老战友模板）。
   *  按用户要求：不限次数、不限间隔 —— 来一个欢迎一个，队列逐条发
   * （B站 平台硬限每房间 60s/1 条是唯一节流，欢迎永不丢弃）。
   *  仅存的去重：同一人 coolSec 内反复进出只欢迎一次（防刷屏）。
   */
  handleEnter(cmd, data) {
    const e = parseEnter(cmd, data)
    if (!e || !e.uid) return
    // 主播自己进自己的间不算观众
    if (this.bili.credential.dedeuserid && String(e.uid) === String(this.bili.credential.dedeuserid)) return
    const isNew = this.store.markUserSeen(this.room, e.uid)  // 先记账才知道是不是老战友
    this.counts.enter++
    if (e.action === 'follow') this.counts.follow++
    appendFileSyncSafe(this.file('entry.jsonl'), JSON.stringify({
      ts: localTs(), uid: e.uid, uname: e.uname, action: e.action, newcomer: isNew,
      medal: e.hasMedal ? { name: e.medalName || null, level: e.medalLevel ?? null } : null,
    }) + '\n')
    const W = this.store.cfg.welcome
    if (!W.enabled) return
    // 总开关关着就别排队 —— 排了也发不出去，只是让队列和日志空转
    if (!this.store.cfg.sendEnabled) return
    const now = Date.now()
    // 同一人去重窗口（默认 10 分钟）：窗口内再进场不重复欢迎，窗口外来了照样欢迎
    this.welcomeDedupe = this.welcomeDedupe || new Map()
    const lastWelcomed = this.welcomeDedupe.get(e.uid) || 0
    if (W.coolSec && now - lastWelcomed < W.coolSec * 1000) return
    // 次数/间隔限制已按要求移除（perHour/minGapSec 归零 = 不限）；
    // 保留字段是为了万一你以后想收紧，配置还在、逻辑还通。
    const template = isNew ? (W.template || '欢迎{name}（ID:{uid}）进入直播间')
      : (W.veteranTemplate || '欢迎{name}（ID:{uid}）老战友进入直播间')
    const text = renderWelcome(template, e, W.maxChars)
    if (!text) return
    try {
      appendFileSyncSafe(this.file('queue.jsonl'), JSON.stringify({ id: randomUUID(), text, kind: 'welcome', newcomer: isNew, uid: e.uid }) + '\n')
      this.welcomeDedupe.set(e.uid, now)
      if (this.welcomeDedupe.size > 2000) { // 防膨胀
        const cut = [...this.welcomeDedupe.entries()].sort((a, b) => a[1] - b[1]).slice(0, 1000)
        for (const [k] of cut) this.welcomeDedupe.delete(k)
      }
      this.counts.welcome++
      this.log(`${isNew ? '新面孔' : '老战友'}进场 uid=${e.uid}「${e.uname}」→ 排队欢迎：${text}`)
    } catch { /* 写不进就跳过，不影响主流程 */ }
  }

  async backfillTick() {
    try {
      const rows = await this.bili.history(this.room, 10)
      for (const x of rows) {
        const key = x.uname + '|' + x.text
        if (!this.remember(key)) continue
        const t = parseLocalTs(x.timeline) || Date.now()
        if (Date.now() - t > 30 * 60 * 1000) continue // 太老的不要
        appendFileSyncSafe(this.file('danmaku.jsonl'), JSON.stringify({
          ts: localTs(new Date(t)), uid: String(x.uid || ''), uname: x.uname, text: x.text, src: 'history',
        }) + '\n')
      }
    } catch (e) { this.log('回填失败（不致命）：' + String(e?.message ?? e)) }
  }

  /* ── 发送队列（head-first，对齐参考 worker 的 queue 消费） ── */

  _queueBusy = false
  async queueTick() {
    if (this._queueBusy) return
    this._queueBusy = true
    try {
      let lines = []
      try { lines = readFileSync(this.file('queue.jsonl'), 'utf8').split('\n').filter((x) => x.trim()) } catch { return }
      if (!lines.length) return
      let head = null
      try { head = JSON.parse(lines[0]) } catch { lines.shift() }
      if (!head || !String(head.text || '').trim()) { this.rewriteQueue(lines.slice(1)); return }
      const r = await this.sendFn(this.room, String(head.text))
      const wasWelcome = head.kind === 'welcome'
      if (r && r.status === 'sent') {
        appendFileSyncSafe(this.file('sent.jsonl'), JSON.stringify({ ts: localTs(), text: head.text, id_str: r.id_str || '', kind: head.kind || 'autochat' }) + '\n')
        this.counts.sent++
        this.rewriteQueue(lines.slice(1))
        this.log('queue 发出：' + String(head.text).slice(0, 30))
      } else if (r && (r.status === 'throttled' || r.status === 'stop_retrying')) {
        const wait = Math.min(60, Number(r.cooldown_remaining) || 15)
        // 不 pop：等冷却；靠 stopping 退出
        await new Promise((res) => setTimeout(res, wait * 1000))
      } else {
        this.rewriteQueue(lines.slice(1))
        this.log('queue 丢弃（' + (r?.status || r?.error || 'failed') + '）：' + String(head.text).slice(0, 30))
      }
      void wasWelcome
    } finally {
      this._queueBusy = false
    }
  }

  rewriteQueue(rest) {
    try {
      const clean = rest.filter((x) => String(x).trim()).map((x) => String(x).trim())
      writeFileSyncSafe(this.file('queue.jsonl'), clean.join('\n') + (clean.length ? '\n' : ''))
    } catch (e) { this.log('queue 回写失败：' + String(e?.message ?? e)) }
  }

  /* ── 开播状态 ── */

  async liveTick() {
    try {
      const rp = await this.bili.api('https://api.live.bilibili.com/xlive/web-room/v1/index/getRoomPlayInfo?room_id=' + this.room)
      if (rp?.code === 0 && rp?.data?.live_status !== 1) {
        appendFileSyncSafe(this.file('closed.jsonl'), JSON.stringify({ ts: localTs(), reason: 'stream_ended' }) + '\n')
        this.log('下播了，收工')
        this.stop('stream_ended')
      }
    } catch { /* 网络抖动，下一轮再看 */ }
  }

  /* ── judge：增量读弹幕 → hint → webhook 叫醒 ── */

  async judgeTick() {
    let size = 0
    try { size = statSyncSafe(this.file('danmaku.jsonl')) } catch { return }
    if (size < this.cursor) this.cursor = 0 // 文件被截断
    if (size === this.cursor) { return }
    let fresh = []
    try {
      const bytes = readFileSync(this.file('danmaku.jsonl'))
      for (const line of bytes.subarray(this.cursor).toString('utf8').split('\n')) {
        if (!line.trim()) continue
        try { fresh.push(JSON.parse(line)) } catch { /* 半行下一轮再读 */ }
      }
    } catch { return }
    this.cursor = size
    writeFileSyncSafe(this.file('cursor.txt'), String(size))

    const now = Date.now()
    const inWindow = fresh.filter((r) => { const t = parseLocalTs(r.ts); return (Number.isNaN(t) ? now : t) >= now - 3.5 * 60 * 1000 })
    const atMe = inWindow.filter((r) => r.at_me || String(r.text || '').includes(this.store.cfg.botName))
    const solid = inWindow.filter((r) => substantive(r.text))
    const hint = {
      ts: localTs(), room: this.room, new: fresh.length, fresh: inWindow.length,
      substantive: solid.length, at_me: atMe.length,
      lines: inWindow.slice(-8).map((r) => ({ uname: r.uname, text: String(r.text || '').slice(0, 120), at_me: Boolean(r.at_me) })),
    }
    writeFileSyncSafe(this.file('hint.json'), JSON.stringify(hint, null, 2))

    const need = atMe.length > 0 || solid.length >= 2
    if (!need) return
    const cooled = atMe.length > 0 || (now - this.lastWakeAt >= this.opts.wakeCooldown * 1000)
    this.wakeTimes = this.wakeTimes.filter((t) => now - t < 3600 * 1000)
    const underCap = this.wakeTimes.length < this.opts.maxWakesPerHour
    if (!cooled || !underCap) {
      appendFileSyncSafe(this.file('wake.jsonl'), JSON.stringify({ ts: localTs(), reason: 'live:' + this.room, result: { ok: true, skipped: !cooled ? 'cooldown' : 'per_hour_cap' }, lines: inWindow.length }) + '\n')
      return
    }
    this.lastWakeAt = now
    this.wakeTimes.push(now)
    this.counts.wake++
    if (!this.opts.webhook) {
      appendFileSyncSafe(this.file('wake.jsonl'), JSON.stringify({ ts: localTs(), reason: 'live:' + this.room, result: { ok: true, skipped: '没有配 webhook，只写 hint' }, lines: inWindow.length }) + '\n')
      return
    }
    const gate = isAllowed(this.opts.webhook, this.store.cfg.webhookAllowlist)
    if (!gate.ok) {
      appendFileSyncSafe(this.file('wake.jsonl'), JSON.stringify({ ts: localTs(), reason: 'live:' + this.room, result: { ok: false, skipped: 'webhook 不在白名单' }, lines: inWindow.length }) + '\n')
      this.log('叫醒被拦：' + gate.error)
      return
    }
    try {
      const body = JSON.stringify({
        source: 'dsh-bili-live', room: this.room, reason: 'live:' + this.room,
        count: inWindow.length,
        sample: inWindow.slice(-5).map((r) => ({ uname: r.uname, text: String(r.text || '').slice(0, 120) })),
      })
      const res = await fetch(this.opts.webhook, {
        method: 'POST',
        headers: { 'content-type': 'application/json; charset=utf-8' },
        body,
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      let result
      if (res.status >= 300 && res.status < 400) {
        result = { ok: false, error: 'webhook 不允许跳转（HTTP ' + res.status + '）' }
      } else {
        const text = (await res.text().catch(() => '')).slice(0, 4096)
        const truncated = text.length >= 4096
        let parsed = null
        try { parsed = JSON.parse(text) } catch { /* not json */ }
        result = { ok: res.status < 400, http_status: res.status, ...(truncated ? { truncated: true } : {}) , body: parsed ?? String(text).slice(0, 500) }
      }
      appendFileSyncSafe(this.file('wake.jsonl'), JSON.stringify({ ts: localTs(), reason: 'live:' + this.room, result, lines: inWindow.length }) + '\n')
      this.log('叫醒 POST → ' + (result.http_status ?? result.error ?? '?'))
    } catch (e) {
      appendFileSyncSafe(this.file('wake.jsonl'), JSON.stringify({ ts: localTs(), reason: 'live:' + this.room, result: { ok: false, error: String(e?.message ?? e).slice(0, 200) }, lines: inWindow.length }) + '\n')
      this.log('叫醒 POST 失败：' + String(e?.message ?? e))
    }
  }

  async stop(reason = 'stop_flag') {
    if (this.stopping) return
    this.stopping = true
    if (reason !== 'stream_ended' && reason !== 'stop_flag') {
      appendFileSyncSafe(this.file('closed.jsonl'), JSON.stringify({ ts: localTs(), reason }) + '\n')
    }
    for (const t of this.timers) clearInterval(t)
    this.timers = []
    this.feed?.stop()
    this.stopped = true
    try { unlinkSync(this.file('stop.flag')) } catch { /* 没有 */ }
    this.log('收工（' + reason + '）')
  }

  snapshot() {
    const count = (f) => { try { return readFileSync(this.file(f), 'utf8').split('\n').filter((x) => x.trim()).length } catch { return 0 } }
    let lastHint = null
    try { lastHint = JSON.parse(readFileSync(this.file('hint.json'), 'utf8')) } catch { /* 还没有 */ }
    return {
      room_id: this.room, anchor: this.opts.anchor || null, pid: process.pid, in_process: true,
      alive: !this.stopped, started_at: this.startedAt, webhook: this.opts.webhook || null,
      danmaku_count: count('danmaku.jsonl'), sent_count: count('sent.jsonl'), wake_count: count('wake.jsonl'),
      // 进场：entry_count = 记到的进场事件数；welcomed 本进程发出过的欢迎数；known_users 账本里认得的 uid 数
      entry_count: count('entry.jsonl'), welcomed_count: this.counts.welcome,
      known_users: (() => { try { return this.store.seenStats(this.room).known } catch { return null } })(),
      last_hint: lastHint, last_log: this.tail.slice(-3), note: this.note || undefined,
    }
  }
}

/* 小文件工具（写失败不炸：日志/数据丢了不该带崩管理器） */
function appendFileSyncSafe(p, s) { try { appendFileSync(p, s, 'utf8') } catch { /* 不致命 */ } }
function writeFileSyncSafe(p, s) { try { writeFileSync(p, s, 'utf8') } catch { /* 不致命 */ } }
function statSyncSafe(p) { return statSync(p).size }
