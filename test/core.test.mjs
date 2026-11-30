import { test } from 'node:test'
import assert from 'node:assert/strict'
import { packet, unpack, parseDanmaku } from '../lib/bili.mjs'
import { normalizeAllowlist, formatAllowEntry, isAllowed, parseTarget } from '../lib/webhook.mjs'
import { Store, localTs, parseLocalTs } from '../lib/store.mjs'
import { analyze, loadDanmaku } from '../lib/highlights.mjs'
import { pcmToWav } from '../lib/asr.mjs'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import zlib from 'node:zlib'

/* ── 弹幕包协议 ── */

test('packet 头布局：len/16/ver/op/seq', () => {
  const p = packet(7, { a: 1 })
  assert.equal(p.readUInt32BE(0), p.length)
  assert.equal(p.readUInt16BE(4), 16)
  assert.equal(p.readUInt16BE(6), 1)
  assert.equal(p.readUInt32BE(8), 7)
  assert.equal(p.readUInt32BE(12), 1)
  assert.deepEqual(JSON.parse(p.subarray(16).toString('utf8')), { a: 1 })
})

test('unpack 单包', () => {
  const raw = packet(5, '{"cmd":"DANMU_MSG"}')
  const { frames, rest } = unpack(raw)
  assert.equal(rest.length, 0)
  assert.equal(frames.length, 1)
  assert.equal(frames[0].op, 5)
  assert.equal(JSON.parse(frames[0].body).cmd, 'DANMU_MSG')
})

test('unpack 粘包：两个 JSON 包拼一条消息', () => {
  const raw = Buffer.concat([packet(5, '{"cmd":"A"}'), packet(5, '{"cmd":"B"}')])
  const { frames, rest } = unpack(raw)
  assert.equal(frames.length, 2)
  assert.equal(rest.length, 0)
  assert.deepEqual(frames.map((f) => JSON.parse(f.body).cmd), ['A', 'B'])
})

test('unpack 半个包留在 rest（丢包防线）', () => {
  const a = packet(5, '{"cmd":"A"}')
  const b = packet(5, '{"cmd":"B"}')
  const cut = b.subarray(0, 20)
  const { frames, rest } = unpack(Buffer.concat([a, cut]))
  assert.equal(frames.length, 1)
  assert.ok(rest.length > 0)
  // 补上剩下的半个包 → 必须能拼回完整一条
  const r2 = unpack(Buffer.concat([rest, b.subarray(20)]))
  assert.equal(r2.frames.length, 1)
  assert.equal(JSON.parse(r2.frames[0].body).cmd, 'B')
})

test('unpack brotli 内嵌多包（ver=3）', () => {
  const inner = Buffer.concat([packet(5, '{"cmd":"X"}'), packet(3, Buffer.alloc(4))])
  const outer = Buffer.alloc(16)
  const body = zlib.brotliCompressSync(inner)
  outer.writeUInt32BE(16 + body.length, 0)
  outer.writeUInt16BE(16, 4)
  outer.writeUInt16BE(3, 6)
  outer.writeUInt32BE(3, 8)
  outer.writeUInt32BE(1, 12)
  const { frames } = unpack(Buffer.concat([outer, body]))
  const op5 = frames.filter((f) => f.op === 5)
  assert.equal(op5.length, 1)
  assert.equal(JSON.parse(op5[0].body).cmd, 'X')
})

/* ── 弹幕解析 ── */

test('parseDanmaku 取到昵称/内容/时间/点名', () => {
  const info = [[0, 1, 25, 16777215, 0, 0, 0, '', 0, 0, 0, '', null], '弹幕文本', [42, '观众甲', 0, 0, 0, 0.5], [25, 'room', ''], 1700000000]
  const d = parseDanmaku(info, '机器人')
  assert.equal(d.text, '弹幕文本')
  assert.equal(d.uname, '观众甲')
  assert.equal(d.uid, 42)
  assert.equal(d.ts, 1700000000)
  assert.equal(d.atSelf, false)
})

test('parseDanmaku 点名 + 粉丝牌', () => {
  const info = [[], '机器人 你好', [7, '某人'], [], 1700000001, 0, 0, '', 0, 0, 0, '', { medal_name: '舰长', medal_level: 10 }]
  const d = parseDanmaku(info, '机器人')
  assert.equal(d.atSelf, true)
  assert.deepEqual(d.medal, { name: '舰长', level: 10 })
})

/* ── webhook 白名单 ── */

