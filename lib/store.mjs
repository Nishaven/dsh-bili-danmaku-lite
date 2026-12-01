/**
 * lib/store.mjs —— 插件家目录的读写（config.json / live-allow.json / live-requests.jsonl /
 * logs/danmaku.jsonl / live-send-state.json / state/plugin-state.json / 凭证）
 * 文件布局与 dsh-bili-danmaku-lite 完全一致（$DSH_HOME/bili-live/，可用 DSH_BILI_LIVE_HOME 改），
 * 这样两个插件之间换着装不丢数据。
 */
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { formatAllowEntry, normalizeAllowlist } from './webhook.mjs'
import { loadCredential as loadSecrets, secretStatus } from './secrets.mjs'

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))

export const DEFAULTS = {
  pythonPath: '',
  botName: '大肥鱼',
  sendEnabled: false,
  webhookAllowlist: [],
  autoChat: {
    enabled: false,
    provider: '',
    model: '',
    persona: '你是直播间里的一个普通观众，说话短、口语、不客套。',
    tickSec: 5,
    windowSec: 150,
    minLines: 2,
    minGapSec: 240,
    perHour: 8,
    maxChars: 60,
  },
  audio: { model: 'small', device: 'auto', window: 15, overlap: 2, keep: 300, asrPython: '' },
  // 进场欢迎（默认关；开了也要 sendEnabled 才真发）
  // 模板占位符：{uid}=用户ID {name}=昵称；未识别的占位符会被丢掉不会外发。
  // 默认不限次数不限间隔（用户要求：来一个欢迎一个）—— 唯一的节流来自 B站
  // 平台硬限「每房间 60 秒 1 条」，队列按此速率发出，欢迎永不丢弃。
  // 同一人在 coolSec 内重复进场不重复欢迎（防一个观众反复进出刷屏）。
  welcome: {
    enabled: false,
    template: '欢迎{name}（ID:{uid}）进入直播间',
    veteranTemplate: '欢迎{name}（ID:{uid}）老战友进入直播间',
    perHour: 0,        // 0 = 不限
    minGapSec: 0,      // 0 = 不限
    coolSec: 600,      // 同一人再进场的去重窗口（秒）
    maxChars: 40,
  },
}

