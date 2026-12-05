/**
 * dsh-bili-danmaku-node —— host 半端（B站直播间：看弹幕 / 发弹幕 / 挂着听 / 自动陪聊）
 * ============================================================================
 * 这是 dsh-bili-danmaku-lite 的**纯 Node 等价实现**：同样的能力、同样的文件布局、同样的闸，
 * 但不再需要 Python —— 弹幕流（WebSocket + WBI 签名 + brotli 拆包）、发送（/msg/send）、
 * 节流、放行名单、挂机、自动陪聊全部跑在宿主进程里。装完即用，闲时几乎不占 CPU。
 *
 *   1. 用 lib/bili.mjs 直接打 B站 API（WBI 绕开 -352 风控，本机实测通过）。
 *   2. 用 lib/feed.mjs 起 WebSocket 弹幕流（op7 认证 key 字段、30s 心跳、FrameReader 防丢包）。
 *   3. 放行名单是人的闸：模型只能 bili_live_request 申请，放行只在设置页里点。
 *   4. 「挂着听」= lib/watcher.mjs 进程内管理器收弹幕、写 hint、按白名单 POST webhook。
 *   5. 自动陪聊（可选）：读增量弹幕 → 调一次宿主模型判断要不要接话 → 写进 queue 由 watcher 发。
 *
 * 家里的东西（$DSH_HOME/bili-live/，可用 DSH_BILI_LIVE_HOME 改）与 lite 版逐字一致。
 * ============================================================================
 */
import { loadHostDeps } from './lib/hostdeps.mjs'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { BiliLive, parseDanmaku } from './lib/bili.mjs'
import { parseEnter, renderWelcome } from './lib/enter.mjs'
import { LiveFeed } from './lib/feed.mjs'
import { Store, localTs, parseLocalTs, DEFAULTS } from './lib/store.mjs'
import { RoomWatcher } from './lib/watcher.mjs'
import { asrProbe, audioSnapshot, audioStart, audioStop, stopAllAudio } from './lib/asr.mjs'
import { buildIndex, queryIndex } from './lib/highlights.mjs'
import { isAllowed as webhookAllowed } from './lib/webhook.mjs'
import { QrLogin } from './lib/login.mjs'
import { saveCredential, deleteCredential, secretStatus } from './lib/secrets.mjs'

// defineTool 从宿主树取（拿不到用本地等价实现）—— 裸 import 会让整条插件不激活
const hostDeps = await loadHostDeps()
const defineTool = hostDeps.defineTool

const HERE = dirname(fileURLToPath(import.meta.url))
const DSH_HOME = process.env.DSH_HOME || join(homedir(), '.dsh')
const HOME = process.env.DSH_BILI_LIVE_HOME || join(DSH_HOME, 'bili-live')
const WATCH_ROOT = join(HOME, 'live-chat')

// 运行时 id 与 lite 版区分开（bili-live-node），这样万一同装不会撞注册表；
// 但数据家目录仍是 $DSH_HOME/bili-live —— 凭证、放行名单、日志可以直接沿用。
export const name = 'bili-live-node'
export const inject = ['webServer', 'tools']

const store = new Store({ home: HOME, log: (m) => log(m) })
function log(msg) { store.fileLog(msg) }

let bili = new BiliLive({ credential: store.loadCredential(), log })
let bootstrapped = false
async function ensureBili() {
  // 凭证文件可能被外部改过：每 60s 重载一次
  if (!bootstrapped) { await bili.bootstrap(); bootstrapped = true }
  const changed = JSON.stringify(bili.credential) !== JSON.stringify(store.loadCredential())
  if (changed) { bili.credential = store.loadCredential(); bili.credentialExpired = false; bili._loginCheckedAt = 0 }
  if (!bili.jar.buvid3 && bili.credential.buvid3) bili.jar.buvid3 = bili.credential.buvid3
  // 登录态巡检（10 分钟缓存）：过期 → feed 降级匿名，并写进 hint 供设置页可见
  if (bili.credential.sessdata) {
    try {
      const ok = await bili.isLogin()
      if (ok !== ensureBili._lastLogin) {
        ensureBili._lastLogin = ok
        log(ok ? '登录态正常' : '登录态失效：凭证已过期 —— 弹幕改匿名只读，发言/欢迎会失败，请重新扫码登录')
      }
    } catch { /* nav 暂时打不通不影响连接 */ }
  }
  return bili
}

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v))
const DEFAULT_ROOM = Number(process.env.DSH_BILI_LIVE_DEFAULT_ROOM || 0) || 0

/* ────────────────────────── 扫码登录（只给设置页，见 /login 注释） ────────────────────────── */

let qrLogin = null
let loginBusy = false

function qrSession() {
  if (!qrLogin) qrLogin = new QrLogin({ bili, log })
  else qrLogin.bili = bili
  return qrLogin
}

/** 扫码成功后落盘（加密），并让运行中的凭证立刻换新 */
function adoptCredential(cred, profile) {
  const r = saveCredential(HOME, cred, (m) => log(m))
  if (!r.ok) return r
  bili.credential = { ...bili.credential, ...cred }
  if (cred.buvid3) bili.jar.buvid3 = cred.buvid3
  if (cred.buvid4) bili.jar.buvid4 = cred.buvid4
  log('凭证已加密保存：wrap=' + r.wrap + ' mac=' + r.mac + ' uid=' + (profile?.mid || cred.dedeuserid || '?'))
  return { ...r, uid: profile?.mid || Number(cred.dedeuserid) || 0, uname: profile?.uname || '' }
}

/* 当前挂着的房间（进程内） */
const watchers = new Map()
/** 每房间连续被节流计数（300s 窗口内 3 次停重试） */
const throttleHit = new Map()

/* ────────────────────────── 发送（唯一出口，含全部闸） ────────────────────────── */

async function doSend({ roomRaw, text, confirm }) {
  const t = String(text ?? '').trim()
  const rid0 = String(roomRaw ?? '')
  const anchor = {}
  // 1) 空 / 超长
  if (!t) { store.logSend({ ts: localTs(), result: 'rejected_empty', room_id: rid0, text: '' }); return { ok: false, status: 'rejected_empty', error: '弹幕是空的' } }
  if (t.length > 40) { store.logSend({ ts: localTs(), result: 'rejected_too_long', room_id: rid0, text: t.slice(0, 40) }); return { ok: false, status: 'rejected_too_long', error: `弹幕太长（${t.length} 字），上限 40` } }
  // 2) 解析房间
  let room
  try { room = await (await ensureBili()).resolveRoom(rid0, DEFAULT_ROOM) } catch (e) {
    store.logSend({ ts: localTs(), result: 'rejected_room', room_id: rid0, text: t, error: String(e?.message ?? e) })
    return { ok: false, status: 'rejected_room', error: String(e?.message ?? e) }
  }
  // 3) 放行闸（人给的名单；含过期/下播回收）
  const infoBefore = await bili.roomInfo(room).catch(() => null)
  const gate = await store.allowCheck(room, infoBefore)
  if (!gate.ok) { store.logSend({ ts: localTs(), result: 'rejected_not_allowed', room_id: room, text: t, error: gate.error }); return { ...gate } }
  // 4) 是否在播
  if (infoBefore && infoBefore.live_status === 0) {
    store.logSend({ ts: localTs(), result: 'offline', room_id: room, text: t })
    return { ok: false, status: 'offline', room_id: room, error: '这间现在没在播，不发了' }
  }
  // 5) 节流（每房间 60s）
  const guard = store.sendGuard(room)
  if (guard.remaining > 0) {
    const key = String(room)
    const hit = throttleHit.get(key) || { n: 0, at: 0 }
    hit.n = (Date.now() - hit.at < 300_000 ? hit.n : 0) + 1
    hit.at = Date.now()
    throttleHit.set(key, hit)
    const result = hit.n >= 3 ? 'stop_retrying' : 'throttled'
    store.logSend({ ts: localTs(), result, room_id: room, text: t, cooldown_remaining: Number(guard.remaining.toFixed(1)) })
    const base = { ok: false, status: result, room_id: room, cooldown_remaining: Number(guard.remaining.toFixed(1)) }
    return result === 'stop_retrying'
      ? { ...base, error: `同一房间 60 秒只能发 1 条，还差 ${base.cooldown_remaining} 秒；连着被拦 ${hit.n} 次了 —— 别再试，等冷却过了或换思路。` }
      : { ...base, error: `同房间 60 秒冷却，还差 ${base.cooldown_remaining} 秒` }
  }
  // 6) 总开关：真发之前必须过。放在这里而不是只放在工具/路由里 ——
  //    挂机队列（自动陪聊、进场欢迎）直接调 doSend，绕得开上层检查。
  if (confirm && !store.cfg.sendEnabled) {
    store.logSend({ ts: localTs(), result: 'rejected_switch_off', room_id: room, text: t })
    return { ok: false, status: 'rejected_switch_off', error: '发弹幕的总开关是关的（先看后发）。要发去设置页打开「允许发弹幕」。' }
  }
  // 7) 草稿（confirm=false 不真发，但写日志）
  if (!confirm) {
    store.logSend({ ts: localTs(), result: 'draft', room_id: room, anchor, text: t, total_sent_to_room: store.totalSentToRoom(room) })
    return { ok: true, status: 'draft', room_id: room, text: t, hint: '这是草稿。真要发就再调一次带 confirm=true（且总开关「允许发弹幕」开着）。' }
  }
  // 7) 真发
  const real = await bili.realRoomId(room).catch(() => room)
  let data
  try { data = await bili.sendDanmaku({ realRoomId: real, text: t }) } catch (e) {
    const code = e.code === 'no_credential' ? 'no_credential' : e.code
    store.logSend({ ts: localTs(), result: 'failed', room_id: room, text: t, error: String(e?.message ?? e) })
    return { ok: false, status: 'failed', room_id: room, error: String(e?.message ?? e), code }
  }
  const now = Date.now()
  const rec = store.recordSent(room, t, data?.mode_info?.id_str || data?.id_str || '', now)
  throttleHit.delete(String(room))
  let extra = {}
  try { extra = JSON.parse(data?.mode_info?.extra || '{}') } catch { /* 没 extra */ }
  const user = data?.mode_info?.user || {}
  store.logSend({ ts: localTs(), result: 'sent', room_id: room, anchor, text: t, id_str: extra.id_str || '', total_sent_to_room: rec.count })
  return {
    ok: true, status: 'sent', room_id: room, text: t,
    id_str: extra.id_str || '', sent_from_me: extra.send_from_me ?? true,
    uid: user.uid || Number(bili.credential.dedeuserid) || 0, uname: user.uname || user.base?.name || bili.credential.uname || '',
    sent_at: localTs(), next_allowed_in_seconds: 60, total_sent_to_room: rec.count,
  }
}

