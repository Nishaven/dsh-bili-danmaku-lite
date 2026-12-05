/**
 * lib/feed.mjs —— 直播间弹幕流（Node 原生 WebSocket）
 * ============================================================================
 * 协议（本机实测）：
 *   wss://{host}/sub?protover=3&platform=web&type=2
 *   认证包 op=7：{uid, roomid(真实), protover:3, platform:'web', clientver, type:2,
 *                 key:<getDanmuInfo.token>, buvid:<buvid3>}   ← 字段必须叫 key（写 token 会 1006）
 *   心跳包 op=2、protocol 1、body 固定 "[object Object]"，每 30s 一次；
 *   另有 HTTP webHeartBeat（60s）：base64("60|<room>|1|0")。
 *   op=3 热度值，op=5 业务事件（cmd 可能带 :后缀），op=8 校验回执。
 *   host_list 逆序尝试（对齐 bilibili-api 的 conf["host_list"][::-1]）。
 *   ⚠️ WS 消息会粘包/拆包：必须 FrameReader 缓存半个包，否则丢弹幕
 *   （实测 90s 111 个 op5 包，不缓存只剩 3 条）。
 *
 * 语义：
 *   keepAlive=false（bili_live_feed 用）：start() 认证通过即 resolve；失败 reject。断线不重连。
 *   keepAlive=true （挂机 watcher 用）：认证通过后断线自动重连（退避 min(60, 5×n) 秒）；
 *     首次认证前失败也在后台一直重试，start() 只在 stop() 后才 reject。
 * ============================================================================
 */
import { packet, parseDanmaku, FrameReader } from './bili.mjs'
import zlib from 'node:zlib'

const HEARTBEAT_MS = 30_000
const WEB_HEARTBEAT_MS = 60_000

export class LiveFeed {
  /**
   * @param {import('./bili.mjs').BiliLive} bili
   * @param {{roomId:number, selfName?:string, onEvent?:Function, onClose?:Function,
   *          log?:Function, keepAlive?:boolean}} opts
   */
  constructor(bili, opts) {
    this.bili = bili
    this.roomId = Number(opts.roomId)
    this.selfName = opts.selfName || ''
    this.onEvent = opts.onEvent || (() => {})
    this.onClose = opts.onClose || (() => {})
    this.log = opts.log || (() => {})
    this.keepAlive = Boolean(opts.keepAlive)
    this.ws = null
    this.stopped = false
    this.verified = false
    this.stats = { connect: 0, packets: 0, events: 0 }
    this.cmdCounts = {}
    this.lastError = ''
    this.popularity = 0
    this.reconnects = 0
    this._hb = null
    this._whb = null
    this._retry = 0
    this._info = null
    this._infoAt = 0
    this._startResolve = null
    this._startReject = null
    this._startSettled = false
    this._hosts = []
    this._hostIdx = 0
    this._rt = null
  }

  get connected() { return this.ws && this.ws.readyState === 1 }

  async _danmuInfo() {
    if (this._info && Date.now() - this._infoAt < 10 * 60 * 1000) return this._info
    this._info = await this.bili.danmuInfo(this.roomId)
    this._infoAt = Date.now()
    return this._info
  }

  start() {
    this.stopped = false
    this._startSettled = false
    return new Promise((resolve, reject) => {
      this._startResolve = resolve
      this._startReject = reject
      this._connectOnce().catch((e) => this._failAttempt(e))
    })
  }

  _settleStart(err) {
    if (this._startSettled) return
    this._startSettled = true
    if (err) this._startReject(err)
    else this._startResolve()
  }

  /** 一次完整尝试：拿 danmuInfo → 逐 host 连。keepAlive 时失败会安排后台重试。 */
  async _connectOnce() {
    if (this.stopped) return this._settleStart(new Error('stopped'))
    let info
    try { info = await this._danmuInfo() } catch (e) {
      this.lastError = String(e?.message ?? e)
      return this._failAttempt(e)
    }
    this._hosts = (info.hostList && info.hostList.length ? [...info.hostList].reverse() : [{ host: 'broadcastlv.chat.bilibili.com' }])
    this._info_ = info
    this._hostIdx = 0
    this._openNextHost()
  }

  /** 尝试失败：keepAlive → 后台重试（不把 start 弄 reject，除非还没 resolve 过且非 keepAlive） */
  _failAttempt(err) {
    this.lastError = String(err?.message ?? err)
    if (!this.keepAlive) return this._settleStart(err)
    // keepAlive：认证前失败也在后台重试；start() 的 promise 保持 pending 直到首次成功或 stop
    // ⚠️ 退避必须增长（min 5s → 60s）：固定 5s 会形成每分钟 12 次的重连风暴，
    // 一天能把日志打出几百行（2026-12-05 实测 170+ 行/天，全是无效重试）。
    this._scheduleReconnect()
  }

  _scheduleReconnect(ms = null) {
    if (this.stopped || !this.keepAlive) return
    if (this._rt) return
    this._retry++
    this.reconnects++
    // 退避：5s 起步，每次 ×1.6，封顶 60s；重连成功即归零
    const wait = ms != null ? ms : Math.min(60_000, Math.round(5000 * Math.pow(1.6, Math.min(this._retry, 7))))
    // 告警节流：前 3 次逐条记，之后每 20 次记一条 —— 不让失败风暴淹没日志
    const quiet = this._retry > 3 && (this._retry % 20 !== 0)
    if (!quiet) this.log(`弹幕流断开（${this.lastError || 'closed'}），${Math.round(wait / 1000)}s 后重连（第 ${this._retry} 次）`)
    this._rt = setTimeout(() => {
      this._rt = null
      if (!this.stopped) this._connectOnce().catch((e) => this._failAttempt(e))
    }, wait)
    if (typeof this._rt.unref === 'function') this._rt.unref()
  }

