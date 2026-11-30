/**
 * lib/highlights.mjs —— 高光时间点（离线算 + 脱敏索引 + 只读查询），纯 Node
 * ============================================================================
 * 规则照搬 dsh-bili-danmaku-lite 的 highlights_analyze.py（MIT）：
 *   · 爆发：30s 滑窗内 ≥4 条、≥3 个不同的人，且密度 ≥ 前 5 分钟 30s 均值的 2 倍（基线最低 1）
 *   · 反应：60s 内 ≥3 个不同的人同一种反应（喝彩 / 搞笑）
 *   · 点名剪辑：出现「这段必剪/切片/高光/记时间点」直接候选
 *   · 排除：回填(src=history)、告别、欢迎/复读、提到机器人本体的
 * 只读本机日志，不联网、不看画面。索引脱敏（不含本机路径与观众原文长句），模型查的是索引。
 * ============================================================================
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseLocalTs, localTs } from './store.mjs'

const INDEX_VERSION = 1
const DAY = 24 * 3600 * 1000

const RE_FAREWELL = /拜拜|再见|晚安|下播|下班|^8{2,}$|^bye|^baibai/i
const RE_GREET = /^(晚上好|中午好|早上好|下午好|早安|午安|嗨|你好|您好|哈喽|hello|hi|打卡)[呀啊喵哈！!~～。 ]*$/i
const BOT_WORDS = process.env.DSH_BILI_LIVE_BOT_WORDS

function botRe(selfName) {
  const name = String(selfName || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const extra = BOT_WORDS ? BOT_WORDS.split(',').map((s) => s.trim()).filter(Boolean) : []
  const alts = [name, ...extra.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), '机器人', 'api.?key', 'token', '插件'].filter(Boolean)
  return new RegExp(alts.join('|'), 'i')
}
const RE_CLIP = /这段.{0,5}(必剪|剪辑|切片|录下来)|高光|记.{0,2}时间点|这.{0,2}录下来/
const CHEER = /好杀|帅|牛|喝彩|强|漂亮|厉害|666|过了|过啦|打过|可以可以|哇|！！|!!/
const FUNNY = /哈哈|笑死|绷不住|乐了|好笑|草[！!]|卧槽|我去|什么鬼|逆天|离谱|抽象/

const norm = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/\s+/g, '').toLowerCase()
const cleanText = (s) => String(s || '').replace(/[A-Za-z]:[\\/][^\s]+/g, '[路径]').slice(0, 40)

/** 读 live-chat/<房间>/danmaku.jsonl → 事件序列（ms + 文本 + 人 + 是否回填） */
export function loadDanmaku(file, selfName) {
  if (!existsSync(file)) return []
  const deny = botRe(selfName)
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    let o
    try { o = JSON.parse(line) } catch { continue }
    const t = parseLocalTs(o.ts)
    if (Number.isNaN(t)) continue
    const text = String(o.text || '')
    const eligible = !o.src && text && !RE_FAREWELL.test(text.trim()) && !RE_GREET.test(text.trim()) && !deny.test(text)
    out.push({ t, text, uid: String(o.uid || o.uname || ''), eligible })
  }
  out.sort((a, b) => a.t - b.t)
  return out
}

export function loadTranscript(file) {
  if (!existsSync(file)) return []
  const out = []
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue
    try {
      const o = JSON.parse(line)
      const t = parseLocalTs(o.ts || o.end)
      if (!Number.isNaN(t) && o.text) out.push({ t, text: String(o.text), dur: Number(o.dur) || 0 })
    } catch { /* 半行 */ }
  }
  return out.sort((a, b) => a.t - b.t)
}