/* ────────────────────────── 工具输出包装 ────────────────────────── */

const textOutput = { schema: { type: 'object', properties: {}, additionalProperties: true }, render: (_a, v) => [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] }
const safe = (v) => { if (v === null || typeof v !== 'object') return v; try { return JSON.parse(JSON.stringify(v)) } catch { return String(v) } }

/* ────────────────────────── 弹幕流（feed / watch 共用） ────────────────────────── */

async function snapshotFeed(room, seconds, maxItems = 40) {
  const b = await ensureBili()
  const real = await b.resolveRoom(String(room), DEFAULT_ROOM)
  const gate = await store.allowCheck(real, await b.roomInfo(real).catch(() => null))
  if (!gate.ok) return { ...gate }
  const start = Date.now()
  const danmaku = [], gifts = [], superchats = [], entries = []
  const counts = { danmaku: 0, gift: 0, superchat: 0, enter: 0, follow: 0 }
  const eventsSeen = {}
  const online = []
  const feed = new LiveFeed(b, {
    roomId: real, selfName: store.cfg.botName, keepAlive: false, log,
    onEvent: (cmd, data) => {
      eventsSeen[cmd] = (eventsSeen[cmd] || 0) + 1
      if (cmd === 'DANMU_MSG') {
        counts.danmaku++
        const d = parseDanmaku(data.info, store.cfg.botName)
        if (danmaku.length < 200) danmaku.push({ t: Math.round((d.ts * 1000 - start) / 1000), uid: d.uid, uname: d.uname, text: d.text, medal: d.medal })
      } else if (cmd === 'SEND_GIFT') { counts.gift++; if (gifts.length < 20) gifts.push({ uname: data?.data?.uname, gift: data?.data?.giftName, num: data?.data?.num }) }
      else if (cmd === 'SUPER_CHAT_MESSAGE') { counts.superchat++; if (superchats.length < 10) superchats.push({ uname: data?.data?.user_info?.uname, text: data?.data?.message, price: data?.data?.price }) }
      else if (cmd === 'INTERACT_WORD' || cmd === 'INTERACT_WORD_V2') {
        // 旧代码读 data.data.msg_type —— B站 改成 protobuf 后那字段已不存在，
        // 导致 follow 永远是 0、进场名单全空。现在走 enter.mjs 解码。
        const e = parseEnter(cmd, data)
        if (e) {
          if (e.action === 'follow') counts.follow++
          else counts.enter++
          if (entries.length < 30) entries.push({ t: Math.round((Number(e.ts) * 1000 - start) / 1000), uid: e.uid, uname: e.uname, action: e.action, medal: e.hasMedal ? (e.medalName || e.medalLevel || true) : null })
        }
      }
      else if (cmd === 'ONLINE_RANK_COUNT') { online.push(data?.data?.count) }
    },
  })
  try { await feed.start() } catch (e) { feed.stop(); return { ok: false, error: '弹幕流连不上：' + String(e?.message ?? e), room_id: real } }
  await new Promise((r) => setTimeout(r, clamp(seconds, 5, 120) * 1000))
  feed.stop()
  return {
    ok: true, room_id: real, listened_seconds: clamp(seconds, 5, 120), elapsed: Math.round((Date.now() - start) / 1000),
    error: null, counts, events_seen: eventsSeen, online: online.slice(-5),
    danmaku: danmaku.slice(-maxItems),
    gifts, superchats,
    entries,   // 这段时间谁进来了（新人判定看挂机账本，这里只报事实）
  }
}

/* ────────────────────────── 工具注册 ────────────────────────── */

let ctx = null