test('parseTarget 拒绝非 http(s)/带密码/超长', () => {
  assert.equal(parseTarget('ftp://x.com/a'), null)
  assert.equal(parseTarget('https://u:p@x.com/a'), null)
  assert.equal(parseTarget('x.com/a'), null)
  assert.equal(parseTarget('https://x.com/' + 'a'.repeat(3000)), null)
  assert.deepEqual(parseTarget('https://x.com/wake'), { origin: 'https://x.com', path: '/wake', url: 'https://x.com/wake' })
})

test('webhook 源级/路径级放行', () => {
  const list = normalizeAllowlist(['https://bot.example.com', 'https://api.example.com/wake']).map(formatAllowEntry)
  assert.equal(isAllowed('https://bot.example.com/anything', list).ok, true)
  assert.equal(isAllowed('https://bot.example.com:443/anything', list).ok, true)
  assert.equal(isAllowed('https://api.example.com/wake', list).ok, true)
  assert.equal(isAllowed('https://api.example.com/other', list).ok, false)
  assert.equal(isAllowed('https://evil.example.com/', list).ok, false)
  assert.equal(isAllowed('https://x.com', []).ok, false) // 空名单 = 谁都不叫醒
})

/* ── 配置规范化 ── */

test('normalizeCfg 夹紧区间 + 丢非法 webhook', () => {
  const home = mkdtempSync(join(tmpdir(), 'bili-cfg-'))
  try {
    const s = new Store({ home })
    const c = s.normalizeCfg({
      botName: '一二三四五六七八九十甲乙丙丁戊己庚辛壬癸溢出', sendEnabled: 'yes',
      webhookAllowlist: ['https://ok.com', 'not-a-url', 'https://ok.com'],
      autoChat: { tickSec: 1, windowSec: 99999, minLines: 0, minGapSec: 1, perHour: 999, maxChars: 999 },
      audio: { device: 'bogus', window: 1, keep: 1 },
    })
    assert.equal(c.botName.length, 20)
    assert.equal(c.sendEnabled, true)
    assert.deepEqual(c.webhookAllowlist, ['https://ok.com'])
    assert.equal(c.autoChat.tickSec, 5)
    assert.equal(c.autoChat.windowSec, 900)
    assert.equal(c.autoChat.minLines, 2) // 0 → 回落到默认（与参考插件同语义）
    assert.equal(c.autoChat.minGapSec, 60)
    assert.equal(c.autoChat.perHour, 60)
    assert.equal(c.autoChat.maxChars, 40)
    assert.equal(c.audio.device, 'auto')
    assert.equal(c.audio.window, 5)
    assert.equal(c.audio.keep, 60)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('发送节流：60 秒内二次被拦', () => {
  const home = mkdtempSync(join(tmpdir(), 'bili-send-'))
  try {
    const s = new Store({ home })
    const room = 12345
    assert.equal(s.sendGuard(room).remaining, 0)
    s.recordSent(room, '第一句', 'id-1')
    const g = s.sendGuard(room)
    assert.ok(g.remaining > 59 && g.remaining <= 60)
    assert.equal(s.totalSentToRoom(room), 1)
    // 61 秒之后放行
    const later = s.sendGuard(room, Date.now() + 61_000)
    assert.equal(later.remaining, 0)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('放行名单：默认空名单全拒 + until_offline 下播收回', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bili-allow-'))
  try {
    const s = new Store({ home })
    const denied = await s.allowCheck(111, { live_status: 1 })
    assert.equal(denied.ok, false)
    assert.equal(denied.status, 'not_allowed')
    assert.match(denied.error, /不在放行名单里/)
    s.saveAllow({ enforce: true, rooms: { 111: { anchor: '甲', added_at: localTs(), until_offline: true } } })
    assert.equal((await s.allowCheck(111, { live_status: 1 })).ok, true)
    const reclaimed = await s.allowCheck(111, { live_status: 0 })
    assert.equal(reclaimed.ok, false)
    // 收回后落盘了
    assert.equal(Object.keys(s.loadAllow().rooms).length, 0)
    // enforce=false 全放行
    s.saveAllow({ enforce: false, rooms: {} })
    assert.equal((await s.allowCheck(999, { live_status: 0 })).ok, true)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('放行名单：expires_at 过期收回', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bili-exp-'))
  try {
    const s = new Store({ home })
    s.saveAllow({ enforce: true, rooms: { 222: { anchor: '乙', added_at: localTs(), expires_at: localTs(Date.now() - 1000) } } })
    const r = await s.allowCheck(222, { live_status: 1 })
    assert.equal(r.ok, false)
    assert.equal(Object.keys(s.loadAllow().rooms).length, 0)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('本地时间戳往返', () => {
  const t = Date.now()
  const back = parseLocalTs(localTs(new Date(t)))
  assert.ok(Math.abs(back - t) < 1000, `${back} vs ${t}`)
})

/* ── 高光 ── */

test('analyze：30 秒爆发命中密度规则', () => {
  const base = Date.parse('2026-11-27T10:00:00')
  const events = []
  // 基线：前 5 分钟每 30 秒 1 条（不同人）
  for (let i = 0; i < 10; i++) events.push({ t: base - 300_000 + i * 30_000, text: '平常聊天' + i, uid: 'u' + i, eligible: true })
  // 爆发：4 条 / 3 人 / 20 秒内
  events.push({ t: base, text: '好厉害啊', uid: 'a', eligible: true })
  events.push({ t: base + 4_000, text: '真的假的', uid: 'b', eligible: true })
  events.push({ t: base + 8_000, text: '太强了吧', uid: 'a', eligible: true })
  events.push({ t: base + 12_000, text: '这波可以', uid: 'c', eligible: true })
  const cands = analyze(events)
  assert.ok(cands.length >= 1, '应该算出候选')
  assert.match(cands[0].why, /30 秒里 4 条弹幕/)
  assert.equal(cands[0].id, 'H001')
  assert.ok(cands[0].date, '带北京时间日期')
})

test('analyze：过滤告别/问候/回填/机器人相关', () => {
  const home = mkdtempSync(join(tmpdir(), 'bili-hl-'))
  try {
    const file = join(home, 'danmaku.jsonl')
    const rows = [
      { ts: '2026-11-27 10:00:00', uid: '1', uname: 'a', text: '拜拜' },
      { ts: '2026-11-27 10:00:01', uid: '2', uname: 'b', text: '晚上好呀' },
      { ts: '2026-11-27 10:00:02', uid: '3', uname: 'c', text: '机器人在吗' },
      { ts: '2026-11-27 10:00:03', uid: '4', uname: 'd', text: '普通弹幕', src: 'history' },
      { ts: '2026-11-27 10:00:04', uid: '5', uname: 'e', text: '这条能留下' },
    ]
    writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8')
    const events = loadDanmaku(file, '机器人')
    const eligible = events.filter((e) => e.eligible)
    assert.equal(eligible.length, 1)
    assert.equal(eligible[0].text, '这条能留下')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('analyze：反应规则 3 人喝彩', () => {
  const base = Date.parse('2026-11-27T10:00:00')
  const events = [
    { t: base, text: '666', uid: 'a', eligible: true },
    { t: base + 5_000, text: '太牛了', uid: 'b', eligible: true },
    { t: base + 9_000, text: '帅', uid: 'c', eligible: true },
  ]
  const cands = analyze(events)
  assert.ok(cands.some((c) => /喝彩/.test(c.why)), '应命中喝彩反应')
})

/* ── 挂机管理器：autoTick 依赖的 alive 属性 ── */

test('RoomWatcher.alive 存在且随 stop 变化（否则自动陪聊永远空转）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'bili-w-'))
  try {
    const store = new Store({ home })
    store.ensureDirs()
    const dir = join(home, 'live-chat', '1')
    const { RoomWatcher } = await import('../lib/watcher.mjs')
    const w = new RoomWatcher({
      bili: { jar: {}, credential: {}, api: async () => ({ code: -1 }) },
      store, room: 1, dir,
      opts: { webhook: '', judgeSec: 10 },
      sendFn: async () => ({ ok: false }),
      log: () => {},
    })
    // 关键：这是 getter，不是只有 snapshot() 里才有 —— autoTick 读的是 w.alive
    assert.equal(w.alive, true, 'RoomWatcher 实例必须暴露 alive（autoTick 靠它筛房间）')
    await w.stop('test')
    assert.equal(w.alive, false, 'stop 之后必须变 false')
    assert.equal(w.snapshot().alive, false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

/* ── WAV 封装 ── */

test('pcmToWav 头部字段正确', () => {
  const pcm = Buffer.alloc(3200, 7)
  const wav = pcmToWav(pcm, 16000, 1)
  assert.equal(wav.length, 44 + pcm.length)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.toString('ascii', 12, 16), 'fmt ')
  assert.equal(wav.readUInt32LE(4), 36 + pcm.length)
  assert.equal(wav.readUInt16LE(20), 1)
  assert.equal(wav.readUInt32LE(24), 16000)
  assert.equal(wav.readUInt32LE(28), 32000)
  assert.equal(wav.toString('ascii', 36, 40), 'data')
  assert.equal(wav.readUInt32LE(40), pcm.length)
})
