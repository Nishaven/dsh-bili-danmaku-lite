/**
 * lib/login.mjs —— 内置网页扫码登录（B站 官方 passport 接口）
 * ============================================================================
 * 流程（本机实测过 generate/poll 两端）：
 *   1. GET  /x/passport-login/web/qrcode/generate  → { url, qrcode_key }
 *      ⚠️ 字段名是 **qrcode_key**（写成 qrid 拿不到）；generate 与 poll 必须带同一份
 *      buvid3/4 cookie，否则 poll 直接报「二维码已失效」。
 *   2. 二维码由**宿主端本地渲染**（vendor/qrcode-svg）—— 那个 url 里就含登录票据，
 *      把它发给任何第三方渲染服务 = 把账号交出去。绝不外传。
 *   3. GET  /x/passport-login/web/qrcode/poll?qrcode_key=…  每 2 秒
 *      data.code：86101 未扫码 / 86090 已扫码待确认 / 86038 已失效 / 0 成功
 *   4. 成功时从两处捞 cookie（B站 两条路都走过，都兼容）：
 *        a) data.url 的查询串（SESSDATA / bili_jct / DedeUserID / refresh_token）
 *        b) 响应头 Set-Cookie
 *      再顺手 GET 一次 data.url（不自动跳转，只收 Set-Cookie）补漏。
 *   5. nav 验明正身取 mid/uname → 交给 secrets 加密落盘。
 *
 * 安全：本模块产出的凭证只在内存里传给调用方；日志一律只记指纹/键名，不记值。
 * ============================================================================
 */
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { sanitize } from './secrets.mjs'

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36 Edg/125.0.0.0'
const PASSPORT = 'https://passport.bilibili.com/x/passport-login/web/qrcode'
const QR_TTL_SEC = 180

let QRCode = null
async function qrLib() {
  if (QRCode) return QRCode
  const p = join(dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'qrcode-svg', 'qrcode.js')
  // 这是个 CJS 模块（module.exports = QRCode），用动态 import 取 default
  const mod = await import(pathToFileURL(p).href)
  QRCode = mod.default || mod.QRCode || mod
  return QRCode
}

/** 本地渲染二维码 SVG（内容绝不外传） */
export async function qrSvg(text, px = 240) {
  try {
    const Q = await qrLib()
    const qr = new Q({
      content: String(text),
      padding: 4,
      width: px,
      height: px,
      color: '#111111',
      background: '#ffffff',
      ecl: 'M',
      join: true,            // 合并成单个 path，体积小、缩放清晰
      container: 'svg-viewbox',
      xmlDeclaration: false, // React 里用 innerHTML 插，不需要 XML 声明
      pretty: false,
    })
    const svg = typeof qr.svg === 'function' ? qr.svg() : String(qr.render?.({ pretty: false }) || '')
    if (!svg || !svg.includes('<svg')) throw new Error('渲染结果不是 SVG')
    return { ok: true, svg, size: px }
  } catch (e) {
    return { ok: false, error: '二维码本地渲染失败：' + String(e?.message ?? e) }
  }
}

const CODE_TEXT = {
  86101: '等待扫码',
  86090: '已扫码，请在手机上确认',
  86038: '二维码已失效',
  0: '登录成功',
}

/**
 * 一次扫码会话。宿主端持有 buvid cookie（generate/poll 必须同源）。
 * @param {{bili:import('./bili.mjs').BiliLive, log?:Function}} opts
 */
export class QrLogin {
  constructor({ bili, log = () => {} }) {
    this.bili = bili
    this.log = log
    this.qrcodeKey = ''
    this.createdAt = 0
    this.status = 'idle' // idle | waiting | scanned | confirmed | expired | error
    this.lastError = ''
    this.credential = null
    this.profile = null
    this.busy = false
  }

  get expired() { return this.createdAt && Date.now() - this.createdAt > QR_TTL_SEC * 1000 }

  _cookieHeader() {
    // 复用 BiliLive 已经攒好的 buvid3/4 —— 没有就先 bootstrap
    const jar = this.bili.jar || {}
    const parts = []
    if (jar.buvid3) parts.push('buvid3=' + jar.buvid3)
    if (jar.buvid4) parts.push('buvid4=' + jar.buvid4)
    if (jar.b_nut) parts.push('b_nut=' + jar.b_nut)
    return parts.join('; ')
  }

  async _fetch(url, extra = {}) {
    return fetch(url, {
      headers: {
        'user-agent': UA,
        referer: 'https://www.bilibili.com/',
        origin: 'https://www.bilibili.com',
        accept: 'application/json, text/plain, */*',
        cookie: this._cookieHeader(),
        ...extra,
      },
      redirect: 'manual',
    })
  }

