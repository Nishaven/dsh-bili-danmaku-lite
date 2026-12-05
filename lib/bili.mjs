/**
 * lib/bili.mjs —— B站直播 API 客户端（纯 Node，无 Python）
 * ============================================================================
 * 这里把 dsh-bili-danmaku-lite 用 Python `bilibili-api-python` 干的事，用 Node 原生
 * fetch + WebSocket + zlib 重写了一遍。关键协议（本机实测通过）：
 *   · 匿名 getDanmuInfo / getInfoByRoom 会被风控拦成 -352 —— 必须 WBI 签名。
 *   · WBI mixin key 从 nav（未登录也有）的 wbi_img 推导 + 固定置换表 OE。
 *   · 弹幕流：wss://{host}/sub?protover=3&platform=web&type=2，认证包 op=7 用 **key** 字段
 *     （不是 token；写成 token 会 1006 直接被踢），心跳 op=2 每 30s，body 是 "[object Object]"。
 *   · 收包：大端头 (len,16,ver,op,seq)，ver=3 是 brotli 内嵌多包，ver=2 gzip（少见），
 *     ver=1 单包 JSON；op=5 才是业务事件。
 *   · 发弹幕：POST /msg/send，需要真实 room_id（先 getRoomPlayInfo 解析）+ SESSDATA +
 *     bili_jct（csrf 双写），这个端点 **不** 做 WBI。
 * ============================================================================
 */
import zlib from 'node:zlib'
import crypto from 'node:crypto'

const LIVE_API = 'https://api.live.bilibili.com'
const BILI_API = 'https://api.bilibili.com'
// 桌面 WebView / Chrome 系 UA：过风控比裸 Node UA 稳
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Edg/131.0.0.0'

// WBI 固定置换表（64 项）—— 取前 32 位组成 mixin key
const OE = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52]

/* ────────────────────────── 凭证 ────────────────────────── */

export class BiliLive {
  /**
   * @param {{credential?:{sessdata?:string,bili_jct?:string,buvid3?:string,buvid4?:string,dedeuserid?:string}, log?:Function}} opts
   */
  constructor(opts = {}) {
    this.log = opts.log || (() => {})
    this.credential = opts.credential || {}
    this.jar = {}
    if (this.credential.buvid3) this.jar.buvid3 = this.credential.buvid3
    if (this.credential.buvid4) this.jar.buvid4 = this.credential.buvid4
    this._mixin = null
    this._mixinAt = 0
    this._spiAt = 0
    // 凭证过期标记：由 ensureBili 的登录态校验置位；feed 用它决定 WS 认证 uid 用 0 还是真实值
    this.credentialExpired = false
    this._loginCheckedAt = 0
  }

  cookieHeader() {
    const c = { ...this.jar }
    // 登录凭证只从本机文件读，落进 Cookie 头
    if (this.credential.sessdata) c.SESSDATA = this.credential.sessdata
    if (this.credential.bili_jct) c.bili_jct = this.credential.bili_jct
    if (this.credential.dedeuserid) c.DedeUserID = this.credential.dedeuserid
    c.b_nut = c.b_nut || String(Math.floor(Date.now() / 1000))
    return Object.entries(c).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join('; ')
  }

  _absorbCookies(res) {
    let list = []
    try { list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [] } catch { /* 拿不到就算了 */ }
    if (!list.length) {
      const raw = res.headers.get('set-cookie')
      if (raw) list = [raw]
    }
    for (const item of list) {
      const m = String(item).match(/^([^=]+)=([^;]*)/)
      if (m && m[2] && /^(buvid3|buvid4|b_nut|sid|fingerprint)$/.test(m[1])) this.jar[m[1]] = m[2]
    }
  }

  /** 统一请求：自动带 UA/Referer/Cookie，返回解析后的 JSON（失败也返回对象） */
  async api(url, { method = 'GET', body, headers = {}, raw = false } = {}) {
    const res = await fetch(url, {
      method,
      headers: {
        'user-agent': UA,
        referer: 'https://live.bilibili.com/',
        origin: 'https://live.bilibili.com',
        cookie: this.cookieHeader(),
        ...headers,
      },
      body,
    })
    this._absorbCookies(res)
    if (raw) return res
    const text = await res.text()
    try { return JSON.parse(text) } catch { return { code: -1, message: `HTTP ${res.status} 非 JSON`, __raw: text.slice(0, 160) } }
  }