function registerTools() {
  const tool = (spec) => ctx.tools.register(defineTool({
    ...spec,
    output: spec.output || textOutput,
    async execute(args, exec) { return safe(await spec.execute(args || {}, exec)) },
  }))

  tool({
    name: 'bili_live_info',
    description: '查直播间信息（是否在播、标题、分区、在线人数）和最近弹幕历史。只读，不会发送任何内容。房间必须在放行名单里。',
    parameters: {
      room_id: { type: 'string', description: '直播间号 / UP主昵称 / UID（或 uid:123）；留空用默认房间' },
      history_size: { type: 'number', description: '返回最近几条弹幕（1-20），默认 10' },
    },
    async execute(args) {
      const b = await ensureBili()
      let room
      try { room = await b.resolveRoom(String(args.room_id ?? ''), DEFAULT_ROOM) } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
      let info
      try { info = await b.roomInfo(room) } catch (e) { return { ok: false, error: String(e?.message ?? e), room_id: room } }
      const gate = await store.allowCheck(room, info)
      if (!gate.ok) return gate
      let recent = []
      try { recent = await b.history(room, Number(args.history_size) || 10) } catch (e) { info.history_error = String(e?.message ?? e) }
      return { ok: true, info: { ...info, live: info.live_status === 1 }, recent_danmaku: recent }
    },
  })

  tool({
    name: 'bili_live_feed',
    description: '监听直播间实时消息若干秒（弹幕/礼物/SC/进场），只读。房间必须在放行名单里。',
    parameters: {
      room_id: { type: 'string', description: '直播间号 / UP主昵称 / UID' },
      seconds: { type: 'number', description: '监听秒数，5-120，默认 20' },
      max_items: { type: 'number', description: '最多返回多少条弹幕，默认 40' },
    },
    async execute(args) {
      const cap = clamp(Number(args.max_items) || 40, 1, 200)
      const r = await snapshotFeed(args.room_id, Number(args.seconds) || 20, cap)
      if (r && r.danmaku) r.danmaku = r.danmaku.slice(-cap)
      return r
    },
  })

  tool({
    name: 'bili_live_send',
    description: '往放行过的直播间发一条弹幕。默认只出草稿；必须 confirm=true 才真发。同一房间 60 秒内只能发 1 条，发出去删不掉。需要总开关「允许发弹幕」开着。',
    parameters: {
      room_id: { type: 'string', description: '直播间号 / UP主昵称 / UID' },
      text: { type: 'string', description: '弹幕内容，1-40 字' },
      confirm: { type: 'boolean', description: '真要发就传 true；不传=只生成草稿' },
    },
    async execute(args) {
      if (!store.cfg.sendEnabled) return { ok: false, error: '发弹幕的总开关是关的。要发先去 DSH 设置页 →「B站直播」→ 打开「允许发弹幕」。' }
      // confirm 兼容宿主把布尔序列化成 "true"/1 的情况（意图明确即可；真发仍有总开关+放行+冷却三道闸）
      const confirm = args.confirm === true || args.confirm === 'true' || args.confirm === 1 || args.confirm === '1'
      return doSend({ roomRaw: args.room_id, text: args.text, confirm })
    },
  })

  tool({
    name: 'bili_live_request',
    description: '向人申请进入一个还没放行的直播间（放行由人在设置页里点，模型自己开不了门）。先问人一句，得到同意再调这个；它只写一条待批申请。',
    parameters: {
      room_id: { type: 'string', description: '直播间号 / UP主昵称 / UID' },
      reason: { type: 'string', description: '为什么想进（只记日志，≤200 字）' },
      until_offline: { type: 'boolean', description: 'true=只待这一场（默认，下播自动收回）' },
    },
    async execute(args) {
      const b = await ensureBili()
      let room, anchor = ''
      try {
        room = await b.resolveRoom(String(args.room_id ?? ''), DEFAULT_ROOM)
        anchor = (await b.roomInfo(room).catch(() => null))?.anchor?.uname || ''
      } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
      const rec = { ts: localTs(), room_id: room, anchor, reason: String(args.reason ?? '').slice(0, 200), until_offline: args.until_offline !== false, status: 'pending' }
      store.addRequest(rec)
      return { ok: true, status: 'pending_human_approval', room_id: room, anchor, request: rec, message: '申请已记下，等人放行（设置页 → B站直播 → 待批申请）。放行由人点，我开不了门。' }
    },
  })

  tool({
    name: 'bili_live_watch_start',
    description: '开启自动挂机（「挂着听」）：在放行过的直播间起一个进程内管理器收弹幕、写 hint，够得着时 POST 到你的 webhook。'
      + '**room_id 留空 = 自动挂上放行名单里在播的房间**（多间全挂；这也是「自动挂机」的默认语义）。'
      + '房间没开播会被拦下。webhook 只能是用户预先放行在 webhookAllowlist 里的地址；留空=只写 hint。',
    parameters: {
      room_id: { type: 'string', description: '直播间号 / UP主昵称 / UID；**留空=自动挂放行名单里所有在播房间**' },
      webhook: { type: 'string', description: '够得着时 POST 到这里；必须在 webhookAllowlist 里；留空=只写 hint' },
      wake_cooldown: { type: 'number', description: '两次叫醒最少间隔秒（默认 90；被 @ 时跳过冷却）' },
      judge_sec: { type: 'number', description: '多久看一次增量（默认 60）' },
      max_wakes_per_hour: { type: 'number', description: '每小时最多叫醒几次（默认 30）' },
    },
    async execute(args) {
      const webhook = String(args.webhook ?? '').trim()
      if (webhook) {
        const g = webhookAllowed(webhook, store.cfg.webhookAllowlist)
        if (!g.ok) return { ok: false, status: 'webhook_not_allowed', error: g.error, webhookAllowlist: store.cfg.webhookAllowlist }
      }
      const b = await ensureBili()
      const startOne = async (room, info) => {
        if (info && info.live_status !== 1) return { ok: false, status: 'offline', room_id: room, error: '这间没开播，挂着也没用' }
        return startWatcher({ room, info, webhook, wakeCooldown: args.wake_cooldown, judgeSec: args.judge_sec, maxWakesPerHour: args.max_wakes_per_hour, mid: info?.uid })
      }

      // 自动模式：room_id 留空 → 放行名单里在播的房间全部挂上（「自动挂机」）
      if (!String(args.room_id ?? '').trim()) {
        const allow = store.loadAllow()
        const ids = Object.keys(allow.rooms || {})
        if (!ids.length) return { ok: false, error: '自动挂机：放行名单是空的。先在设置页放行房间，或给 room_id。' }
        const results = []
        for (const id of ids) {
          try {
            const room = await b.resolveRoom(id, DEFAULT_ROOM)
            const info = await b.roomInfo(room).catch(() => null)
            const gate = await store.allowCheck(room, info)
            if (!gate.ok) { results.push({ room_id: room, ok: false, ...gate }); continue }
            results.push(await startOne(room, info))
          } catch (e) { results.push({ room_id: id, ok: false, error: String(e?.message ?? e) }) }
        }
        const started = results.filter((r) => r.ok && r.status === 'started').length
        const running = results.filter((r) => r.ok && r.status === 'already_running').length
        const offline = results.filter((r) => r.status === 'offline').length
        return {
          ok: started + running > 0,
          status: started ? 'started' : (running ? 'already_running' : (offline ? 'offline' : 'failed')),
          mode: 'auto（放行名单全量）',
          summary: `放行 ${ids.length} 间：新挂 ${started}，已在挂 ${running}，未开播 ${offline}`,
          results,
          watching: watchingList(),
        }
      }

      const b2 = b
      let room, info
      try { room = await b2.resolveRoom(String(args.room_id), DEFAULT_ROOM); info = await b2.roomInfo(room) } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
      const gate = await store.allowCheck(room, info)
      if (!gate.ok) return gate
      return startOne(room, info)
    },
  })

  tool({
    name: 'bili_live_watch_status',
    description: '看挂机状态：哪个房间挂着、还在跑吗、收了多少条、发了几条、叫醒过几次、最近 hint。只读。',
    parameters: { room_id: { type: 'string', description: '留空=看全部' } },
    async execute(args) {
      const rid = String(args.room_id ?? '').trim()
      const list = watchingList()
      const one = rid ? list.filter((w) => String(w.room_id) === rid) : list
      const live = one.filter((w) => w.alive).length
      return { ok: true, summary: `挂着 ${one.length} 个房间（在跑 ${live} 个）`, watching: one }
    },
  })

  tool({
    name: 'bili_live_watch_stop',
    description: '让挂机管理器收工（停流、清定时器、落 closed.jsonl）。',
    parameters: { room_id: { type: 'string', description: '留空=停全部' } },
    async execute(args) {
      const rid = String(args.room_id ?? '').trim()
      const targets = rid ? [Number(rid)] : [...watchers.keys()]
      const stopped = []
      for (const r of targets) {
        const w = watchers.get(r)
        if (!w) { stopped.push({ room_id: r, changed: false, message: '本来就没在跑' }); continue }
        await w.stop('stop_flag')
        watchers.delete(r)
        stopped.push({ room_id: r, changed: true, message: '已收工' })
      }
      dropWatchingIntent(targets) // 手动停 = 撤掉意图，重启后不该自己活过来
      return { ok: true, stopped }
    },
  })

  tool({
    name: 'bili_live_log',
    description: '读最近的弹幕发送日志（含草稿/被拦/失败），只读。',
    parameters: {
      num: { type: 'number', description: '最近几条，默认 20（1-100）' },
      room_id: { type: 'string', description: '只看某个房间；留空=全部' },
    },
    async execute(args) {
      const n = clamp(Number(args.num) || 20, 1, 100)
      const rid = String(args.room_id ?? '').trim()
      let items = store.readJsonl(store.dirs.sendLog, 2000)
      if (rid) items = items.filter((x) => String(x.room_id) === rid)
      return { ok: true, path: store.dirs.sendLog, count: items.length, items: items.slice(-n) }
    },
  })

  tool({
    name: 'bili_live_watching',
    description: '我此刻在看的直播间有哪些（放行名单 + 每间现在开没开播 + 最近说过什么）。被问「你在看什么直播」时先调这个。',
    parameters: {},
    async execute() {
      const b = await ensureBili()
      const allow = store.loadAllow()
      const items = []
      for (const [rid, meta] of Object.entries(allow.rooms || {})) {
        let info = null
        try { info = await b.roomInfo(Number(rid)) } catch { /* 查不到当离线 */ }
        const dir = join(WATCH_ROOT, String(rid))
        let last = null, lastAt = null, total = 0
        try {
          const rows = store.readJsonl(join(dir, 'sent.jsonl'), 50)
          const mine = rows[rows.length - 1]
          if (mine) { last = mine.text; lastAt = mine.ts }
          total = rows.length
        } catch { /* 没发过 */ }
        items.push({
          room_id: Number(rid), anchor: meta.anchor || info?.anchor?.uname || '',
          until_offline: Boolean(meta.until_offline), live: info?.live_status === 1, title: info?.title || '',
          online: info?.online ?? null, my_last_message: last, my_last_sent_at: lastAt, my_message_count: total,
        })
      }
      items.sort((a, x) => (x.live ? 1 : 0) - (a.live ? 1 : 0))
      const liveNow = items.filter((i) => i.live).map((i) => i.anchor || String(i.room_id))
      const summary = items.length ? `放行 ${items.length} 间，其中 ${liveNow.length} 间在播：${liveNow.join('、') || '（没人在播）'}` : '放行名单是空的，现在哪间都没在看'
      return { ok: true, summary, live_now: liveNow, watching: items }
    },
  })

  /* ── 听声音（可选，纯 Node 驱动 whisper.cpp） ── */

  tool({
    name: 'bili_live_audio_start',
    description: '给放行过的直播间装上「耳朵」：用 ffmpeg+whisper.cpp 把直播声音转成带时间戳的文字（只转写，不发弹幕）。需要本机装 ffmpeg 与 whisper-cli；没装会返回可读提示，不影响弹幕功能。',
    parameters: {
      room_id: { type: 'string', description: '直播间号 / UP主昵称 / UID' },
      model: { type: 'string', description: '识别模型 tiny/base/small/medium，默认取配置' },
      device: { type: 'string', description: 'auto（默认）/ cpu / cuda（本插件用 whisper.cpp，cuda 会退回 CPU）' },
      window: { type: 'number', description: '每段音频秒数，默认 15' },
      overlap: { type: 'number', description: '相邻段重叠秒数，默认 2' },
      keep: { type: 'number', description: '转录文本保留秒数，默认 300' },
    },
    async execute(args) {
      const b = await ensureBili()
      let room, info
      try { room = await b.resolveRoom(String(args.room_id ?? ''), DEFAULT_ROOM); info = await b.roomInfo(room) } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
      const gate = await store.allowCheck(room, info)
      if (!gate.ok) return gate
      const a = store.cfg.audio
      store.persistCfg({ audio: {
        ...(args.model ? { model: args.model } : {}),
        ...(args.device ? { device: args.device } : {}),
      } })
      const dir = join(WATCH_ROOT, String(room))
      store.ensureDirs()
      return audioStart({ bili: b, home: HOME, dir, room, cfg: { audio: {
        model: String(args.model ?? a.model), device: String(args.device ?? a.device),
        window: clamp(Number(args.window) || a.window, 5, 60), overlap: clamp(Number(args.overlap) ?? a.overlap, 0, 10),
        keep: clamp(Number(args.keep) || a.keep, 60, 1800), asrPython: a.asrPython,
      } }, log, ensureDirs: () => store.ensureDirs() })
    },
  })

  tool({
    name: 'bili_live_audio_stop',
    description: '关掉语音转写（留空=全部房间）。只停耳朵，不影响弹幕监听。',
    parameters: { room_id: { type: 'string', description: '留空=全部' } },
    async execute(args) {
      const rid = String(args.room_id ?? '').trim()
      if (rid) return { ok: true, stopped: [audioStop({ dir: join(WATCH_ROOT, rid), room: rid, home: HOME })] }
      return { ok: true, stopped: stopAllAudio(WATCH_ROOT, HOME) }
    },
  })

  tool({
    name: 'bili_live_audio_status',
    description: '看语音转写状态：谁在听、引擎/设备、有没有报错、最近听到什么。只读。',
    parameters: { room_id: { type: 'string', description: '留空=看全部' } },
    async execute(args) {
      const rid = String(args.room_id ?? '').trim()
      if (!rid) return { ok: true, items: audioList() }
      const hit = audioList().find((x) => x.room_id === rid)
      return hit ? { ok: true, audio: hit } : { ok: false, error: '这个房间没在听：' + rid }
    },
  })

  tool({
    name: 'bili_live_transcript',
    description: '读直播间最近的语音转写（带时间戳，只保留最近几分钟）。只读。',
    parameters: {
      room_id: { type: 'string', description: '直播间号 / UP主昵称 / UID' },
      last: { type: 'number', description: '最近几条，默认 20，最多 200' },
    },
    async execute(args) {
      const b = await ensureBili()
      let room
      try { room = await b.resolveRoom(String(args.room_id ?? ''), DEFAULT_ROOM) } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
      const file = join(WATCH_ROOT, String(room), 'audio.jsonl')
      const lines = store.readJsonl(file, clamp(Number(args.last) || 20, 1, 200))
      return { ok: true, room_id: room, count: lines.length, lines }
    },
  })

  tool({
    name: 'bili_live_asr_probe',
    description: '体检这台机器能不能转写：ffmpeg / whisper-cli / ggml 模型在不在。只读。',
    parameters: {},
    async execute() { return asrProbe({ home: HOME, cfg: store.cfg }) },
  })

  tool({
    name: 'bili_highlights',
    description: '查已经离线算好的直播高光时间点：哪天几点弹幕突然变密、为什么算高光、现场说了什么。只读。要先在设置页点「算一遍高光」（或挂过机有日志）。',
    parameters: {
      room_id: { type: 'string', description: '直播间号 / UP主昵称 / UID；留空用默认房间' },
      date: { type: 'string', description: '某一天：2026-10-30 / 10-30 / 10月30日；留空=所有日期' },
      candidate_id: { type: 'string', description: '直接点某一段，如 H012（也可写 12）' },
      keyword: { type: 'string', description: '在理由和现场弹幕里找词' },
      limit: { type: 'number', description: '最多列几段，默认 5，最多 10' },
    },
    async execute(args) {
      const b = await ensureBili()
      let room
      try { room = await b.resolveRoom(String(args.room_id ?? ''), DEFAULT_ROOM) } catch (e) { return { ok: false, error: String(e?.message ?? e) } }
      return queryIndex({ home: HOME, room, date: args.date, candidateId: args.candidate_id, keyword: args.keyword, limit: args.limit, selfName: store.cfg.botName })
    },
  })

  tool({
    name: 'bili_live_allow',
    description: '查/改放行名单。**模型只能读（action=list）；add/remove 一律被拒** —— 放行是人的闸，去设置页点。',
    parameters: {
      room_id: { type: 'string', description: '房间号；action=list 可留空' },
      action: { type: 'string', description: 'list（默认）/ add / remove' },
    },
    async execute(args) {
      const action = String(args.action || 'list')
      const allow = store.loadAllow()
      if (action === 'list') return { ok: true, enforce: allow.enforce, path: store.dirs.allow, count: Object.keys(allow.rooms || {}).length, rooms: allow.rooms }
      // 模型没有浏览器登录态，到不了设置页那层鉴权 —— 这里直接拒绝写
      return { ok: false, error: '模型不能改放行名单。请用户在 DSH 设置页 →「B站直播」→ 放行名单里点放行/收回。' }
    },
  })

  tool({
    name: 'bili_live_doctor',
    description: '环境自检：能不能连 B站、登录态、凭证/放行名单在哪、听声音的外部工具齐不齐。只读，不改任何东西。',
    parameters: {},
    async execute() {
      const b = await ensureBili()
      let apiOk = false, apiErr = ''
      try { const room = DEFAULT_ROOM || 5370564; await b.resolveRoom(String(room), DEFAULT_ROOM); apiOk = true } catch (e) { apiErr = String(e?.message ?? e) }
      let login = false
      try { login = await b.isLogin() } catch { /* 当未登录 */ }
      const probe = asrProbe({ home: HOME, cfg: store.cfg })
      const degraded = b.credentialExpired
      return {
        ok: apiOk, home: HOME, api_ok: apiOk, api_error: apiErr || undefined,
        has_credential: store.hasCredential(), logged_in: login,
        credential_degraded: degraded,
        credential: store.credentialStatus(),
        allow_file: store.dirs.allow, allow_count: Object.keys(store.loadAllow().rooms || {}).length,
        send_enabled: store.cfg.sendEnabled, bot_name: store.cfg.botName,
        watchers: [...watchers.keys()],
        audio: { ffmpeg: probe.ffmpeg, whisper_cpp: probe.whisper_cpp, model: probe.model, ready: probe.ok },
        hint: apiOk
          ? (login ? '环境就绪（已登录，能发弹幕）'
            : (degraded
              ? '⚠ 凭证已过期：弹幕流已降级为匿名只读（能看，不能发言/欢迎）。去设置页 →「B站直播（Node）」→ 重新扫码登录即可恢复。'
              : '只读功能就绪。发弹幕要凭证：设置页 →「B站直播（Node）」→ 点「扫码登录」用手机 B站 App 扫一下（凭证会 AES-256-GCM 加密存本机），或手填 bili_credential.json。'))
          : ('连不上 B站：' + apiErr),
      }
    },
  })
}