/** 核心：从弹幕序列算候选段 */
export function analyze(events, transcript = []) {
  const ev = events.filter((e) => e.eligible)
  const candidates = []
  const W = 30_000, BASE = 300_000
  for (let i = 0; i < ev.length; i++) {
    const start = ev[i].t, end = start + W
    const win = []
    for (let j = i; j < ev.length && ev[j].t < end; j++) win.push(ev[j])
    if (win.length < 4) continue
    const people = new Set(win.map((x) => x.uid)).size
    if (people < 3) continue
    let prevCount = 0, prevSlots = 0
    const baseStart = start - BASE
    for (const e of ev) { if (e.t >= baseStart && e.t < start) prevCount++; if (e.t >= baseStart) break }
    prevSlots = Math.max(1, Math.floor(BASE / W))
    const baseline = Math.max(1, prevCount / prevSlots)
    const ratio = win.length / baseline
    if (ratio < 2) continue
    const why = `30 秒里 ${win.length} 条弹幕，${people} 个不同的人在说，密度是平时的 ${ratio.toFixed(1)} 倍`
    candidates.push({ start, end: win[win.length - 1].t, msgs: win.length, people, why, score: win.length + people * 2 + Math.min(ratio, 8), kind: 'burst' })
  }
  // 反应族
  for (const [label, re] of [['喝彩/精彩操作', CHEER], ['搞笑/意外', FUNNY]]) {
    for (let i = 0; i < ev.length; i++) {
      const end = ev[i].t + 60_000
      const hit = []
      for (let j = i; j < ev.length && ev[j].t < end; j++) if (re.test(ev[j].text)) hit.push(ev[j])
      const users = new Set(hit.map((x) => x.uid)).size
      if (users < 3) continue
      candidates.push({ start: ev[i].t, end: hit[hit.length - 1].t, msgs: hit.length, people: users, why: `${label}：${users} 个人在 60 秒里反应（${hit.length} 条）`, score: hit.length * 2 + users * 3, kind: 'reaction' })
    }
  }
  // 点名剪辑
  for (const e of ev) {
    if (RE_CLIP.test(e.text)) candidates.push({ start: e.t, end: e.t + 30_000, msgs: 1, people: 1, why: '有人说要剪这一段：「' + cleanText(e.text) + '」', score: 12, kind: 'explicit' })
  }
  // 合并：先按分数贪心去掉重叠窗口（滑窗会产生几十个几乎同段的候选），再合并邻近的
  candidates.sort((a, b) => b.score - a.score)
  const kept = []
  for (const c of candidates) {
    const clash = kept.find((k) => c.start < k.end + 30_000 && k.start < c.end + 30_000)
    if (clash) continue
    kept.push(c)
  }
  kept.sort((a, b) => a.start - b.start)
  const merged = []
  for (const c of kept) {
    const last = merged[merged.length - 1]
    if (last && c.start - last.end <= 60_000 && (c.end - last.start) <= 240_000) {
      last.end = Math.max(last.end, c.end)
      last.score = Math.max(last.score, c.score)
      last.msgs = Math.max(last.msgs, c.msgs)
      last.people = Math.max(last.people, c.people)
      if (last.whyParts.length < 3 && !last.whyParts.includes(c.why)) last.whyParts.push(c.why)
      last.kinds = [...new Set([...(last.kinds || [last.kind]), c.kind])]
    } else {
      merged.push({ ...c, whyParts: [c.why], kinds: [c.kind] })
    }
  }
  for (const m of merged) m.why = m.whyParts.join('；')
  // 证据（含时间戳去重的转写）
  for (const m of merged) {
    const from = m.start - 45_000, to = m.end + 30_000
    const core = ev.filter((e) => e.t >= m.start && e.t <= m.end)
    m.evidence = ev.filter((e) => e.t >= from && e.t <= to).slice(0, 4)
      .map((e) => ({ time: hhmmss(e.t), text: cleanText(e.text), backfill: false }))
    const heard = transcript.filter((x) => x.t >= from && x.t <= to)
    const heardMerged = []
    for (const h of heard) {
      const prev = heardMerged[heardMerged.length - 1]
      if (prev && h.t - prev.t < 25_000 && (norm(prev.text) === norm(h.text) || (h.text.length >= 8 && similarity(prev.text, h.text) >= 0.72))) continue
      heardMerged.push(h)
    }
    m.heard = heardMerged.slice(0, 3).map((h) => ({ time: hhmmss(h.t), text: cleanText(h.text) }))
    const coreUsers = new Set(core.map((x) => x.uid)).size
    m.strength = coreUsers >= 4 && core.length >= 6 ? '较强文字反应' : '一般文字线索'
    m.review = { from: hhmmss(from), to: hhmmss(to) }
  }
  // 每个北京日历日 top5
  const byDay = new Map()
  for (const m of merged) {
    const d = bjDate(m.start)
    if (!byDay.has(d)) byDay.set(d, [])
    byDay.get(d).push(m)
  }
  const out = []
  for (const [date, list] of [...byDay.entries()].sort()) {
    list.sort((a, b) => b.score - a.score)
    for (const m of list.slice(0, 5)) {
      out.push({
        id: '', date, peak: hhmmss(m.start), window: `${hhmmss(m.start)}–${hhmmss(m.end)}`,
        strength: m.strength, why: m.why, score: Math.round(m.score * 100) / 100,
        kinds: m.kinds, evidence: m.evidence, heard: m.heard, review: m.review, _t: m.start,
      })
    }
  }
  out.sort((a, b) => a._t - b._t)
  out.forEach((c, i) => { c.id = 'H' + String(i + 1).padStart(3, '0') })
  for (const c of out) delete c._t
  return out
}