  /** 起一张二维码；返回 { ok, svg, url, status } */
  async start() {
    this.credential = null
    this.profile = null
    this.lastError = ''
    if (!this.bili.jar?.buvid3) {
      try { await this.bili.bootstrap() } catch { /* 下面照样试 */ }
    }
    let j
    try {
      const r = await this._fetch(PASSPORT + '/generate?source=main-fe-header')
      const text = await r.text()
      try { j = JSON.parse(text) } catch {
        this.status = 'error'; this.lastError = '登录接口没返回 JSON（多半是被风控），稍后再试'
        return { ok: false, error: this.lastError }
      }
    } catch (e) {
      this.status = 'error'; this.lastError = String(e?.message ?? e)
      return { ok: false, error: this.lastError }
    }
    if (j?.code !== 0 || !j?.data?.qrcode_key) {
      this.status = 'error'; this.lastError = `generate 失败（code=${j?.code} ${j?.message || ''}）`
      return { ok: false, error: this.lastError }
    }
    this.qrcodeKey = j.data.qrcode_key
    this.url = j.data.url
    this.createdAt = Date.now()
    this.status = 'waiting'
    const img = await qrSvg(j.data.url)
    if (!img.ok) { this.status = 'error'; this.lastError = img.error; return { ok: false, error: img.error } }
    this.log('扫码登录：二维码已生成（本地渲染，票据未外传）')
    return { ok: true, svg: img.svg, status: this.status, status_text: CODE_TEXT[86101], expires_in: QR_TTL_SEC }
  }

  /** 轮询一次。status: waiting | scanned | confirmed | expired | error */
  async poll() {
    if (!this.qrcodeKey) return { ok: false, status: 'idle', error: '还没有二维码' }
    if (this.busy) return { ok: true, status: this.status, status_text: CODE_TEXT[this._code] || '', busy: true }
    if (this.status === 'confirmed') return this._result()
    if (this.expired) { this.status = 'expired'; return { ok: false, status: 'expired', error: '二维码超时，请重新生成' } }
    this.busy = true
    try {
      const r = await this._fetch(PASSPORT + '/poll?qrcode_key=' + encodeURIComponent(this.qrcodeKey) + '&source=main-fe-header')
      const j = await r.json().catch(() => ({}))
      const d = j?.data || {}
      const code = Number(d.code ?? j?.code ?? -1)
      this._code = code
      const cookies = this._harvestCookies(r, d)

      if (code === 86101) { this.status = 'waiting'; return { ok: true, status: 'waiting', status_text: CODE_TEXT[86101] } }
      if (code === 86090) { this.status = 'scanned'; return { ok: true, status: 'scanned', status_text: CODE_TEXT[86090] } }
      if (code === 86038) { this.status = 'expired'; return { ok: false, status: 'expired', error: '二维码已失效，请重新生成' } }
      if (code !== 0) {
        this.status = 'error'
        this.lastError = `poll code=${code} ${String(d.message || j?.message || '').slice(0, 80)}`
        return { ok: false, status: 'error', error: this.lastError }
      }

      // 成功：data.url 的查询串里也常有这几个值
      Object.assign(cookies, this._cookiesFromUrl(d.url))
      // 再跟一次回调（只收 Set-Cookie，不自动跳）。
      // d.url 来自接口响应 —— 只信 *.bilibili.com，别的域一律不跟（纵深防御，
      // 免得被篡改/异常的响应把一个带 buvid 的请求指向外部主机）。
      if (d.url && isBilibiliUrl(d.url)) {
        try {
          const rr = await this._fetch(d.url, { referer: 'https://account.bilibili.com/' })
          for (const [k, v] of this._readSetCookie(rr)) { if (!cookies[k]) cookies[k] = v }
        } catch { /* 拿不到就算了，前面已有 */ }
      } else if (d.url) {
        this.log('忽略非 bilibili 域的回调 URL：' + String(d.url).slice(0, 60))
      }

      const cred = sanitize({
        sessdata: cookies.SESSDATA || cookies.sessdata,
        bili_jct: cookies.bili_jct,
        dedeuserid: cookies.DedeUserID || cookies.dedeuserid,
        buvid3: cookies.buvid3 || this.bili.jar?.buvid3,
        buvid4: cookies.buvid4 || this.bili.jar?.buvid4,
        refresh_token: d.refresh_token || cookies.refresh_token,
      })
      if (!cred.sessdata || !cred.bili_jct) {
        this.status = 'error'
        this.lastError = '扫码成功但没拿到 SESSDATA / bili_jct（B站 这次只给了别域的票据）—— 重试一次，或用手动填凭证'
        this.log(this.lastError + '；收到键名：' + (Object.keys(cookies).join(',') || '无'))
        return { ok: false, status: 'error', error: this.lastError, got_keys: Object.keys(cookies) }
      }
      this.credential = cred
      this.status = 'confirmed'
      this.profile = await this._whoami(cred)
      this.log('扫码成功：uid=' + (this.profile.mid || cred.dedeuserid || '?') + ' uname=' + (this.profile.uname || '?')
        + '（凭证已就绪，将加密落盘）')
      return this._result()
    } catch (e) {
      this.status = 'error'; this.lastError = String(e?.message ?? e)
      return { ok: false, status: 'error', error: this.lastError }
    } finally {
      this.busy = false
    }
  }