/* ────────────────────────── 房间快照 / 听觉列表（给路由和陪聊用） ────────────────────────── */

function watchingList() {
  const list = []
  const seen = new Set()
  for (const w of watchers.values()) { list.push(w.snapshot()); seen.add(String(w.room)) }
  try {
    for (const e of readdirSync(WATCH_ROOT, { withFileTypes: true })) {
      if (!e.isDirectory() || seen.has(e.name)) continue
      const dir = join(WATCH_ROOT, e.name)
      if (!existsSync(join(dir, 'watch.json'))) continue
      let meta = {}
      try { meta = JSON.parse(readFileSync(join(dir, 'watch.json'), 'utf8')) } catch { continue }
      list.push({
        room_id: Number(meta.room) || Number(e.name), anchor: meta.anchor || null, pid: meta.pid || 0,
        alive: false, started_at: meta.started_at || null, webhook: meta.webhook || null,
        danmaku_count: countLines(join(dir, 'danmaku.jsonl')), sent_count: countLines(join(dir, 'sent.jsonl')),
        wake_count: countLines(join(dir, 'wake.jsonl')), last_hint: readJsonSafe(join(dir, 'hint.json')),
        last_log: [], note: '这是上一次会话留下的记录（进程内的管理器已不在）',
      })
    }
  } catch { /* 目录还没建 */ }
  return list
}

function countLines(p) { try { return readFileSync(p, 'utf8').split('\n').filter((x) => x.trim()).length } catch { return 0 } }
function readJsonSafe(p) { try { return JSON.parse(readFileSync(p, 'utf8')) } catch { return null } }

function audioList() {
  const out = []
  try {
    for (const e of readdirSync(WATCH_ROOT, { withFileTypes: true })) {
      if (e.isDirectory() && existsSync(join(WATCH_ROOT, e.name, 'audio.json'))) out.push(audioSnapshot(join(WATCH_ROOT, e.name), e.name))
    }
  } catch { /* 还没有 */ }
  return out
}

/* ────────────────────────── 自动陪聊 ────────────────────────── */

const autoState = { busy: false, busySince: 0, lastError: '', cursor: {} }
;(function bootAuto() {
  const st = store.pluginState()
  autoState.cursor = st.cursor || {}
  for (const [room, v] of Object.entries(st.auto || {})) {
    autoState['r' + room] = { lastReplyAt: Number(v && v.lastReplyAt) || 0, times: Array.isArray(v && v.times) ? v.times : [] }
  }
})()
function persistAuto() {
  const st = store.pluginState()
  st.cursor = autoState.cursor
  st.auto = {}
  for (const [k, v] of Object.entries(autoState)) {
    if (k.charAt(0) === 'r' && v && typeof v === 'object') st.auto[k.slice(1)] = { lastReplyAt: v.lastReplyAt, times: v.times }
  }
  store.savePluginState(st)
}

async function readFresh(room) {
  const file = join(WATCH_ROOT, String(room), 'danmaku.jsonl')
  let size = 0
  try { size = statSync(file).size } catch { return [] }
  // 首次见到这个房间（含插件重启后）：游标直接从文件末尾起 —— 别把攒了几天的旧弹幕当成「刚才说的话」
  if (autoState.cursor[room] === undefined) { autoState.cursor[room] = size; return [] }
  let pos = Number(autoState.cursor[room]) || 0
  if (pos > size) pos = 0
  if (pos === size) return []
  let text = ''
  try { text = readFileSync(file).subarray(pos).toString('utf8') } catch { return [] }
  autoState.cursor[room] = size
  const out = []
  for (const line of text.split('\n')) { if (!line.trim()) continue; try { out.push(JSON.parse(line)) } catch { /* 半行 */ } }
  return out
}

function freshWithin(recs, windowSec) {
  const now = Date.now()
  const out = []
  for (const r of recs) {
    const t = parseLocalTs(r.ts)
    const tt = Number.isNaN(t) ? now : t
    if (now - tt <= windowSec * 1000) out.push({ ...r, _t: tt })
  }
  return out
}