  /** 首页 + spi：给匿名请求攒够指纹 cookie（buvid3/4） */
  async bootstrap() {
    try {
      await this.api('https://live.bilibili.com/')
      if (!this.jar.buvid3 || Date.now() - this._spiAt > 30 * 60 * 1000) {
        const spi = await this.api(BILI_API + '/x/frontend/finger/spi')
        if (spi?.data?.b_3) { this.jar.buvid3 = spi.data.b_3; this.credential.buvid3 = spi.data.b_3 }
        if (spi?.data?.b_4) { this.jar.buvid4 = spi.data.b_4; this.credential.buvid4 = spi.data.b_4 }
        this._spiAt = Date.now()
      }
    } catch (e) { this.log('bootstrap 失败（不致命）：' + String(e?.message ?? e)) }
  }

  /* ────────────────────────── WBI 签名 ────────────────────────── */

  /** 取 mixin key（未登录也能拿；缓存 30 分钟） */
  async mixinKey() {
    if (this._mixin && Date.now() - this._mixinAt < 30 * 60 * 1000) return this._mixin
    const nav = await this.api(BILI_API + '/x/web-interface/nav')
    const img = String(nav?.data?.wbi_img?.img_url || '').split('/').pop().split('.')[0]
    const sub = String(nav?.data?.wbi_img?.sub_url || '').split('/').pop().split('.')[0]
    const raw = img + sub
    if (!raw || raw.length < 64) throw new Error('拿不到 WBI 密钥材料（nav 异常，code=' + nav?.code + '）')
    const key = OE.map((i) => (raw[i] ?? '')).join('').slice(0, 32)
    this._mixin = key
    this._mixinAt = Date.now()
    return key
  }