  _openNextHost() {
    if (this.stopped) return this._settleStart(new Error('stopped'))
    if (this._hostIdx >= this._hosts.length) {
      this._infoAt = 0 // 下轮重新取 danmuInfo
      return this._failAttempt(new Error('所有弹幕服务器都连不上'))
    }
    const host = this._hosts[this._hostIdx++].host || 'broadcastlv.chat.bilibili.com'
    this._openSocket(host)
  }

  _openSocket(host) {
    const info = this._info_
    const url = 'wss://' + host + '/sub?protover=3&platform=web&type=2'
    let ws
    try { ws = new WebSocket(url) } catch (e) { this.lastError = String(e?.message ?? e); return this._openNextHost() }
    this.ws = ws
    ws.binaryType = 'arraybuffer'
    const reader = new FrameReader()
    let verified = false
    let closed = false
    const guard = setTimeout(() => { if (!verified) { try { ws.close() } catch { /* gone */ } } }, 15_000)
    const clearTimers = () => { clearInterval(this._hb); clearInterval(this._whb); this._hb = this._whb = null }

    ws.onopen = () => {
      this.stats.connect++
      try {
        // ⚠️ 关键发现（2026-12-05 实测）：SESSDATA 过期后，带真实 uid 的认证包会被
        // 服务器在 ~150ms 内直接踢断（1006），而 uid=0 的匿名认证照样通过。
        // 凭证疑似过期时（登录态校验失败过）自动降级匿名 —— 弹幕照看，不再死循环。
        const uid = this.bili.credentialExpired ? 0 : (Number(this.bili.credential.dedeuserid) || 0)
        ws.send(packet(7, {
          uid,
          roomid: this.roomId,
          protover: 3,
          platform: 'web',
          clientver: '1.14.0',
          type: 2,
          key: info.token,
          buvid: this.bili.jar.buvid3 || this.bili.credential.buvid3 || '',
        }))
        if (this.bili.credentialExpired) this.log('凭证已过期：降级为匿名弹幕流（可看，不能发言）。请重新扫码登录恢复发言。')
      } catch (e) { this.lastError = String(e?.message ?? e) }
    }
    ws.onmessage = async (ev) => {
      try {
        const chunk = typeof ev.data === 'string' ? Buffer.from(ev.data, 'utf8')
          : (ev.data instanceof ArrayBuffer ? Buffer.from(ev.data) : Buffer.from(await ev.data.arrayBuffer()))
        for (const f of reader.push(chunk)) {
          this.stats.packets++
          if (f.op === 3) { try { this.popularity = f.body.length >= 4 ? f.body.readUInt32BE(0) : 0 } catch { /* skip */ } continue }
          if (f.op === 8) {
            verified = true
            this.verified = true
            this._retry = 0
            clearTimeout(guard)
            clearTimers()
            this._hb = setInterval(() => { try { ws.send(packet(2, '[object Object]')) } catch { /* closing */ } }, HEARTBEAT_MS)
            this._whb = setInterval(() => {
              const hb = Buffer.from(`60|${this.roomId}|1|0`, 'utf8').toString('base64')
              this.bili.api('https://live-trace.bilibili.com/xlive/rdata-interface/v1/heartbeat/webHeartBeat?pf=web&hb=' + encodeURIComponent(hb)).catch(() => { /* 不致命 */ })
            }, WEB_HEARTBEAT_MS)
            this._settleStart()
            continue
          }
          if (f.op === 5) {
            let j = null
            try { j = JSON.parse(f.body.toString('utf8')) } catch {
              try { j = JSON.parse(zlib.inflateSync(f.body).toString('utf8')) } catch { /* 坏包，跳过 */ }
            }
            if (!j || !j.cmd) continue
            const cmd = String(j.cmd).split(':')[0]
            this.cmdCounts[cmd] = (this.cmdCounts[cmd] || 0) + 1
            this.stats.events++
            try { this.onEvent(cmd, j) } catch (e) { this.log('事件处理出错：' + String(e?.message ?? e)) }
          }
        }
      } catch (e) { this.log('收包解析出错：' + String(e?.message ?? e)) }
    }
    ws.onerror = () => { this.lastError = 'ws error' }
    ws.onclose = (e) => {
      if (closed) return
      closed = true
      clearTimeout(guard)
      clearTimers()
      this.ws = null
      if (this.stopped) return this._settleStart(new Error('stopped'))
      this.lastError = 'closed ' + e.code
      if (!verified) return this._openNextHost() // 这个 host 不行，换下一个
      this.onClose('closed')
      if (this.keepAlive) this._scheduleReconnect()
    }
  }

  stop() {
    this.stopped = true
    clearTimeout(this._rt)
    this._rt = null
    clearInterval(this._hb)
    clearInterval(this._whb)
    try { this.ws?.close() } catch { /* gone */ }
    this.ws = null
    this._settleStart(new Error('stopped'))
  }
}

export { parseDanmaku }