const AUTO_SYS = [
  '你在一个 B站 直播间的弹幕里，是个普通观众，不是主播、不是助理。',
  '你要决定：这一刻要不要接一句话；要接就说一句短的（不超过 {max} 个字），不接就只回 SKIP。',
  '规矩：',
  '1) 大多数时候应该 SKIP。别人互相聊、复读、刷屏、广告、纯表情、跟主播互动 —— 都不用你插嘴。',
  '2) 只有真的有你插一句会更有意思、或者有人在问一个能一句话答的问题时才开口。',
  '3) 不复读、不总结、不当客服、不说「作为AI」、不要表情包、不要 @ 谁。',
  '4) 同一件事别连着说；上一条你自己刚说过就先沉默。',
  '5) 消息里可能附了「直播里正在说的」——那是语音转写，有错字、会漏句。可以顺着它的话接，但别当成画面描述，别编你没听到的内容。',
  '只输出一行：要么是那句弹幕，要么正好是 SKIP。',
].join('\n')

function getLlm() { try { return (ctx && typeof ctx.get === 'function') ? (ctx.get('llm') || null) : null } catch { return null } }

const ASK_TIMEOUT_MS = 45_000

async function askLlm(llm, sys, user) {
  const A = store.cfg.autoChat
  if (!llm || typeof llm.stream !== 'function') return { ok: false, error: '这台宿主没有可用的模型服务（没有 llm）' }
  if (!A.provider || !A.model) return { ok: false, error: '还没选自动陪聊用的模型（设置页里选 provider/model）' }
  const messages = [{ role: 'user', id: randomUUID(), content: [{ type: 'text', text: user }], source: { kind: 'plugin', plugin: 'dsh-bili-danmaku-node' } }]
  let out = ''
  const consume = (async () => {
    for await (const chunk of llm.stream({ provider: A.provider, model: A.model, system: sys, messages, maxTokens: 200, temperature: 0.9 })) {
      if (!chunk) continue
      if (chunk.type === 'text-delta') out += chunk.text
      if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') return { ok: false, error: String(chunk.reason.failure?.message || 'model error') }
    }
    return { ok: true, text: out.trim() }
  })()
  // ⚠️ 必须有超时：模型挂死时不能让 busy 永久卡住、自动陪聊永久哑掉
  let timer
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ ok: false, error: `模型 ${A.provider}/${A.model} 超过 ${ASK_TIMEOUT_MS / 1000}s 没回应（余额不足/网络挂起？），本轮放弃` }), ASK_TIMEOUT_MS)
  })
  try {
    return await Promise.race([consume, timeout])
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  } finally {
    clearTimeout(timer)
  }
}

function sanitizeReply(text, maxChars) {
  let t = String(text || '').trim()
  if (!t) return ''
  t = (t.split('\n').map((x) => x.trim()).filter(Boolean)[0] || '').replace(/^["'「『]|["'」』]$/g, '').trim()
  if (/^SKIP$/i.test(t)) return ''
  return t.length > maxChars ? t.slice(0, maxChars) : t
}

async function autoTick() {
  const A = store.cfg.autoChat
  if (!A.enabled) return { skipped: 'enabled=false' }
  if (!store.cfg.sendEnabled) return { skipped: 'sendEnabled=false' }
  const alive = [...watchers.values()].filter((w) => w.alive)
  if (!alive.length) return { skipped: '没有在挂的房间' }
  const llm = getLlm()
  if (!llm || typeof llm.stream !== 'function') return { skipped: '没有 llm 服务' }
  const out = { rooms: [] }
  for (const w of alive) {
    const room = String(w.room)
    const dir = join(WATCH_ROOT, room)
    const recs = freshWithin(await readFresh(room), A.windowSec)
    const heard = freshWithin(store.readJsonl(join(dir, 'audio.jsonl'), 60), A.windowSec).slice(-10)
    if (!recs.length && !heard.length) { out.rooms.push({ room, skipped: '无增量弹幕' }); continue }
    const botName = store.cfg.botName || '大肥鱼'
    // 点名 = at_me 标记（watcher 实时标的），或文本里直接出现名字（回填/断线漏标的也算，稳妥）
    const atMe = recs.filter((r) => r.at_me || (r.text && String(r.text).includes(botName)))
    if (!atMe.length && recs.length < A.minLines && !heard.length) { out.rooms.push({ room, skipped: `不够热闹（${recs.length}/${A.minLines} 条，无点名）` }); continue }
    const st = (autoState['r' + room] ||= { lastReplyAt: 0, times: [] })
    const now = Date.now()
    // 有人用提示词唤起（点名/命中 botName）→ 立刻回复，跳过「不重复开口」间隔；
    // 每小时上限仍作刷屏兜底，但不因刚说过一句就把点名晾在那儿。
    const summoned = atMe.length > 0
    if (!summoned && now - st.lastReplyAt < A.minGapSec * 1000) { out.rooms.push({ room, skipped: `距上次开口 ${Math.round((now - st.lastReplyAt) / 1000)}s < ${A.minGapSec}s（非点名）` }); continue }
    st.times = st.times.filter((t) => now - t < 3600 * 1000)
    if (st.times.length >= A.perHour) { out.rooms.push({ room, skipped: `本小时已说 ${st.times.length} 句（上限 ${A.perHour}）` }); continue }
    const lines = recs.slice(-12).map((r) => (r.uname ? r.uname + '：' : '') + String(r.text || '').slice(0, 100))
    const heardLines = heard.map((r) => '（直播里）' + String(r.text || '').slice(0, 120))
    const summonLines = atMe.slice(-3).map((r) => (r.uname ? r.uname + '：' : '') + String(r.text || '').slice(0, 100))
    const sys = AUTO_SYS.split('{max}').join(String(A.maxChars))
    const user = (A.persona ? '你在这间房的人设：' + A.persona + '\n\n' : '')
      + '最近这一小段弹幕（时间从旧到新）：\n' + (lines.length ? lines.join('\n') : '（这段时间没人发弹幕）')
      + (heardLines.length ? '\n\n直播里正在说的（语音转写，可能有错字）：\n' + heardLines.join('\n') : '')
      // 点名唤起：明确告诉模型「有人在叫大肥鱼」，别 SKIP，接一句
      + (summonLines.length
        ? '\n\n有人在点名/唤起你（「' + (store.cfg.botName || '大肥鱼') + '」）：\n' + summonLines.join('\n')
          + '\n这次就是在等你说话 —— 别 SKIP，接一句短的回应。'
        : '')
      + '\n\n要不要接一句？只回那一句，或者 SKIP。'
    const r = await askLlm(llm, sys, user)
    if (!r.ok) {
      autoState.lastError = r.error
      log('自动陪聊跳过（' + room + '）：' + r.error)
      out.rooms.push({ room, skipped: '模型：' + r.error })
      continue
    }
    const say = sanitizeReply(r.text, A.maxChars)
    if (!say) {
      log('自动陪聊：模型决定 SKIP（房间 ' + room + '）')
      out.rooms.push({ room, skipped: '模型选择 SKIP' })
      continue
    }
    try { store.appendJsonl(join(dir, 'queue.jsonl'), { id: randomUUID(), text: say }) } catch (e) { autoState.lastError = '写 queue 失败：' + String(e?.message ?? e); continue }
    st.lastReplyAt = now
    st.times.push(now)
    persistAuto()
    log('自动陪聊：往 ' + room + ' 排了一句「' + say + '」')
    out.rooms.push({ room, queued: say })
  }
  return out
}

/* ────────────────────────── 设置页 HTTP 接口 ────────────────────────── */

function sendJson(res, status, obj) {
  if (status >= 500 && obj && obj.error) log('路由出错 ' + status + ' ' + String(obj.error).slice(0, 400))
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(obj))
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    let done = false
    const finish = (v) => { if (!done) { done = true; resolve(v) } }
    if (req.body && typeof req.body === 'object') return finish(req.body)
    if (req.readableEnded || req.complete) return finish({})
    req.on('data', (c) => { raw = (raw + c).slice(-200000) })
    req.on('end', () => { try { finish(raw ? JSON.parse(raw) : {}) } catch { finish({}) } })
    req.on('error', () => finish({}))
    req.on('close', () => finish({}))
    const t = setTimeout(() => finish({}), 8000)
    if (typeof t.unref === 'function') t.unref()
  })
}

function makeRouteGuard() {
  let fenceWarned = false
  const getConnection = () => {
    const tries = [
      () => (typeof ctx.get === 'function' ? ctx.get('connection') : null),
      () => Reflect.get(ctx, 'connection'),
      () => (ctx.root && typeof ctx.root === 'object' ? ctx.root.connection : null),
    ]
    for (const fn of tries) {
      try { const c = fn(); if (c && typeof c.requestRejection === 'function') return c } catch { /* 下一个 */ }
    }
    if (!fenceWarned) { fenceWarned = true; log('宿主认证服务不可用，全部插件 HTTP 接口拒绝访问') }
    return null
  }
  const fenceReject = async (req, res) => {
    const conn = getConnection()
    if (!conn) { sendJson(res, 503, { ok: false, error: '宿主认证服务不可用；拒绝访问，请恢复认证服务后再试。' }); return true }
    try {
      const rejection = await conn.requestRejection({ headers: req.headers })
      if (rejection === undefined) return false
      res.statusCode = typeof rejection === 'number' ? rejection : 403
      try { res.end() } catch { /* 关了 */ }
      return true
    } catch (err) {
      log('信任栅栏调用出错，按不通过处理：' + String(err?.message ?? err))
      res.statusCode = 403
      try { res.end() } catch { /* 关了 */ }
      return true
    }
  }
  const sameOriginOk = (req) => {
    try {
      const host = String(req.headers.host || '')
      if (!host) return false
      if (!/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(host)) return false
      const pick = String(req.headers.origin || req.headers.referer || '')
      if (!pick) return true
      try {
        const u = new URL(pick)
        const ha = host.toLowerCase()
        if (String(u.host || '').toLowerCase() === ha) return true
        const def = u.protocol === 'https:' ? '443' : '80'
        return (u.hostname + ':' + (u.port || def)).toLowerCase() === ha
      } catch { return false }
    } catch { return false }
  }
  return async (req, res) => {
    if (await fenceReject(req, res)) return false
    if (!sameOriginOk(req)) { try { sendJson(res, 403, { ok: false, error: '只接受本机同源请求：Host 必须是回环地址，Origin/Referer 必须同端口' }) } catch { /* 关了 */ }; return false }
    return true
  }
}

