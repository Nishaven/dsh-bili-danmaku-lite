/**
 * lib/enter.mjs —— 进场事件解码（B站 已换成 protobuf 负载）
 * ============================================================================
 * 本机实测（2026-12-01，热门房间连续监听）：
 *   · 旧版 INTERACT_WORD 已经不再下发（4 个大房间 175 条进场事件里 legacy=0），
 *     现在只有 INTERACT_WORD_V2，负载是 { dmscore, pb:<base64 protobuf> }。
 *   · 直接读 data.data.msg_type / uid / uname 会全是 undefined ——
 *     插件此前的进场统计因此是坏的（follow 永远 0）。
 *   · pb 解开后的顶层字段（用 live_user/Master/info 反查 uid 逐一验证过）：
 *       1 = uid        （反查昵称与字段 2 完全一致 ✅）
 *       2 = 昵称        （如 "van人迷fan哥哥"）
 *       5 = 1（事件类型，值恒为 1，不能用来区分进场/关注）
 *       6 = room_id
 *       7 = 秒级时间戳  8 = 毫秒级时间戳
 *       9 = 粉丝牌消息（存在即「戴牌子」，内含 2=牌子等级 3=牌子名 10=主播 mid）
 *      15 = 雪花 id     22 = 展示用打包消息
 *   · ⚠️ 没有任何「新人」标识：字段 5 恒为 1，字段 4/12/19/23/24 在有牌/无牌样本里
 *     结构一致。162 条有牌 / 13 条无牌 —— 无牌只代表「没戴粉丝勋章」，不等于新号。
 *     所以「新人」只能由插件自己记账：本机首次见到的 uid。
 * ============================================================================
 */

function readVarint(buf, pos) {
  let v = 0n, shift = 0n
  while (pos.i < buf.length) {
    const b = buf[pos.i++]
    v |= BigInt(b & 0x7f) << shift
    if (!(b & 0x80)) return v
    shift += 7n
    if (shift > 70n) throw new Error('varint 过长')
  }
  throw new Error('varint 截断')
}

/** 解一层 protobuf，返回 Map<fieldNo, {wire, value?, bytes?}> */
export function pbFields(buf, limit = 64) {
  const out = new Map()
  const pos = { i: 0 }
  let guard = 0
  while (pos.i < buf.length && guard++ < limit) {
    const start = pos.i
    const tag = readVarint(buf, pos)
    const field = Number(tag >> 3n)
    const wire = Number(tag & 7n)
    if (wire === 0) {
      const v = readVarint(buf, pos)
      out.set(field, { wire: 'v', value: v < 2n ** 53n ? Number(v) : v.toString() })
    } else if (wire === 5) {
      if (pos.i + 4 > buf.length) break
      out.set(field, { wire: 'i32', value: buf.readUInt32LE(pos.i) }); pos.i += 4
    } else if (wire === 1) {
      if (pos.i + 8 > buf.length) break
      out.set(field, { wire: 'i64', value: Number(buf.readBigUInt64LE(pos.i)) }); pos.i += 8
    } else if (wire === 2) {
      const len = Number(readVarint(buf, pos))
      if (len < 0 || pos.i + len > buf.length) break
      out.set(field, { wire: 'b', bytes: buf.subarray(pos.i, pos.i + len) })
      pos.i += len
    } else break
    if (pos.i <= start) break
  }
  return out
}

const asText = (bytes) => {
  try {
    const s = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    // eslint-disable-next-line no-control-regex
    return /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s) ? '' : s
  } catch { return '' }
}

/** INTERACT_WORD_V2 → { uid, uname, roomId, ts, medal }；不是进场类事件返回 null */
export function parseEnterV2(data) {
  const pb = data?.data?.pb ?? data?.pb
  if (!pb) return null
  let f
  try { f = pbFields(Buffer.from(String(pb), 'base64')) } catch { return null }
  const uid = f.get(1)?.value
  const unameBytes = f.get(2)?.bytes
  if (uid === undefined && !unameBytes) return null
  const medal = f.has(9) ? (() => {
    try {
      const m = pbFields(f.get(9).bytes, 24)
      return { level: m.get(2)?.value ?? null, name: m.get(3)?.bytes ? asText(m.get(3).bytes) : '', anchorUid: m.get(10)?.value ?? null }
    } catch { return { level: null, name: '', anchorUid: null } }
  })() : null
  return {
    uid: String(uid ?? ''),
    uname: unameBytes ? asText(unameBytes) : '',
    roomId: f.get(6)?.value ?? null,
    ts: f.get(7)?.value ?? Math.floor(Date.now() / 1000),
    kind: f.get(5)?.value ?? 1,   // 实测恒为 1：区分不了进场/关注，别拿它当依据
    medal,
    hasMedal: !!medal,
  }
}

/**
 * 统一进场解析：优先新版 protobuf；万一 B站 回退到旧版 JSON 也能读。
 * 返回 { uid, uname, ts, hasMedal, medalLevel, medalName }
 */
export function parseEnter(cmd, data) {
  if (cmd === 'INTERACT_WORD_V2') {
    const e = parseEnterV2(data)
    if (!e) return null
    return { uid: e.uid, uname: e.uname, ts: e.ts, hasMedal: e.hasMedal, medalLevel: e.medal?.level ?? null, medalName: e.medal?.name ?? '', action: 'enter' }
  }
  if (cmd === 'INTERACT_WORD') {
    const d = data?.data || {}
    if (!d.uid && !d.uname) return null
    return {
      uid: String(d.uid || ''), uname: String(d.uname || ''), ts: Number(d.timestamp) || Math.floor(Date.now() / 1000),
      hasMedal: !!d.fans_medal?.medal_name, medalLevel: d.fans_medal?.medal_level ?? null, medalName: d.fans_medal?.medal_name || '',
      action: Number(d.msg_type) === 2 ? 'follow' : 'enter',
    }
  }
  return null
}

/**
 * 欢迎语模板：{A字段}+ID+{B字段}。两个模板共用同一渲染：
 *   新面孔 → W.template（欢迎{name}（ID:{uid}）进入直播间）
 *   老观众（账本里认得）→ W.veteranTemplate（…老战友进入直播间）
 * 空模板回落到默认；昵称太长时优先保住 ID（B站 弹幕 40 字上限）。
 */
export function renderWelcome(template, e, maxLen = 40) {
  const t = String(template || '欢迎{uid}进入直播间')
  const id = String(e?.uid || '')
  const name = String(e?.uname || '')
  const fill = (nm) => t.replace(/\{uid\}|\{id\}/g, id).replace(/\{name\}|\{uname\}/g, nm)
    // 未知占位符一律丢掉，别把 {xxx} 原样发到直播间
    .replace(/\{[^}]{0,20}\}/g, '').replace(/[ \t]{2,}/g, ' ').trim()
  let out = fill(name)
  // B站 弹幕上限 40 字：昵称太长会把后面的字（常常就是 ID）挤出句子。
  // 先按模板算出「非昵称部分」的长度，再决定昵称能占多少。
  const fixed = out.length - name.length
  if (out.length > maxLen && fixed < maxLen - 1) out = fill(name.slice(0, maxLen - fixed - 1) + '…')
  if (out.length > maxLen) out = out.slice(0, maxLen)
  return out
}
