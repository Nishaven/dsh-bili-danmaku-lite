import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pbFields, parseEnter, parseEnterV2, renderWelcome } from '../lib/enter.mjs'

/* 结构依据 2026-12-01 对热门直播间的实抓样本（字段映射已用 live_user/Master/info 反查验证：
   1=uid, 2=昵称, 5=类型, 6=房间, 7=秒级时间戳, 9=粉丝牌）。
   夹具一律用编码函数生成 + 合成值 —— 不手写字节（容易算错），也不含真实观众信息。 */

const varint = (n) => {
  let v = BigInt(n)
  const out = []
  do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b) } while (v)
  return Buffer.from(out)
}
const tag = (field, wire) => varint((field << 3) | wire)
const fV = (field, n) => Buffer.concat([tag(field, 0), varint(n)])
const fS = (field, s) => { const b = Buffer.from(String(s), 'utf8'); return Buffer.concat([tag(field, 2), varint(b.length), b]) }
const fM = (field, inner) => Buffer.concat([tag(field, 2), varint(inner.length), inner])

test('pbFields 能拆 varint / string / 嵌套消息', () => {
  const buf = Buffer.concat([fV(1, 150), fS(2, 'ab'), fM(3, fV(1, 7))])
  const f = pbFields(buf)
  assert.equal(f.get(1).value, 150)
  assert.equal(f.get(2).bytes.toString('utf8'), 'ab')
  assert.equal(pbFields(f.get(3).bytes).get(1).value, 7)
})

test('parseEnter 解新版 protobuf 进场事件（有粉丝牌）', () => {
  const medal = Buffer.concat([fV(1, 433351), fV(2, 31), fS(3, '大母鹅')])
  const buf = Buffer.concat([
    fV(1, 35283421), fS(2, '测试观众甲'), fV(5, 1), fV(6, 5050), fV(7, 1796127310), fM(9, medal),
  ])
  const e = parseEnter('INTERACT_WORD_V2', { data: { dmscore: 10, pb: buf.toString('base64') } })
  assert.equal(e.uid, '35283421')
  assert.equal(e.uname, '测试观众甲')
  assert.equal(e.hasMedal, true)
  assert.equal(e.medalLevel, 31)
  assert.equal(e.medalName, '大母鹅')
  assert.equal(e.action, 'enter')
  assert.equal(e.ts, 1796127310)
})

test('parseEnter 无粉丝牌（潜在新人）：hasMedal=false 且仍能拿到 uid', () => {
  const buf = Buffer.concat([fV(1, 131072), fS(2, '路人甲'), fV(5, 1)])
  const e = parseEnter('INTERACT_WORD_V2', { data: { pb: buf.toString('base64') } })
  assert.equal(e.uid, '131072')
  assert.equal(e.uname, '路人甲')
  assert.equal(e.hasMedal, false)
  assert.equal(e.medalName, '')
})

test('parseEnter 兼容旧版明文 JSON（万一 B站 回退）', () => {
  const e = parseEnter('INTERACT_WORD', { data: { msg_type: 2, uid: 999, uname: '老粉', timestamp: 1796000000, fans_medal: { medal_name: '牌', medal_level: 5 } } })
  assert.equal(e.uid, '999')
  assert.equal(e.action, 'follow')   // msg_type=2 → 关注
  assert.equal(e.hasMedal, true)
  assert.equal(e.medalLevel, 5)
  // msg_type=1 → 进场
  assert.equal(parseEnter('INTERACT_WORD', { data: { msg_type: 1, uid: 8, uname: 'x' } }).action, 'enter')
})

test('垃圾负载不炸、返回 null', () => {
  assert.equal(parseEnter('INTERACT_WORD_V2', { data: { pb: '!!!!not base64!!!!' } }), null)
  assert.equal(parseEnter('INTERACT_WORD_V2', {}), null)
  assert.equal(parseEnter('DANMU_MSG', {}), null)
  assert.equal(parseEnter('INTERACT_WORD', {}), null)
  // 截断的 protobuf
  assert.ok(parseEnter('INTERACT_WORD_V2', { data: { pb: Buffer.from([0x12, 0x7f, 0x41]).toString('base64') } }) === null
    || typeof parseEnter('INTERACT_WORD_V2', { data: { pb: Buffer.from([0x12, 0x7f, 0x41]).toString('base64') } }).uid === 'string')
})

/* ── 欢迎语模板：A字段 + ID + B字段 ── */

test('renderWelcome 支持 A字段+ID+B字段', () => {
  const e = { uid: '123456', uname: '小明' }
  assert.equal(renderWelcome('欢迎{uid}进入直播间', e), '欢迎123456进入直播间')
  assert.equal(renderWelcome('欢迎{name}（ID:{uid}）进入直播间', e), '欢迎小明（ID:123456）进入直播间')
  assert.equal(renderWelcome('{name} 来了', e), '小明 来了')
  assert.equal(renderWelcome('欢迎 {uid} ！', e), '欢迎 123456 ！')
  assert.equal(renderWelcome('{uid}', e), '123456')   // 只留 ID 也算合法
})

test('renderWelcome 未知占位符绝不外漏', () => {
  const out = renderWelcome('欢迎{uid}{level}{whatever}进来', { uid: '1', uname: 'x' })
  assert.ok(!out.includes('{'), out)
  assert.ok(!out.includes('}'), out)
})

test('renderWelcome 长昵称优先保住 ID（B站 40 字硬上限）', () => {
  const long = { uid: '189340647', uname: '这是一个非常非常非常非常长的观众昵称会挤掉后面的字' }
  const out = renderWelcome('欢迎{name}（ID:{uid}）进入直播间', long, 40)
  assert.ok(out.length <= 40, `长度 ${out.length}: ${out}`)
  assert.ok(out.includes('189340647'), 'ID 必须还在：' + out)
})

test('renderWelcome 空/异常输入不炸', () => {
  assert.ok(renderWelcome('', { uid: '7', uname: 'n' }).includes('7'))
  assert.ok(renderWelcome(null, { uid: '7' }).includes('7'))
  assert.equal(typeof renderWelcome('欢迎{uid}', {}), 'string')
})

/* ── 凭证过期降级（2026-12-05 线上事故回归）──
 * 实测：SESSDATA 过期后，WS 认证包带真实 uid 会被 B站 在 ~150ms 踢断（1006），
 * 而 uid=0 匿名认证通过。feed 必须在 credentialExpired 时用 uid=0。 */

test('isLogin 检出过期 → credentialExpired 置位（供 feed 降级）', async () => {
  const { BiliLive } = await import('../lib/bili.mjs')
  const b = new BiliLive({ credential: { sessdata: 'x'.repeat(40), dedeuserid: '123' }, log: () => {} })
  // mock api：nav 返回 isLogin=false
  b.api = async () => ({ code: 0, data: { isLogin: false } })
  assert.equal(await b.isLogin(), false)
  assert.equal(b.credentialExpired, true, '过期凭证必须置位')
  // 无凭证不置位
  const b2 = new BiliLive({ credential: {}, log: () => {} })
  b2.api = async () => ({ code: 0, data: { isLogin: false } })
  await b2.isLogin()
  assert.equal(b2.credentialExpired, false, '本来就匿名，不算降级')
  // 缓存：换一个新实例打 true，10 分钟内第二次调用不打网络
  const b3 = new BiliLive({ credential: {}, log: () => {} })
  let calls = 0
  b3.api = async () => { calls++; return { code: 0, data: { isLogin: true } } }
  await b3.isLogin(); await b3.isLogin()
  assert.equal(calls, 1, '登录态应缓存，tick 不该每次打 nav')
})