function registerRoutes() {
  const guard = makeRouteGuard()
  const route = (path, handler) => {
    try {
      ctx.effect(() => ctx.webServer.register({
        kind: 'exact', path,
        handler: async (req, res) => {
          const t0 = Date.now()
          const bodyP = readBody(req)
          res.on('finish', () => log('HTTP ' + req.method + ' ' + path + ' → ' + res.statusCode + ' (' + (Date.now() - t0) + 'ms)'))
          const wd = setTimeout(() => { if (!res.headersSent) sendJson(res, 504, { ok: false, error: '后端 30 秒没回应' }) }, 30000)
          if (typeof wd.unref === 'function') wd.unref()
          try {
            if (!await guard(req, res)) return
            await handler(req, res, bodyP)
          } catch (e) {
            if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(e?.message ?? e) })
            log('路由 ' + path + ' 抛错：' + String(e?.message ?? e))
          } finally { clearTimeout(wd) }
        },
      }))
    } catch (e) { log('注册路由失败 ' + path + '：' + (e?.message ?? e)) }
  }

  route('/dsh-bili-node/state', async (req, res) => {
    const allow = store.loadAllow()
    const probe = asrProbe({ home: HOME, cfg: store.cfg })
    let apiOk = false, apiErr = ''
    try { await ensureBili(); await bili.resolveRoom(String(DEFAULT_ROOM || 5370564), DEFAULT_ROOM || 5370564); apiOk = true } catch (e) { apiErr = String(e?.message ?? e) }
    let loggedIn = false
    try { loggedIn = await bili.isLogin() } catch { /* 当未登录 */ }
    sendJson(res, 200, {
      ok: true, home: HOME, pure_node: true,
      runtime: {
        started_at: runtime.startedAt ? new Date(runtime.startedAt).toISOString() : null,
        uptime_sec: runtime.startedAt ? Math.round((Date.now() - runtime.startedAt) / 1000) : 0,
        tick_sec: store.cfg.autoChat.tickSec,
        ticks: runtime.tickCount,
        restarts: runtime.restarts,
        last_restart: runtime.lastRestart || null,
        restarting: runtime.restarting,
        ticker_alive: Boolean(runtime.timer),
      },
      python: { ok: apiOk, path: 'node:' + process.version, version: process.version, tried: [{ python: 'node', ok: apiOk, error: apiErr || undefined }] },
      config: store.cfg,
      has_credential: store.hasCredential(),
      logged_in: loggedIn,
      // 凭证过期 → 弹幕流已降级匿名只读（2026-12-05 新增）：设置页要能看见这个状态
      credential_degraded: bili.credentialExpired,
      credential: store.credentialStatus(),
      login: qrLogin ? { status: qrLogin.status, expired: qrLogin.expired, error: qrLogin.lastError || null } : { status: 'idle' },
      allow: { enforce: allow.enforce, rooms: allow.rooms },
      requests: store.loadRequests(30).filter((r) => r.status !== 'done'),
      watching: watchingList(),
      send: store.sendStats(),
      auto: { ...store.cfg.autoChat, lastError: autoState.lastError, busy: autoState.busy },
      audio: audioList(),
      audioCfg: store.cfg.audio,
      audioReady: probe.ok,
      log_tail: store.tailFile(store.dirs.pluginLog, 25),
    })
  })

  // ── 内置扫码登录：B站 官方二维码，宿主端本地渲染，成功后加密落盘 ──
  // 只有设置页（人点的、已过 guard + 同源）能调；模型没有这条工具 —— 登录等于交出账号，
  // 必须是人的动作。二维码内容含登录票据，故 SVG 全程本机生成，绝不发给第三方渲染服务。
  route('/dsh-bili-node/login', async (req, res, bodyP) => {
    const s = qrSession()
    if (req.method !== 'POST') {
      return sendJson(res, 200, {
        ok: true,
        status: s.status,
        has_credential: store.hasCredential(),
        credential: store.credentialStatus(),
        seconds_left: s.createdAt ? Math.max(0, 180 - Math.floor((Date.now() - s.createdAt) / 1000)) : 0,
      })
    }
    const body = await bodyP
    const action = String(body.action || 'start')
    if (action === 'start') {
      if (loginBusy) return sendJson(res, 409, { ok: false, error: '上一次请求还在进行' })
      loginBusy = true
      try {
        await ensureBili()
        const r = await s.start()
        if (!r.ok) return sendJson(res, 400, { ok: false, error: r.error, status: s.status })
        log('设置页：生成登录二维码（本地渲染）')
        return sendJson(res, 200, { ok: true, status: s.status, svg: r.svg, expires_in: r.expires_in, credential: store.credentialStatus() })
      } finally { loginBusy = false }
    }
    if (action === 'poll') {
      if (s.status === 'idle' || s.expired) return sendJson(res, 200, { ok: false, status: 'expired', error: '二维码没了，重新生成' })
      const r = await s.poll()
      if (r.status === 'confirmed' && r.credential) {
        const saved = adoptCredential(r.credential, r.profile)
        s.reset()
        if (!saved.ok) return sendJson(res, 500, { ok: false, status: 'error', error: '登录成功但保存失败：' + saved.error })
        return sendJson(res, 200, {
          ok: true, status: 'confirmed', saved: true, profile: r.profile,
          wrap: saved.wrap, mac: saved.mac, credential: store.credentialStatus(),
          message: '已登录：' + (r.profile?.uname || r.profile?.mid || '') + '（凭证已 AES-256-GCM 加密存到本机）',
        })
      }
      return sendJson(res, 200, {
        ...r,
        credential: store.credentialStatus(),
        seconds_left: s.createdAt ? Math.max(0, 180 - Math.floor((Date.now() - s.createdAt) / 1000)) : 0,
      })
    }
    if (action === 'cancel') {
      s.reset()
      return sendJson(res, 200, { ok: true, status: 'idle' })
    }
    if (action === 'logout') {
      const d = deleteCredential(HOME)
      bili.credential = store.loadCredential()
      log('设置页：清除本机凭证（保留主密钥，removed=' + d.removed.length + '）')
      return sendJson(res, 200, { ok: true, removed: d.removed.length, credential: store.credentialStatus(), has_credential: store.hasCredential() })
    }
    return sendJson(res, 400, { ok: false, error: 'action 只能是 start / poll / cancel / logout' })
  })

  // ── 手动重启本插件（运行时级）：拆定时器/挂机/连接/缓存 → 重读配置与凭证 → 自动接回在播的挂机
  route('/dsh-bili-node/restart', async (req, res, bodyP) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '用 POST' })
    const body = await bodyP
    const r = await restartRuntime({ reason: '设置页手动重启', resume: body.resume !== false })
    sendJson(res, r.ok ? 200 : 500, r)
  })

  route('/dsh-bili-node/asr', async (req, res) => sendJson(res, 200, { ok: true, probe: asrProbe({ home: HOME, cfg: store.cfg }) }))

  route('/dsh-bili-node/audio', async (req, res, bodyP) => {
    if (req.method !== 'POST') return sendJson(res, 200, { ok: true, items: audioList(), config: store.cfg.audio })
    const body = await bodyP
    const action = String(body.action || '')
    const room = String(body.room_id || '')
    if (action === 'start') {
      if (!room.trim()) return sendJson(res, 400, { ok: false, error: '要给房间号' })
      if (body.model || body.device) store.persistCfg({ audio: { ...(body.model ? { model: body.model } : {}), ...(body.device ? { device: body.device } : {}) } })
      const b = await ensureBili()
      let r2
      try { r2 = await b.resolveRoom(room, DEFAULT_ROOM) } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) }) }
      const gate = await store.allowCheck(r2, await b.roomInfo(r2).catch(() => null))
      if (!gate.ok) return sendJson(res, 403, gate)
      const r = audioStart({ bili: b, home: HOME, dir: join(WATCH_ROOT, String(r2)), room: r2, cfg: store.cfg, log, ensureDirs: () => store.ensureDirs() })
      return sendJson(res, r.ok ? 200 : 400, { ...r, items: audioList() })
    }
    if (action === 'stop') {
      const r = room.trim() ? audioStop({ dir: join(WATCH_ROOT, room), room, home: HOME }) : { stopped: stopAllAudio(WATCH_ROOT, HOME) }
      return sendJson(res, 200, { ok: true, ...r, items: audioList() })
    }
    return sendJson(res, 400, { ok: false, error: 'action 只能是 start / stop' })
  })

  route('/dsh-bili-node/config', async (req, res, bodyP) => {
    if (req.method === 'POST') {
      const patch = await bodyP
      if (patch && Object.prototype.hasOwnProperty.call(patch, 'webhookAllowlist')) {
        const list = Array.isArray(patch.webhookAllowlist) ? patch.webhookAllowlist : []
        if (list.length > 20) return sendJson(res, 400, { ok: false, error: '白名单最多 20 条', config: store.cfg })
      }
      store.persistCfg(patch)
      log('设置已改：' + JSON.stringify(patch).slice(0, 200))
    }
    sendJson(res, 200, { ok: true, config: store.cfg })
  })

  route('/dsh-bili-node/models', async (req, res) => {
    const providers = []
    try {
      const llm = getLlm()
      const list = (llm && typeof llm.listProviders === 'function') ? llm.listProviders() : []
      for (const p of (list || [])) {
        const item = { id: p.id, name: p.name || p.id, models: [] }
        try { if (llm?.listModels) for (const m of (await llm.listModels(p.id) || [])) item.models.push({ id: m.id, name: m.name || m.id }) } catch { /* 跳过 */ }
        providers.push(item)
      }
    } catch (e) { log('列模型失败：' + (e?.message ?? e)) }
    sendJson(res, 200, { ok: true, providers, available: providers.length > 0 })
  })

  route('/dsh-bili-node/doctor', async (req, res) => {
    const b = await ensureBili()
    let apiOk = false, apiErr = ''
    try { await b.resolveRoom(String(DEFAULT_ROOM || 5370564), DEFAULT_ROOM || 5370564); apiOk = true } catch (e) { apiErr = String(e?.message ?? e) }
    const probe = asrProbe({ home: HOME, cfg: store.cfg })
    sendJson(res, 200, {
      ok: apiOk, node: process.version, api_ok: apiOk, api_error: apiErr || undefined,
      has_credential: store.hasCredential(), allow_count: Object.keys(store.loadAllow().rooms || {}).length,
      audio: probe,
      hint: apiOk ? '环境就绪（纯 Node，无需 Python）' : '连不上 B站：' + apiErr,
    })
  })

  // 放行名单（这个页面是人在点，已过 guard）
  route('/dsh-bili-node/allow', async (req, res, bodyP) => {
    if (req.method !== 'POST') { const a = store.loadAllow(); return sendJson(res, 200, { ok: true, enforce: a.enforce, rooms: a.rooms }) }
    const body = await bodyP
    const action = String(body.action || 'add')
    const ridRaw = String(body.room_id || '').trim()
    if (!ridRaw) return sendJson(res, 400, { ok: false, error: '缺 room_id' })
    const b = await ensureBili()
    let room, anchor = ''
    try { room = await b.resolveRoom(ridRaw, DEFAULT_ROOM); anchor = (await b.roomInfo(room).catch(() => null))?.anchor?.uname || '' } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) }) }
    const allow = store.loadAllow()
    if (action === 'remove') {
      const had = !!allow.rooms[String(room)]
      delete allow.rooms[String(room)]
      store.saveAllow(allow)
      return sendJson(res, 200, { ok: true, action: 'remove', room_id: room, removed: had, count: Object.keys(allow.rooms).length, rooms: allow.rooms })
    }
    allow.rooms[String(room)] = {
      ...(allow.rooms[String(room)] || {}),
      anchor: anchor || (body.anchor || ''),
      added_at: localTs(),
      until_offline: body.until_offline !== false,
    }
    store.saveAllow(allow)
    // 手动放行等于批了这条申请：顺手结掉待批清单里的同名项
    if (store.loadRequests(50).some((x) => String(x.room_id) === String(room) && x.status !== 'done')) store.markRequestDone(room)
    return sendJson(res, 200, { ok: true, action: 'add', room_id: room, anchor, count: Object.keys(allow.rooms).length, rooms: allow.rooms })
  })

  route('/dsh-bili-node/request', async (req, res, bodyP) => {
    if (req.method !== 'POST') return sendJson(res, 200, { ok: true, requests: store.loadRequests(30) })
    const body = await bodyP
    const roomId = String(body.room_id || '').trim()
    const action = String(body.action || 'approve')
    if (!roomId) return sendJson(res, 400, { ok: false, error: '缺 room_id' })
    if (action === 'approve') {
      const b = await ensureBili()
      let room, anchor = ''
      try { room = await b.resolveRoom(roomId, DEFAULT_ROOM); anchor = (await b.roomInfo(room).catch(() => null))?.anchor?.uname || '' } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) }) }
      const allow = store.loadAllow()
      allow.rooms[String(room)] = { ...(allow.rooms[String(room)] || {}), anchor, added_at: localTs(), until_offline: body.until_offline !== false }
      store.saveAllow(allow)
      store.markRequestDone(roomId)
      return sendJson(res, 200, { ok: true, action: 'approve', room_id: room, anchor, count: Object.keys(allow.rooms).length, rooms: allow.rooms })
    }
    store.markRequestDone(roomId)
    return sendJson(res, 200, { ok: true, action: 'dismiss', room_id: roomId })
  })

  route('/dsh-bili-node/send', async (req, res, bodyP) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '用 POST' })
    const body = await bodyP
    if (!store.cfg.sendEnabled) return sendJson(res, 400, { ok: false, error: '「允许发弹幕」是关的，先打开它' })
    const r = await doSend({ roomRaw: body.room_id, text: body.text, confirm: true })
    sendJson(res, r.ok === false ? 400 : 200, r)
  })

  route('/dsh-bili-node/watch', async (req, res, bodyP) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '用 POST' })
    const body = await bodyP
    const action = String(body.action || 'start')
    const roomId = String(body.room_id || '').trim()
    const webhook = String(body.webhook || '').trim()
    if (action !== 'stop' && webhook) {
      const g = webhookAllowed(webhook, store.cfg.webhookAllowlist)
      if (!g.ok) return sendJson(res, 403, { ok: false, error: g.error })
    }
    if (action === 'stop') {
      const w = watchers.get(Number(roomId))
      if (w) { await w.stop('stop_flag'); watchers.delete(Number(roomId)) }
      dropWatchingIntent([Number(roomId)]) // 设置页点停 = 撤销意图，否则 90 秒后会被自动接挂复活
      return sendJson(res, 200, { ok: true, action: 'stop', room_id: roomId })
    }
    const b = await ensureBili()
    let room, info
    try { room = await b.resolveRoom(roomId, DEFAULT_ROOM); info = await b.roomInfo(room) } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) }) }
    const gate = await store.allowCheck(room, info)
    if (!gate.ok) return sendJson(res, 403, gate)
    if (info && info.live_status !== 1) return sendJson(res, 400, { ok: false, status: 'offline', room_id: room, error: '这间没开播' })
    const r = await startWatcher({ room, info, webhook, wakeCooldown: body.wake_cooldown, judgeSec: body.judge_sec, maxWakesPerHour: body.max_wakes_per_hour, mid: info?.uid })
    return sendJson(res, r.ok ? 200 : 400, r)
  })

  route('/dsh-bili-node/autochat', async (req, res, bodyP) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '用 POST' })
    const body = await bodyP
    const runNow = body && body.runNow === true
    const patch = { ...(body || {}) }
    delete patch.runNow
    if (Object.keys(patch).length) store.persistCfg({ autoChat: patch })
    if (runNow) void autoTick()
    sendJson(res, 200, { ok: true, autoChat: store.cfg.autoChat })
  })

  // 算一遍高光（离线，只读本机日志）
  route('/dsh-bili-node/highlights', async (req, res, bodyP) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '用 POST' })
    const body = await bodyP
    const room = String(body.room_id || '').trim()
    if (!room) return sendJson(res, 400, { ok: false, error: '缺 room_id' })
    const r = buildIndex({ home: HOME, room, selfName: store.cfg.botName })
    sendJson(res, r.ok ? 200 : 400, r)
  })
}