function similarity(a, b) {
  // 轻量相似度（不用完整 LCS）：共同前缀+长度差 + 2-gram Jaccard
  const A = bigrams(norm(a)), B = bigrams(norm(b))
  let inter = 0
  for (const g of A) if (B.has(g)) inter++
  return (2 * inter) / (A.size + B.size || 1)
}
function bigrams(s) {
  const out = new Set()
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2))
  return out
}

function bjDate(t) {
  return new Date(t + 8 * 3600_000).toISOString().slice(0, 10)
}
function hhmmss(t) {
  return new Date(t + 8 * 3600_000).toISOString().slice(11, 19)
}

/** 生成脱敏索引（模型查的就是这份） */
export function buildIndex({ home, room, selfName = '' }) {
  const dir = join(home, 'live-chat', String(room))
  const events = loadDanmaku(join(dir, 'danmaku.jsonl'), selfName)
  if (!events.length) return { ok: false, error: '这个房间还没有弹幕日志（先挂着听一会儿）' }
  const transcript = loadTranscript(join(dir, 'audio.jsonl'))
  const candidates = analyze(events, transcript).map((c) => ({
    id: c.id, date: c.date, peak: c.peak, window: c.window, strength: c.strength, why: c.why,
    score: c.score, evidence: (c.evidence || []).slice(0, 4), notes: (c.heard || []).slice(0, 2).map((h) => h.text.slice(0, 60)),
  }))
  const dates = [...new Set(candidates.map((c) => c.date))].sort()
  const index = {
    index_version: INDEX_VERSION, room_id: String(room), generated_at: localTs(), built_at: localTs(),
    source_digest: `danmaku.jsonl|${events.length}`,
    coverage: { from: dates[0] || '', to: dates[dates.length - 1] || '', dates },
    counts: { candidates: candidates.length },
    candidates,
  }
  const outDir = join(home, 'highlights', String(room))
  mkdirSync(outDir, { recursive: true })
  writeFileSync(join(outDir, 'index.json'), JSON.stringify(index, null, 2), 'utf8')
  return { ok: true, path: join(outDir, 'index.json'), candidates: candidates.length, coverage: index.coverage }
}

function normalizeDate(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  const m = s.match(/^(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})日?$/) || s.match(/^(\d{1,2})[-/月](\d{1,2})日?$/)
  if (!m) return s
  if (m.length === 4) return `${m[1]}-${String(m[2]).padStart(2, '0')}-${String(m[3]).padStart(2, '0')}`
  const y = new Date().getFullYear()
  return `${y}-${String(m[1]).padStart(2, '0')}-${String(m[2]).padStart(2, '0')}`
}

/** 只读查询（对齐参考插件 bili_highlights 的过滤语义） */
export function queryIndex({ home, room, date = '', candidateId = '', keyword = '', limit = 5, selfName = '' }) {
  const file = join(home, 'highlights', String(room), 'index.json')
  if (!existsSync(file)) return { ok: false, error: '这个房间还没有高光索引（先在设置页点「算一遍高光」，或跑 build）', room_id: room }
  let index
  try { index = JSON.parse(readFileSync(file, 'utf8')) } catch (e) { return { ok: false, error: '高光索引读不出来：' + String(e?.message ?? e) } }
  let list = index.candidates || []
  const d = normalizeDate(date)
  if (d) list = list.filter((c) => c.date === d || c.date.endsWith(d))
  const cid = String(candidateId || '').trim().toUpperCase()
  if (cid) {
    const want = /^H\d+$/.test(cid) ? cid : 'H' + String(Number(cid.replace(/^#/, '')) || 0).padStart(3, '0')
    list = list.filter((c) => c.id === want)
  }
  const kw = String(keyword || '').trim()
  if (kw) {
    const k = kw.toLowerCase()
    list = list.filter((c) => (String(c.why) + ' ' + String(c.strength) + ' ' + (c.evidence || []).map((e) => e.text).join(' ')).toLowerCase().includes(k))
  }
  const n = Math.max(1, Math.min(10, Number(limit) || 5))
  const shown = list.slice(0, n)
  return {
    ok: true, room_id: room, report_generated_at: index.generated_at, coverage: index.coverage,
    matched: list.length, shown: shown.length, candidates: shown,
    hint: list.length > n ? `还有 ${list.length - n} 段，缩小日期或加关键词再查` : undefined,
  }
}

export { DAY }