  _result() {
    const c = this.credential || {}
    return {
      ok: Boolean(c.sessdata && c.bili_jct),
      status: this.status,
      status_text: CODE_TEXT[this._code] || this.status,
      credential: this.credential, // 调用方负责加密保存；本模块不落盘
      profile: this.profile,
      has: { sessdata: Boolean(c.sessdata), bili_jct: Boolean(c.bili_jct), buvid3: Boolean(c.buvid3), refresh_token: Boolean(c.refresh_token) },
    }
  }

  _readSetCookie(res) {
    const out = []
    let list = []
    try { list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [] } catch { /* 拿不到 */ }
    if (!list.length) { try { const raw = res.headers.get('set-cookie'); if (raw) list = [raw] } catch { /* 拿不到 */ } }
    for (const item of list) {
      const m = String(item).match(/^\s*([^=]+)=([^;]*)/)
      if (m && m[2]) out.push([m[1].trim(), m[2].trim()])
    }
    return out
  }

  _cookiesFromUrl(raw) { return cookiesFromUrl(raw) }

  _harvestCookies(res, data) {
    const got = pickLoginCookies(this._readSetCookie(res))
    // 有些版本把票据直接塞在 data 里
    for (const k of ['SESSDATA', 'bili_jct', 'DedeUserID', 'refresh_token']) {
      if (!got[k] && data && data[k]) got[k] = String(data[k])
    }
    return got
  }

  /** 用刚拿到的票据问一次 nav，确认是谁（失败不阻断） */
  async _whoami(cred) {
    try {
      const cookie = `SESSDATA=${cred.sessdata}; bili_jct=${cred.bili_jct}; DedeUserID=${cred.dedeuserid || ''}`
      const r = await fetch('https://api.bilibili.com/x/web-interface/nav', {
        headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/', cookie },
      })
      const j = await r.json().catch(() => ({}))
      return {
        mid: j?.data?.mid || Number(cred.dedeuserid) || 0,
        uname: j?.data?.uname || '',
        verified: Boolean(j?.data?.isLogin),
        vip: Boolean(j?.data?.vipStatus),
        face: j?.data?.face || '',
      }
    } catch { return { mid: Number(cred.dedeuserid) || 0, uname: '', verified: false } }
  }

  reset() {
    this.qrcodeKey = ''
    this.createdAt = 0
    this.status = 'idle'
    this.credential = null
    this.profile = null
    this._code = 0
    this.lastError = ''
  }
}

/** 从回调 URL 的查询串里捞登录票据（B站 两条投递路径之一）；纯函数，便于测试 */
/** 只允许 *.bilibili.com（防被篡改的响应把带 cookie 的请求指向外部主机） */
export function isBilibiliUrl(raw) {
  let u
  try { u = new URL(String(raw || '')) } catch { return false }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return false
  const host = String(u.hostname || '').toLowerCase()
  return host === 'bilibili.com' || host.endsWith('.bilibili.com')
}

export function cookiesFromUrl(raw) {
  const out = {}
  const s = String(raw || '')
  const qi = s.indexOf('?')
  if (qi < 0) return out
  try {
    for (const [k, v] of new URLSearchParams(s.slice(qi + 1))) {
      if (/^(SESSDATA|bili_jct|DedeUserID|buvid3|buvid4|refresh_token)$/i.test(k) && v) out[k] = v
    }
  } catch { /* 解析不了就算了 */ }
  return out
}

/** 只保留登录相关的 cookie 键名/值 */
export function pickLoginCookies(pairs) {
  const got = {}
  for (const [k, v] of (pairs || [])) {
    if (/^(SESSDATA|bili_jct|DedeUserID|buvid3|buvid4|refresh_token|sid)$/i.test(k) && v) got[k] = v
  }
  return got
}

export { QR_TTL_SEC, CODE_TEXT }