/* ────────────────────────── 运行时（可重启） ────────────────────────── */

/**
 * 插件自己的运行态都收在这里，restartRuntime() 能把它们整套拆掉重装。
 * ⚠️ 诚实说明：插件无权替换自己的 JS 模块世代（那要宿主的插件管理器来做），
 *    所以「重启本插件」重启的是**运行时**：定时器（含新 tickSec）、挂机管理器、
 *    B站 连接与 cookie、各缓存、扫码会话 —— 这正是以前必须 disable/enable 才能生效的部分。
 */
const runtime = {
  timer: null,
  resumeTimer: null,
  tickCount: 0,
  startedAt: 0,
  restarts: 0,
  lastRestart: '',
  restarting: false,
}

function startTicker() {
  stopTicker()
  const A = store.cfg.autoChat
  runtime.tickCount = 0
  runtime.startedAt = Date.now()
  // 每 90 秒照看一次「意图表」：宿主重启后、或房间晚点开播时，自动把挂机接上。
  // 没这个的话用户就得每次重启后手动重连 —— 表现上就像「又没连上」。
  runtime.resumeTimer = setInterval(() => {
    if (runtime.restarting) return
    const want = loadWatchingIntent()
    if (!want.length) return
    if (want.every((room) => watchers.get(room)?.alive)) return
    resumeFromIntent('自动接挂').catch((e) => log('自动接挂出错：' + String(e?.message ?? e)))
  }, 90_000)
  try { if (typeof runtime.resumeTimer.unref === 'function') runtime.resumeTimer.unref() } catch { /* 没有 */ }
  runtime.timer = setInterval(() => {
    if (autoState.busy) {
      // busy 卡了很久 = 上一次 tick 没回来（老版本会这样永久哑掉）—— 强制解锁并记录
      if (Date.now() - autoState.busySince > 120_000) {
        log('自动陪聊：上次 tick 超过 120s 没回来，强制解锁（旧调用可能仍在后台）')
        autoState.busy = false
      }
      return
    }
    runtime.tickCount++
    autoState.busy = true
    autoState.busySince = Date.now()
    Promise.resolve()
      .then(autoTick)
      .then((r) => {
        // 心跳：每 10 次 tick 留一行证明定时器活着；有内容则必留
        if (r && (r.rooms?.length || runtime.tickCount % 10 === 0)) log('自动陪聊 tick#' + runtime.tickCount + '：' + JSON.stringify(r).slice(0, 300))
      })
      .catch((e) => { autoState.lastError = String(e?.message ?? e); log('自动陪聊出错：' + autoState.lastError) })
      .finally(() => { autoState.busy = false; autoState.busySince = 0 })
  }, clamp(store.cfg.autoChat.tickSec, 5, 600) * 1000)
  try { if (typeof runtime.timer.unref === 'function') runtime.timer.unref() } catch { /* 没有 */ }
}