  /** 给参数加 wts + w_rid，返回完整 query string */
  async wbiQuery(params) {
    const mixin = await this.mixinKey()
    const q = { web_location: 1550101, ...params, wts: Math.floor(Date.now() / 1000) }
    const clean = {}
    for (const [k, v] of Object.entries(q)) clean[k] = String(v).replace(/[!'()*]/g, '')
    const qs = Object.keys(clean).sort().map((k) => k + '=' + encodeURIComponent(clean[k])).join('&')
    const w_rid = crypto.createHash('md5').update(qs + mixin, 'utf8').digest('hex')
    return qs + '&w_rid=' + w_rid
  }

  /* ────────────────────────── 房间解析 ────────────────────────── */

  /** UID → room_id（未开通直播间会抛错） */
  async roomIdOfUid(uid) {
    const r = await this.api(`${LIVE_API}/room/v1/Room/getRoomInfoOld?mid=${uid}`)
    const rid = Number(r?.data?.roomid || r?.data?.room_id || 0)
    if (!rid) throw new Error(`UID ${uid} 没有开通直播间（code=${r?.code}）`)
    return rid
  }

  /** UP 主昵称 → UID（WBI 搜索；命中不唯一会抛错列出候选） */
  async uidOfName(name) {
    const qs = await this.wbiQuery({ search_type: 'bili_user', keyword: name, page: 1, page_size: 20 })
    const r = await this.api(`${BILI_API}/x/web-interface/wbi/search/type?${qs}`, { referer: 'https://search.bilibili.com/' })
    const users = Array.isArray(r?.data?.result) ? r.data.result : []
    if (!users.length) throw new Error(`B站上没搜到叫「${name}」的 UP 主`)
    const norm = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').toLowerCase()
    const want = norm(name)
    const exact = users.filter((u) => norm(u.uname) === want)
    if (exact.length === 1) return Number(exact[0].mid)
    if (exact.length > 1) {
      const listing = exact.slice(0, 8).map((u) => `${u.uname}(uid ${u.mid})`).join('、')
      throw new Error(`「${name}」对得上不只一个 UP 主：${listing} —— 说清楚是哪一位，或直接给 UID`)
    }
    const partial = users.filter((u) => norm(u.uname).includes(want))
    if (partial.length === 1) return Number(partial[0].mid)
    const listing = (partial.length ? partial : users).slice(0, 8).map((u) => `${u.uname}(uid ${u.mid})`).join('、')
    throw new Error(`「${name}」对得上不只一个 UP 主：${listing} —— 说清楚是哪一位，或直接给 UID`)
  }

  /**
   * 房间标识（房间号 / 短号 / uid: / 昵称 / ≥9 位当 UID）→ 真实 room_id。
   * 规则对齐参考插件：纯数字 <9 位当房间号；≥9 位当 UID；其余当昵称。
   */
  async resolveRoom(raw, fallbackRoom = 0) {
    if (typeof raw === 'boolean') throw new Error('room_id 不能是布尔值')
    let s = String(raw ?? '').trim().replace(/^@/, '')
    if (!s) {
      if (fallbackRoom) s = String(fallbackRoom)
      else throw new Error('请给直播间号 / UP主昵称 / UID（也可以设 DSH_BILI_LIVE_DEFAULT_ROOM）')
    }
    if (/^uid[:=]/i.test(s)) return this.roomIdOfUid(Number(s.replace(/^uid[:=]/i, '')))
    if (/^\d+$/.test(s)) {
      if (s.length >= 9) return this.roomIdOfUid(Number(s))
      return Number(s)
    }
    return this.roomIdOfUid(await this.uidOfName(s))
  }

  /** display/真实 room_id → 真实 room_id（发送前需要真号） */
  async realRoomId(roomId) {
    const r = await this.api(`${LIVE_API}/xlive/web-room/v1/index/getRoomPlayInfo?room_id=${roomId}`)
    if (r?.code !== 0) throw new Error(`房间 ${roomId} 查不到（code=${r?.code} ${r?.message || r?.msg || ''}）`)
    return Number(r?.data?.room_id || roomId)
  }

  /* ────────────────────────── 房间信息 / 历史 ────────────────────────── */

  /** 主播昵称（get_info 不带名字时兜底；匿名可用） */
  async anchorName(uid) {
    if (!uid) return ''
    try {
      const r = await this.api(`${LIVE_API}/live_user/v1/Master/info?uid=${uid}`)
      return String(r?.data?.info?.uname || '')
    } catch { return '' }
  }

  async roomInfo(roomId) {
    const qs = await this.wbiQuery({ room_id: roomId })
    const r = await this.api(`${LIVE_API}/xlive/web-room/v1/index/getInfoByRoom?${qs}`)
    if (r?.code !== 0) {
      // 退到 get_info（弱一些，但匿名可用）
      const alt = await this.api(`${LIVE_API}/room/v1/Room/get_info?room_id=${roomId}`)
      if (alt?.code === 0 && alt.data) {
        const d = alt.data
        return {
          room_id: d.room_id, short_id: d.short_id, title: d.title,
          live_status: d.live_status, live: d.live_status === 1,
          area: `${d.parent_area_name || ''}/${d.area_name || ''}`.replace(/^\//, ''),
          online: d.online, attention: d.attention, uid: d.uid, description: String(d.description || '').slice(0, 160),
          anchor: { uid: d.uid, uname: await this.anchorName(d.uid) }, _fallback: 'get_info',
        }
      }
      throw new Error(`房间信息读取失败（code=${r?.code} ${r?.message || ''}）`)
    }
    const ri = r.data.room_info || {}
    const ai = r.data.anchor_info?.base_info || {}
    const uname = ai.uname || (ai.uid ?? ri.uid ? await this.anchorName(ai.uid ?? ri.uid) : '')
    return {
      room_id: ri.room_id, short_id: ri.short_id, title: ri.title,
      live_status: ri.live_status, live: ri.live_status === 1,
      area: `${ri.parent_area_name || ''}/${ri.area_name || ''}`.replace(/^\//, ''),
      online: ri.online, attention: ri.attention, uid: ri.uid,
      description: String(ri.description || '').slice(0, 160),
      anchor: { uid: ai.uid ?? ri.uid, uname: uname || '' },
    }
  }

  /** 最近弹幕历史（Room 区 + 列表区） */
  async history(roomId, size = 10) {
    const n = Math.max(1, Math.min(20, Number(size) || 10))
    const r = await this.api(`${LIVE_API}/xlive/web-room/v1/dM/gethistory?roomid=${roomId}&page=1&pagesize=${n}`)
    if (r?.code !== 0) throw new Error(`历史弹幕读取失败（code=${r?.code}）`)
    const rows = [...(r.data?.room || []), ...(r.data?.list || [])]
    return rows.slice(0, n).map((x) => ({ uname: x.nickname, uid: x.uid, text: x.text, timeline: x.timeline }))
  }

  /* ────────────────────────── WS 地址 + 发送 ────────────────────────── */

  async danmuInfo(realRoomId) {
    const qs = await this.wbiQuery({ id: realRoomId, type: 0 })
    const r = await this.api(`${LIVE_API}/xlive/web-room/v1/index/getDanmuInfo?${qs}`)
    if (r?.code !== 0) throw new Error(`弹幕服务地址获取失败（code=${r?.code}——多半是风控，稍后再试或补全凭证）`)
    return { token: r.data.token, hostList: r.data.host_list || [] }
  }

  /**
   * 发一条弹幕（真实 HTTP）。返回 B站原始 data；调用方负责节流/放行。
   * 参考：bilibili-api 17.2.0 的 /msg/send 字段，无 WBI。
   */
  async sendDanmaku({ realRoomId, text, color = 16777215, fontsize = 25 }) {
    if (!this.credential.sessdata || !this.credential.bili_jct) {
      const err = new Error('发弹幕需要 B站 登录凭证：把 sessdata / bili_jct 写进 bili_credential.json（只读功能不需要）')
      err.code = 'no_credential'
      throw err
    }
    const form = new URLSearchParams({
      mode: '1', msg: String(text), roomid: String(realRoomId), bubble: '0',
      rnd: String(Math.floor(Date.now() / 1000)), color: String(color), fontsize: String(fontsize),
      csrf: this.credential.bili_jct, csrf_token: this.credential.bili_jct,
    })
    // ⚠️ /msg/send 在 api.live.bilibili.com 上（api.bilibili.com 会 404）；
    //    这个端点不 WBI，csrf 双写（csrf + csrf_token）。
    const r = await this.api(`${LIVE_API}/msg/send`, {
      method: 'POST',
      body: form.toString(),
      headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', referer: 'https://live.bilibili.com/' },
    })
    if (r?.code !== 0) {
      const err = new Error(`发送失败（code=${r?.code} ${r?.message || r?.msg || ''}）`)
      err.code = r?.code
      err.data = r?.data
      throw err
    }
    return r.data || {}
  }

  /** 听觉用：拿音频流地址（优先 HTTP-FLV）。无凭证也试匿名。 */
  async streamUrl(realRoomId) {
    const r = await this.api(`${LIVE_API}/xlive/web-room/v2/index/getRoomPlayInfo?room_id=${realRoomId}&protocol=0,1&format=0,1,2&codec=0,1&qn=10000&platform=web&ptype=8`)
    if (r?.code !== 0) throw new Error(`B站 播放信息接口报错：code=${r?.code} ${r?.message || ''}`)
    const streams = r?.data?.playurl_info?.playurl?.stream || []
    streams.sort((a, b) => (a.protocol_name === 'http_stream' ? -1 : 0) - (b.protocol_name === 'http_stream' ? -1 : 0))
    for (const s of streams) {
      for (const f of (s.format || [])) {
        for (const c of (f.codec || [])) {
          const base = String(c.base_url || '')
          if (!base.startsWith('/') || base.startsWith('//')) continue
          for (const u of (c.url_info || []).slice().reverse()) {
            const host = String(u.host || '')
            let parsed
            try { parsed = new URL(host) } catch { continue }
            if (parsed.username || parsed.password || parsed.search || parsed.hash) continue
            if (parsed.pathname !== '/' && parsed.pathname !== '') continue
            let cand = host.replace(/\/$/, '') + base
            const extra = String(u.extra || '')
            if (extra) cand += (cand.includes('?') ? '&' : '?') + extra.replace(/^\?/, '')
            if (/[\s\u0000-\u001f]/.test(cand)) continue
            return cand
          }
        }
      }
    }
    throw new Error('没拿到播放流（房间没开播，或者这个房间需要登录）')
  }

  /** 是否登录（nav.isLogin）。缓存 10 分钟 —— 每 5 秒的 tick 不该每次都打 nav。
   *  副作用：检出 sessdata 失效时置 credentialExpired，feed 侧自动降级匿名认证。 */
  async isLogin() {
    const fresh = Date.now() - this._loginCheckedAt < 10 * 60 * 1000
    if (fresh && this._loginCached !== undefined) return this._loginCached
    const r = await this.api(BILI_API + '/x/web-interface/nav')
    const ok = Boolean(r?.data?.isLogin)
    this._loginCached = ok
    this._loginCheckedAt = Date.now()
    this.credentialExpired = !ok && Boolean(this.credential.sessdata)
    if (this.credentialExpired) this.log('登录态已失效：凭证过期，弹幕流将降级为匿名（只读）。重新扫码登录可恢复。')
    return ok
  }
}

/* ────────────────────────── 弹幕流 WS 协议 ────────────────────────── */

/** 打包：大端头 (len,16,ver,op,seq=1) + body */
export function packet(op, payload, ver = 1) {
  const body = Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
  const head = Buffer.alloc(16)
  head.writeUInt32BE(16 + body.length, 0)
  head.writeUInt16BE(16, 4)
  head.writeUInt16BE(ver, 6)
  head.writeUInt32BE(op, 8)
  head.writeUInt32BE(1, 12)
  return Buffer.concat([head, body])
}

/** 拆包：ver3 brotli 解压后再按头切多个子包；ver2 gzip；返回 {op,body}[] */
export function unpack(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf)
  const frames = []
  let off = 0
  while (off + 16 <= b.length) {
    const len = b.readUInt32BE(off)
    const ver = b.readUInt16BE(off + 6)
    const op = b.readUInt32BE(off + 8)
    if (len < 16 || off + len > b.length) break // 半个包：留给下一次
    let body = b.subarray(off + 16, off + len)
    if (ver === 2) { try { body = zlib.inflateSync(body) } catch { /* 原样 */ } }
    else if (ver === 3) { try { body = zlib.brotliDecompressSync(body) } catch { /* 原样 */ } }
    if (ver === 3) {
      // 内嵌多包：递归再切一层
      frames.push(...unpack(body).frames)
    } else {
      frames.push({ ver, op, body })
    }
    off += len
  }
  return { frames, rest: b.subarray(off) }
}

/**
 * 跨 WebSocket 消息的粘包/拆包读取器 —— 必须缓存半个包，否则会丢弹幕
 * （实测一帧里塞十几个包、也会把一个包切到两条消息里）。
 */
export class FrameReader {
  constructor() { this.buf = Buffer.alloc(0) }
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk)
    const { frames, rest } = unpack(this.buf)
    this.buf = Buffer.from(rest)
    if (this.buf.length > 8 * 1024 * 1024) this.buf = Buffer.alloc(0) // 失控保护
    return frames
  }
}

/** op=5 的 JSON → 归一化的事件对象（cmd 去掉 :后缀） */
export function decodeEvent(body) {
  try {
    const j = JSON.parse(body.toString('utf8'))
    const cmd = String(j.cmd || '').split(':')[0]
    return { cmd, data: j }
  } catch { return null }
}

/** DANMU_MSG.info → { uid, uname, text, time, medal, atSelf } */
export function parseDanmaku(info, selfName = '') {
  const arr = Array.isArray(info) ? info : []
  const meta = arr[0] || []
  const user = arr[2] || []
  const medal = arr[12] && arr[12].medal_name ? { name: arr[12].medal_name, level: arr[12].medal_level } : null
  const text = String(arr[1] ?? '')
  return {
    uid: user[0], uname: String(user[1] ?? ''), text,
    ts: Number(arr[4]) || Math.floor(Date.now() / 1000),
    color: Number(meta[3]?.[0] ?? arr[3]?.[0]) || undefined,
    dmType: arr[9]?.[1],
    medal,
    atSelf: selfName ? text.includes(selfName) : false,
  }
}