/** 本地时间 "YYYY-MM-DD HH:MM:SS"（参考插件的 worker 就是这个格式，保持一致） */
export function localTs(d = Date.now()) {
  const x = d instanceof Date ? d : new Date(typeof d === 'number' ? d : Date.parse(d))
  const p = (n) => String(n).padStart(2, '0')
  return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())} ${p(x.getHours())}:${p(x.getMinutes())}:${p(x.getSeconds())}`
}

export function isoTz(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0')
  const off = -d.getTimezoneOffset()
  const sign = off >= 0 ? '+' : '-'
  const abs = Math.abs(off)
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
    + sign + p(Math.floor(abs / 60)) + ':' + p(abs % 60)
}

/** 解析 "YYYY-MM-DD HH:MM:SS"（本地时区）→ ms；失败返回 NaN */
export function parseLocalTs(ts) {
  const s = String(ts || '')
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})/)
  if (!m) return NaN
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime()
}

export class Store {
  constructor({ home, log = () => {} }) {
    this.home = home
    this.log = log
    this.root = home
    this.dirs = {
      config: join(home, 'config.json'),
      allow: join(home, 'live-allow.json'),
      requests: join(home, 'live-requests.jsonl'),
      cred: join(home, 'bili_credential.json'),
      sendLog: join(home, 'logs', 'danmaku.jsonl'),
      pluginLog: join(home, 'logs', 'plugin.log'),
      sendState: join(home, 'live-send-state.json'),
      pluginState: join(home, 'state', 'plugin-state.json'),
      watchRoot: join(home, 'live-chat'),
      highlights: join(home, 'highlights'),
      logs: join(home, 'logs'),
      state: join(home, 'state'),
    }
    this.cfgCache = null
  }

  ensureDirs() {
    for (const d of [this.home, this.dirs.logs, this.dirs.state, this.dirs.watchRoot]) {
      try { mkdirSync(d, { recursive: true }) } catch (e) { this.log('建目录失败 ' + d + '：' + (e?.message ?? e)) }
    }
  }

  /* ── JSON / JSONL ── */
  readJson(path, fallback) {
    try { return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) } catch { return fallback }
  }

  writeJson(path, value) {
    try {
      mkdirSync(dirname(path), { recursive: true })
      const tmp = path + '.tmp'
      writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8')
      renameSync(tmp, path)
      return true
    } catch (e) { this.log('写 ' + path + ' 失败：' + (e?.message ?? e)); return false }
  }

  readJsonl(path, limit = 200) {
    try {
      const lines = readFileSync(path, 'utf8').split('\n').filter((x) => x.trim())
      return lines.slice(-limit).map((x) => { try { return JSON.parse(x) } catch { return null } }).filter(Boolean)
    } catch { return [] }
  }

  appendJsonl(path, obj) {
    try {
      mkdirSync(dirname(path), { recursive: true })
      appendFileSync(path, JSON.stringify(obj) + '\n', 'utf8')
      return true
    } catch (e) { this.log('写 ' + path + ' 失败：' + (e?.message ?? e)); return false }
  }

  tailFile(path, n = 30) {
    try {
      return readFileSync(path, 'utf8').split('\n').filter((x) => x.trim()).slice(-n)
    } catch { return [] }
  }

  fileLog(msg) {
    const line = '[' + new Date().toISOString() + '] ' + String(msg) + '\n'
    try {
      mkdirSync(this.dirs.logs, { recursive: true })
      appendFileSync(this.dirs.pluginLog, line, 'utf8')
    } catch { /* 日志写不进去不能影响功能 */ }
  }

  /* ── 配置 ── */

  normalizeCfg(raw) {
    const r = (raw && typeof raw === 'object') ? raw : {}
    const ac = (r.autoChat && typeof r.autoChat === 'object') ? r.autoChat : {}
    const d = DEFAULTS.autoChat
    const au = (r.audio && typeof r.audio === 'object') ? r.audio : {}
    const da = DEFAULTS.audio
    const w = (r.welcome && typeof r.welcome === 'object') ? r.welcome : {}
    const d2 = DEFAULTS.welcome
    return {
      pythonPath: String(r.pythonPath || '').trim(),
      botName: String(r.botName || DEFAULTS.botName).trim().slice(0, 20) || DEFAULTS.botName,
      sendEnabled: Boolean(r.sendEnabled),
      webhookAllowlist: normalizeAllowlist(Array.isArray(r.webhookAllowlist) ? r.webhookAllowlist : []).map(formatAllowEntry),
      autoChat: {
        enabled: Boolean(ac.enabled),
        provider: String(ac.provider || '').trim().slice(0, 60),
        model: String(ac.model || '').trim().slice(0, 80),
        persona: String(ac.persona || d.persona).trim().slice(0, 400) || d.persona,
        tickSec: clamp(Math.round(Number(ac.tickSec) || d.tickSec), 5, 600),
        windowSec: clamp(Math.round(Number(ac.windowSec) || d.windowSec), 30, 900),
        minLines: clamp(Math.round(Number(ac.minLines) || d.minLines), 1, 20),
        minGapSec: clamp(Math.round(Number(ac.minGapSec) || d.minGapSec), 60, 7200),
        perHour: clamp(Math.round(Number(ac.perHour) || d.perHour), 1, 60),
        maxChars: clamp(Math.round(Number(ac.maxChars) || d.maxChars), 10, 40),
      },
      audio: {
        model: String(au.model || da.model).trim().slice(0, 20) || da.model,
        device: ['auto', 'cpu', 'cuda'].includes(String(au.device)) ? String(au.device) : da.device,
        window: clamp(Math.round(Number(au.window) || da.window), 5, 60),
        overlap: clamp(Number(au.overlap) ?? da.overlap, 0, 10),
        keep: clamp(Math.round(Number(au.keep) || da.keep), 60, 1800),
        asrPython: String(au.asrPython || '').trim().slice(0, 300),
      },
      welcome: {
        enabled: Boolean(w.enabled),
        // 模板：{uid}=用户ID {name}=昵称；上限留足余量（发弹幕本身限 40 字，超了会被自己截断）
        template: String(w.template ?? d2.template).slice(0, 80),
        veteranTemplate: String(w.veteranTemplate ?? d2.veteranTemplate).slice(0, 80),
        // perHour / minGapSec=0 表示不限（用户要求：来一个欢迎一个；
        // 实际节流只剩 B站 平台 60s/条 + 队列逐条发出，欢迎永不丢弃）
        perHour: clamp(Math.round(Number(w.perHour ?? d2.perHour)), 0, 3600),
        minGapSec: clamp(Math.round(Number(w.minGapSec ?? d2.minGapSec)), 0, 3600),
        coolSec: clamp(Math.round(Number(w.coolSec ?? d2.coolSec)), 30, 86400),
        maxChars: clamp(Math.round(Number(w.maxChars) || d2.maxChars), 10, 40),
      },
    }
  }

  loadCfg() {
    this.cfgCache = this.normalizeCfg(this.readJson(this.dirs.config, {}))
    try { this.cfgMtime = statSync(this.dirs.config).mtimeMs } catch { this.cfgMtime = 0 }
    return this.cfgCache
  }

  get cfg() {
    // config.json 可能被人在设置页改过（甚至和 lite 版同用一个家目录）——
    // 按 mtime 失效缓存：总开关这类安全闸不用重启就生效。
    let m = 0
    try { m = statSync(this.dirs.config).mtimeMs } catch { /* 还没生成 */ }
    if (!this.cfgCache || m !== this.cfgMtime) return this.loadCfg()
    return this.cfgCache
  }

  persistCfg(patch) {
    const base = this.cfg
    const next = this.normalizeCfg({
      ...base,
      ...(patch || {}),
      autoChat: { ...base.autoChat, ...((patch && patch.autoChat) || {}) },
      audio: { ...base.audio, ...((patch && patch.audio) || {}) },
      welcome: { ...base.welcome, ...((patch && patch.welcome) || {}) },
    })
    this.cfgCache = next
    this.writeJson(this.dirs.config, next)
    return next
  }

  /* ── 进场记账：谁在这间房被见过 ──
   * B站 的进场事件里没有任何「新人」标识（实测字段 5 恒为 1，有牌/无牌样本结构一致），
   * 所以「新人」只能定义为：本机在这间房第一次见到的 uid。
   * 落盘 live-chat/<房间>/seen-users.json —— 按房间隔离（A 房见过的人到 B 房仍算新面孔）。
   * 内存改动标脏，由 flushSeen() 批量落盘，避免每条进场都写一次盘。
   */
  seenUsersPath(room) { return join(this.dirs.watchRoot, String(room), 'seen-users.json') }

  loadSeenUsers(room) {
    this._seen ||= new Map()
    const key = String(room)
    if (this._seen.has(key)) return this._seen.get(key).map
    let m = new Map()
    const raw = this.readJson(this.seenUsersPath(room), null)
    for (const [uid, at] of Object.entries((raw && raw.users) || {})) {
      const t = Number(at) || 0
      if (Date.now() - t < 120 * 24 * 3600_000) m.set(String(uid), t) // 120 天没来就当不认得了
    }
    this._seen.set(key, { map: m, dirty: false })
    return m
  }

  /** true = 新人（本机首次见到）；同时记账。uid 不合法时返回 false 且不记 */
  markUserSeen(room, uid) {
    const id = String(uid ?? '').trim()
    if (!/^\d{1,20}$/.test(id)) return false
    this.loadSeenUsers(room)
    const rec = this._seen.get(String(room))
    const now = Date.now()
    if (rec.map.has(id)) {
      // 只在时间戳陈旧时触碰 —— 天天来的人不该每次进场都标脏
      if (now - (rec.map.get(id) || 0) > 7 * 24 * 3600_000) { rec.map.set(id, now); rec.dirty = true }
      return false
    }
    rec.map.set(id, now)
    rec.dirty = true
    if (rec.map.size > 5000) { // 防膨胀：丢掉一半最久没出现的
      const cut = [...rec.map.entries()].sort((a, b) => a[1] - b[1]).slice(0, 2500)
      for (const [k] of cut) rec.map.delete(k)
    }
    return true
  }

  /** 把标脏的账本写盘（watcher 定期调 + 收工时调） */
  flushSeen() {
    if (!this._seen) return 0
    let n = 0
    for (const [room, rec] of this._seen) {
      if (!rec.dirty) continue
      const obj = {}
      for (const [k, v] of rec.map) obj[k] = v
      if (this.writeJson(this.seenUsersPath(room), { v: 1, saved_at: new Date().toISOString(), count: rec.map.size, users: obj })) {
        rec.dirty = false
        n++
      }
    }
    return n
  }

  seenStats(room) {
    const m = this.loadSeenUsers(room)
    return { known: m.size }
  }

  /* ── 凭证 ── */

  /**
   * 读凭证：优先解密 state/credential.enc.json（扫码登录写的），
   * 解不开或没有再回落明文 bili_credential.json（与 lite 版手填互通）。
   * 值都经 sanitize：非 ASCII / 占位符 / 长度不对一律丢，避免把中文塞进 Cookie 头炸请求。
   */
  loadCredential() {
    const r = loadSecrets(this.home, (m) => this.fileLog(m))
    this.credMeta = { mode: r.mode, wrap: r.wrap || null, error: r.error || null }
    return r.cred
  }

  hasCredential() {
    const c = this.loadCredential()
    return Boolean(c.sessdata && c.bili_jct)
  }

  /** 凭证存储状态（不含任何敏感值），给 doctor / 设置页看 */
  credentialStatus() {
    const s = secretStatus(this.home)
    return { ...s, mode: this.credMeta?.mode || s.mode, keyWrap: this.credMeta?.wrap || s.keyWrap, load_error: this.credMeta?.error || null }
  }

  /* ── 放行名单（只有人能改） ── */

  loadAllow() {
    const data = this.readJson(this.dirs.allow, null)
    if (data && typeof data === 'object') return { enforce: data.enforce !== false, rooms: data.rooms || {} }
    return { enforce: true, rooms: {} }
  }

  saveAllow(allow) {
    return this.writeJson(this.dirs.allow, { enforce: allow.enforce !== false, rooms: allow.rooms })
  }

  allowEntry(roomId) {
    const a = this.loadAllow()
    return a.rooms[String(roomId)] || a.rooms[Number(roomId)] || null
  }

  /** 放行检查（对齐参考插件：过期 / until_offline 下播回收都在这做，且会落盘） */
  async allowCheck(roomId, liveInfo) {
    const a = this.loadAllow()
    if (a.enforce === false) return { ok: true, allow: a }
    const key = String(roomId)
    const entry = a.rooms[key]
    if (!entry) {
      return { ok: false, status: 'not_allowed', room_id: Number(roomId), error: this.denialText(a, roomId) }
    }
    let changed = false
    if (entry.expires_at) {
      const t = parseLocalTs(entry.expires_at)
      const exp = Number.isNaN(t) ? Date.parse(entry.expires_at) : t
      if (!Number.isNaN(exp) && exp <= Date.now()) { delete a.rooms[key]; changed = true }
    }
    if (changed) { this.saveAllow(a); return { ok: false, status: 'not_allowed', room_id: Number(roomId), error: '房间 ' + key + ' 的放行已过期，收回了。要再看请重新在设置页放行。' } }
    if (entry.until_offline && liveInfo && liveInfo.live_status !== 1) {
      delete a.rooms[key]
      this.saveAllow(a)
      return { ok: false, status: 'not_allowed', room_id: Number(roomId), error: '房间 ' + key + ' 这一下播，放行就收回了（当时勾的是「只待这一场」）。' }
    }
    return { ok: true, allow: a, entry }
  }

  denialText(a, roomId) {
    const list = Object.entries(a.rooms || {}).map(([id, x]) => id + (x && x.anchor ? '（' + x.anchor + '）' : '')).join('、') || '（还没有）'
    return `房间 ${roomId} 不在放行名单里，我不进去。已放行：${list}。想去新的直播间，先问有权限的人：等他本人回一句带房间号或主播名的同意话（比如「放行 21452505」），再用 bili_live_request 提交申请；放行必须人在设置页里点。`
  }

  /* ── 待批申请 ── */

  addRequest(rec) {
    this.appendJsonl(this.dirs.requests, rec)
  }

  loadRequests(limit = 50) {
    return this.readJsonl(this.dirs.requests, 500).slice(-limit)
  }

  markRequestDone(roomId) {
    const items = this.readJsonl(this.dirs.requests, 500).map((r) => (
      String(r.room_id) === String(roomId) ? { ...r, status: 'done' } : r
    ))
    try {
      mkdirSync(dirname(this.dirs.requests), { recursive: true })
      writeFileSync(this.dirs.requests, items.map((r) => JSON.stringify(r)).join('\n') + (items.length ? '\n' : ''), 'utf8')
    } catch (e) { this.log('回写待批清单失败：' + (e?.message ?? e)) }
  }

  /* ── 发送节流（每房间 60s + 连续 3 次被拦停止重试） ── */

  loadSendState() { return this.readJson(this.dirs.sendState, { rooms: {} }) || { rooms: {} } }

  sendGuard(roomId, now = Date.now()) {
    const st = this.loadSendState()
    const e = (st.rooms || {})[String(roomId)] || {}
    const last = Date.parse(e.lastSentAt || '') || 0
    const remaining = Math.max(0, (60 * 1000 - (now - last)) / 1000)
    return { remaining, entry: e, count: Number(e.count) || 0 }
  }

  recordSent(roomId, text, idStr, now = Date.now()) {
    const st = this.loadSendState()
    st.rooms = st.rooms || {}
    const e = st.rooms[String(roomId)] || {}
    st.rooms[String(roomId)] = {
      ...e,
      count: (Number(e.count) || 0) + 1,
      lastSentAt: isoTz(new Date(now)),
      lastText: String(text || '').slice(0, 40),
      lastIdStr: String(idStr || ''),
    }
    this.writeJson(this.dirs.sendState, st)
    return st.rooms[String(roomId)]
  }

  totalSentToRoom(roomId) {
    const st = this.loadSendState()
    return Number((st.rooms || {})[String(roomId)]?.count) || 0
  }

  /* ── 发送日志（含草稿/被拦/失败，每次一条） ── */

  logSend(rec) { this.appendJsonl(this.dirs.sendLog, rec) }

  sendStats(today = localTs().slice(0, 10)) {
    const items = this.readJsonl(this.dirs.sendLog, 2000)
    const mine = items.filter((x) => String(x.ts || '').slice(0, 10) === today)
    const by = {}
    for (const x of mine) by[x.result || 'unknown'] = (by[x.result || 'unknown'] || 0) + 1
    return { today, total: mine.length, by_result: by, recent: items.slice(-8).reverse() }
  }

  /* ── 插件状态（自动陪聊游标等，重启不丢） ── */

  pluginState() { return this.readJson(this.dirs.pluginState, { auto: {}, cursor: {} }) }
  savePluginState(next) { this.writeJson(this.dirs.pluginState, next) }
}