function stopTicker() {
  if (runtime.timer) clearInterval(runtime.timer)
  if (runtime.resumeTimer) clearInterval(runtime.resumeTimer)
  runtime.timer = null
  runtime.resumeTimer = null
}

/** 拆掉运行态（不动磁盘上的配置/放行名单/凭证） */
function teardownRuntime(reason) {
  stopTicker()
  for (const w of watchers.values()) { try { w.stop(reason) } catch { /* gone */ } }
  watchers.clear()
  try { stopAllAudio(WATCH_ROOT, HOME) } catch { /* 没在听 */ }
}

/**
 * 重启插件运行时。resume=true 时自动接上「刚才在挂且在播」的房间 —— 重启不该丢挂机。
 * @returns {Promise<{ok, tickSec, resumed, was_watching, restarts, ts}>}
 */
async function restartRuntime({ reason = '手动重启', resume = true } = {}) {
  if (runtime.restarting) return { ok: false, error: '上一次重启还没结束' }
  runtime.restarting = true
  const wasWatching = [...watchers.keys()]
  let resumed = []
  try {
    log('── 重启本插件运行时（' + reason + '）：在挂 ' + (wasWatching.join(',') || '无') + ' ──')
    teardownRuntime('restart')
    // 配置、凭证都重读（改动立即生效）；主密钥缓存留着，免得白起一次 PowerShell
    store.loadCfg()
    bili = new BiliLive({ credential: store.loadCredential(), log })
    bootstrapped = false
    autoState.cursor = {}
    autoState.busy = false
    autoState.busySince = 0
    autoState.lastError = ''
    // 每房间的开口计数也归零 —— 「回到初始状态」不该留着上一轮的节流记忆
    for (const k of Object.keys(autoState)) if (/^r\d+$/.test(k)) delete autoState[k]
    throttleHit.clear()
    try { qrLogin?.reset() } catch { /* 没在用 */ }
    try { await bili.bootstrap(); bootstrapped = true } catch (e) { log('重启预热失败（不致命）：' + String(e?.message ?? e)) }
    startTicker()
    if (resume) {
      resumed = await resumeFromIntent('重启恢复')
    } else {
      // 勾掉「自动接回」= 这次重启后有意让它停着。
      // 必须同时撤掉意图，否则 90 秒看门狗会照表偷偷接回来，那个勾选就成了摆设。
      resumed = []
      if (wasWatching.length) { dropWatchingIntent(wasWatching); log('按选择撤掉挂机意图：' + wasWatching.join(',')) }
    }
    runtime.restarts++
    runtime.lastRestart = localTs()
    log('── 重启完成：tick ' + store.cfg.autoChat.tickSec + 's，恢复挂机 ' + (resumed.join(',') || '无') + '（第 ' + runtime.restarts + ' 次）──')
    return {
      ok: true, reason, tick_sec: store.cfg.autoChat.tickSec,
      was_watching: wasWatching, resumed, restarts: runtime.restarts, ts: runtime.lastRestart,
      has_credential: store.hasCredential(), send_enabled: store.cfg.sendEnabled,
      note: '运行时已重建（配置/凭证/节流/连接全部重读）。JS 模块世代的更换仍需宿主重载插件行。',
    }
  } catch (e) {
    log('重启出错：' + String(e?.message ?? e))
    // 尽量让定时器还活着，别把插件重启成半死状态
    try { startTicker() } catch { /* 尽力 */ }
    return { ok: false, error: String(e?.message ?? e) }
  } finally {
    runtime.restarting = false
  }
}

/* ────────────────────────── 挂机：统一的起法（工具/路由/重启共用） ────────────────────────── */

async function startWatcher({ room, info, webhook = '', wakeCooldown, judgeSec, maxWakesPerHour, anchor, mid, persist }) {
  const prevLive = watchers.get(room)
  if (prevLive && prevLive.alive) return { ok: true, status: 'already_running', room_id: room, worker: prevLive.snapshot() }
  // 之前那条已经死了（下播自停 / 宿主重启的残骸）—— 必须先摘掉，
  // 否则会一直返回 already_running 而永远是死的，看起来就像「连不上」。
  if (prevLive) { try { await prevLive.stop('reap') } catch { /* gone */ } watchers.delete(room) }
  const dir = join(WATCH_ROOT, String(room))
  // 重启恢复时沿用原参数；新起的用调用方给的
  const prev = persist ? (store.readJson(join(dir, 'watch.json'), null) || {}) : null
  const w = new RoomWatcher({
    bili, store, room, dir,
    opts: {
      webhook: webhook || prev?.webhook || '',
      wakeCooldown: wakeCooldown ?? prev?.wake_cooldown,
      judgeSec: judgeSec ?? prev?.judge_sec,
      maxWakesPerHour: maxWakesPerHour ?? prev?.max_wakes_per_hour,
      anchor: anchor || info?.anchor?.uname || prev?.anchor || '',
      mid: mid || info?.uid || prev?.mid,
    },
    sendFn: (r, text) => doSend({ roomRaw: r, text, confirm: true }),
    log,
  })
  store.ensureDirs()
  await w.start()
  watchers.set(room, w)
  addWatchingIntent(room)
  return { ok: true, status: 'started', room_id: room, worker: w.snapshot() }
}

/**
 * 挂机意图表（state/plugin-state.json 的 watching）
 *   = 当前活着的房间 ∪ 意图里仍在放行但暂时没开播的房间
 * 目的：宿主重启后自动接挂，用户不必每次重连（此前每重启一次就静默断挂，白丢弹幕）。
 * 房间暂时没开播时**保留意图**，等它开播由 resumeTimer 接上。
 */
function loadWatchingIntent() {
  try { return (store.pluginState().watching || []).map(Number).filter(Boolean) } catch { return [] }
}

function saveWatchingIntent(list) {
  try {
    const st = store.pluginState()
    st.watching = [...new Set((list || []).map(Number))]
    store.savePluginState(st)
  } catch (e) { log('写挂机意图失败：' + String(e?.message ?? e)) }
}

/** 明确记住「要挂这间」（用户要求挂机 / 重启恢复时调用） */
function addWatchingIntent(room) {
  saveWatchingIntent([...loadWatchingIntent(), Number(room)])
}

/** 手动收工：先撤意图再同步，否则会被 resumeTimer 复活 */
function dropWatchingIntent(rooms) {
  const kill = new Set(rooms.map(Number))
  saveWatchingIntent(loadWatchingIntent().filter((r) => !kill.has(r)))
}

/** 按意图表接挂：仍在放行且已开播才接；没开播保留意图等下次 */
async function resumeFromIntent(reason) {
  const want = loadWatchingIntent()
  if (!want.length) return []
  const resumed = []
  for (const room of want) {
    if (watchers.get(room)?.alive) { resumed.push(room); continue }
    try {
      const info = await bili.roomInfo(room).catch(() => null)
      const gate = await store.allowCheck(room, info)
      if (!gate.ok) { log(`${reason}：房间 ${room} 不在放行名单，撤销意图`); dropWatchingIntent([room]); continue }
      if (!info || info.live_status !== 1) { log(`${reason}：房间 ${room} 没开播，保留意图等开播`); continue }
      const r = await startWatcher({ room, info, persist: true })
      if (r.ok) { resumed.push(room); log(`${reason}：已接挂房间 ${room}`) }
    } catch (e) { log(`${reason} 失败 ${room}：` + String(e?.message ?? e)) }
  }
  return resumed
}

/* ────────────────────────── 入口 ────────────────────────── */

export function apply(pluginCtx) {
  ctx = pluginCtx
  store.ensureDirs()
  if (!existsSync(store.dirs.config)) store.writeJson(store.dirs.config, DEFAULTS)
  if (!existsSync(store.dirs.allow)) store.saveAllow({ enforce: true, rooms: {} })
  log('插件启动（纯 Node）：home=' + HOME + ' node=' + process.version)
  for (const n of (hostDeps.notes || [])) log('宿主依赖：' + n)

  registerTools()
  registerRoutes(ctx)
  startTicker()

  // 预热完立刻按意图表接挂（不等 resumeTimer 的 90 秒）—— 宿主重启后自助恢复。
  ensureBili()
    .then(() => {
      const want = loadWatchingIntent()
      if (want.length) log('发现挂机意图：' + want.join(',') + ' —— 尝试接挂')
      return resumeFromIntent('启动接挂')
    })
    .then((resumed) => { if (resumed?.length) log('启动接挂完成：' + resumed.join(',')) })
    .catch((e) => log('启动接挂失败（不致命，90 秒后定时器会再试）：' + String(e?.message ?? e)))

  // ⚠️ cordis 会立刻调用 effect 回调拿 disposer —— 写成 () => teardown() 会在启动时就拆掉运行时
  try { ctx.effect(() => () => teardownRuntime('plugin_unload')) } catch { /* 没 effect 也不炸 */ }

  try {
    const bye = () => teardownRuntime('plugin_exit')
    process.once('exit', bye)
    process.once('SIGINT', bye)
    process.once('SIGTERM', bye)
  } catch { /* 某些宿主不给 process */ }
}

export { ctx }
