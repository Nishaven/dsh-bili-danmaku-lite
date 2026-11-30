/**
 * lib/asr.mjs —— 可选「听声音」（语音转写），纯 Node 驱动外部二进制
 * ============================================================================
 * 参考插件用 Python(faster-whisper) 或 whisper.cpp。这里只用 **whisper.cpp 的
 * whisper-cli**（官方 CLI，CPU/Vulkan 都行）：ffmpeg 拉流解码成分段 WAV → whisper-cli 转写。
 * 全程不碰 Python。没装 ffmpeg / whisper-cli 时，状态会给出可读的提示（不影响弹幕功能）。
 * 落盘（live-chat/<房间>/）：audio.json（状态）、audio.jsonl（转写文本）、audio.ffmpeg.log。
 * 只转文字，不发弹幕；PCM 不落盘，临时 WAV 转完即删。
 * ============================================================================
 */
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { localTs } from './store.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

function which(cmd) {
  try {
    const probe = process.platform === 'win32' ? 'where' : 'which'
    const r = spawnSync(probe, [cmd], { encoding: 'utf8', windowsHide: true })
    if (r.status === 0) return String(r.stdout || '').split(/\r?\n/)[0].trim() || null
  } catch { /* 找不到 */ }
  return null
}

export function findFfmpeg() {
  return process.env.DSH_BILI_LIVE_FFMPEG || which('ffmpeg') || null
}

/** whisper-cli 查找：显式路径 → HOME/bin → PATH */
export function findWhisper(home) {
  for (const p of [process.env.DSH_BILI_LIVE_WHISPERCPP, join(home, 'bin', 'whisper-cli.exe'), join(home, 'bin', 'whisper-cli'), which('whisper-cli')]) {
    if (p && existsSync(p)) return p
  }
  return null
}

/** ggml 模型：显式 → HOME/bin/ggml-<model>.bin */
export function findModel(home, model) {
  for (const p of [process.env.DSH_BILI_LIVE_WHISPERCPP_MODEL, join(home, 'bin', `ggml-${model}.bin`)]) {
    if (p && existsSync(p)) return p
  }
  return null
}

function pidAlive(pid) {
  const p = Number(pid) || 0
  if (!p) return false
  try { process.kill(p, 0); return true } catch { return false }
}

export function audioSnapshot(dir, room) {
  let meta = {}
  try { meta = JSON.parse(readFileSync(join(dir, 'audio.json'), 'utf8')) } catch { /* 还没开始 */ }
  const pid = Number(meta.pid) || 0
  // 本插件的听觉跑在宿主进程里：pid===process.pid 时以 state 为准，别把停掉的算成活着
  const inProcess = pid === process.pid
  const alive = inProcess ? (meta.state === 'running' || meta.state === 'starting' || meta.state === 'waiting_stream' || meta.state === 'reconnecting') : pidAlive(pid)
  const recent = []
  try {
    for (const l of readFileSync(join(dir, 'audio.jsonl'), 'utf8').split('\n').filter((x) => x.trim()).slice(-5)) {
      try { recent.push(JSON.parse(l)) } catch { /* 半行 */ }
    }
  } catch { /* 还没有 */ }
  return {
    room_id: String(meta.room || room), pid, alive: pidAlive(pid),
    state: String(meta.state || (Object.keys(meta).length ? 'stopped' : 'idle')),
    engine: String(meta.engine || ''), device: String(meta.device || ''), model: String(meta.model || ''),
    window: Number(meta.window) || 0, started_at: meta.started_at || '', last_ok_at: meta.last_ok_at || '',
    device_error: String(meta.device_error || ''), last_error: String(meta.last_error || ''),
    segments: Number(meta.segments) || 0, chars: Number(meta.chars) || 0, recent,
  }
}

/**
 * 起听觉。返回 {ok, status, audio} —— status: started | already_running | not_available | missing_credential_room
 * 纯 Node 循环：ffmpeg 拉流 → 每 window 秒切一段 → whisper-cli 转写 → 追加 audio.jsonl。
 */
export function audioStart({ bili, home, dir, room, cfg, log = () => {}, ensureDirs }) {
  const snap = audioSnapshot(dir, room)
  if (snap.alive) return { ok: true, status: 'already_running', audio: snap }
  const ffmpeg = findFfmpeg()
  const whisper = findWhisper(home)
  const model = findModel(home, cfg.audio.model)
  if (!ffmpeg || !whisper || !model) {
    const missing = !ffmpeg ? 'ffmpeg' : (!whisper ? 'whisper-cli（whisper.cpp）' : `ggml-${cfg.audio.model}.bin 模型`)
    const msg = `听声音需要外部工具，当前没找到：${missing}。装好后设 DSH_BILI_LIVE_FFMPEG / DSH_BILI_LIVE_WHISPERCPP / DSH_BILI_LIVE_WHISPERCPP_MODEL 或放进 PATH。核心弹幕功能不受影响。`
    writeFileSync(join(dir, 'audio.json'), JSON.stringify({ pid: 0, room: Number(room), state: 'unavailable', last_error: msg, model: cfg.audio.model, window: cfg.audio.window }, null, 2), 'utf8')
    return { ok: false, status: 'not_available', error: msg, audio: audioSnapshot(dir, room) }
  }
  ensureDirs?.()
  const meta = {
    pid: process.pid, room: Number(room), started_at: localTs(), state: 'running',
    engine: 'whisper.cpp', device: cfg.audio.device === 'cuda' ? 'cpu' : (cfg.audio.device === 'gpu' ? 'vulkan' : 'cpu'),
    model: cfg.audio.model, window: Math.max(5, Number(cfg.audio.window) || 15),
    overlap: Math.max(0, Math.min(10, Number(cfg.audio.overlap) || 2)), keep: Math.max(60, Number(cfg.audio.keep) || 300),
    segments: 0, chars: 0, last_ok_at: '', last_error: '', device_error: '',
    requested_device: cfg.audio.device,
  }
  writeFileSync(join(dir, 'audio.json'), JSON.stringify(meta, null, 2), 'utf8')
  // 交给 AudioListener 异步循环（不阻塞）
  const listener = new AudioListener({ bili, home, dir, room, cfg, meta, ffmpeg, whisper, model, log })
  listener.run()
  audioRegistry.set(Number(room), listener)
  log('听觉启动 room=' + room + ' engine=whisper.cpp window=' + meta.window)
  return { ok: true, status: 'started', audio: audioSnapshot(dir, room) }
}

const audioRegistry = new Map()

class AudioListener {
  constructor({ bili, home, dir, room, cfg, meta, ffmpeg, whisper, model, log }) {
    Object.assign(this, { bili, home, dir, room, cfg, meta, ffmpeg, whisper, model, log })
    this.stopped = false
    this.child = null
    this.tmp = null
    this.buf = Buffer.alloc(0)
    this.queue = []
    this.busy = false
    this.bytesPerSec = 16000 * 2 // 16kHz mono s16le
    this.urlExpiresAt = 0
    this.url = ''
  }

  _writeMeta(patch) {
    Object.assign(this.meta, patch)
    try { writeFileSync(join(this.dir, 'audio.json'), JSON.stringify(this.meta, null, 2), 'utf8') } catch { /* 不致命 */ }
  }

  async _refreshUrl() {
    try {
      const real = await this.bili.realRoomId(this.room)
      this.url = await this.bili.streamUrl(real)
      this.urlExpiresAt = Date.now() + 45 * 60 * 1000
      return true
    } catch (e) {
      this._writeMeta({ state: 'waiting_stream', last_error: String(e?.message ?? e) })
      return false
    }
  }

  _startFfmpeg() {
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error',
      '-reconnect', '1', '-reconnect_streamed', '1', '-reconnect_delay_max', '5',
      '-user_agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36',
      '-headers', 'Referer: https://live.bilibili.com/\r\n',
      '-i', this.url, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', '-']
    try {
      this.child = spawn(this.ffmpeg, args, { cwd: this.home, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) { this._writeMeta({ state: 'error', last_error: 'ffmpeg 启动失败：' + String(e?.message ?? e) }); return }
    this.child.stdout.on('data', (c) => this._onAudio(c))
    this.child.stderr.on('data', (c) => { try { appendFileSync(join(this.dir, 'audio.ffmpeg.log'), c.toString('utf8'), 'utf8') } catch { /* 日志不致命 */ } })
    this.child.on('exit', () => { if (!this.stopped) { this._writeMeta({ state: 'reconnecting' }); setTimeout(() => this.run(), 5000) } })
  }

  _onAudio(chunk) {
    this.buf = Buffer.concat([this.buf, chunk])
    const windowBytes = this.meta.window * this.bytesPerSec
    const stepBytes = Math.max(1, (this.meta.window - this.meta.overlap)) * this.bytesPerSec
    while (this.buf.length >= windowBytes) {
      const seg = Buffer.from(this.buf.subarray(0, windowBytes))
      this.buf = this.buf.subarray(stepBytes) // 丢弃已处理的步长（保留 overlap 尾部）
      this.queue.push(seg)
      this._pump()
      if (this.buf.length > windowBytes * 6) this.buf = this.buf.subarray(this.buf.length - windowBytes) // 落后太多，丢旧
    }
  }

  _pump() {
    if (this.busy || !this.queue.length || this.stopped) return
    // 转写比音频慢时只保留最新一段，别让队列无限涨
    if (this.queue.length > 2) this.queue.splice(0, this.queue.length - 1)
    this.busy = true
    this._transcribe(this.queue.shift())
      .catch((e) => this._writeMeta({ last_error: String(e?.message ?? e) }))
      .finally(() => { this.busy = false; if (this.queue.length) this._pump() })
  }

  _spawnAsync(file, args, opts = {}) {
    return new Promise((resolve) => {
      let out = ''
      let err = ''
      let child
      try { child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts }) } catch (e) { return resolve({ status: -1, out, err: String(e?.message ?? e) }) }
      child.stdout.on('data', (c) => { out = (out + c).slice(-4000) })
      child.stderr.on('data', (c) => { err = (err + c).slice(-4000) })
      const t = setTimeout(() => { try { child.kill() } catch { /* gone */ } }, 180_000)
      child.on('error', (e) => { clearTimeout(t); resolve({ status: -1, out, err: String(e?.message ?? e) }) })
      child.on('exit', (code) => { clearTimeout(t); resolve({ status: code, out, err }) })
    })
  }

  async _transcribe(pcm) {
    if (this.stopped) return
    if (!this.tmp) this.tmp = mkdtempSync(join(tmpdir(), 'bili-asr-'))
    const wav = join(this.tmp, 'chunk.wav')
    writeFileSync(wav, pcmToWav(pcm, 16000))
    const outPrefix = join(this.tmp, 'chunk')
    try { unlinkSync(outPrefix + '.txt') } catch { /* 没有 */ }
    const r = await this._spawnAsync(this.whisper, ['-m', this.model, '-f', wav, '-l', 'zh', '-nt', '-otxt', '-of', outPrefix, '-np'])
    let text = ''
    try { text = readFileSync(outPrefix + '.txt', 'utf8').trim() } catch { text = '' }
    try { unlinkSync(wav) } catch { /* 已删 */ }
    try { unlinkSync(outPrefix + '.txt') } catch { /* 已删 */ }
    if (r.status !== 0 && !text) {
      this._writeMeta({ last_error: 'whisper-cli 退出码 ' + r.status + '：' + String(r.err || '').slice(-200) })
      return
    }
    if (!text) { this._writeMeta({ last_ok_at: localTs() }); return }
    const now = Date.now()
    const rec = { ts: localTs(new Date(now - this.meta.window * 1000)), end: localTs(), dur: Math.round(this.meta.window * 10) / 10, text: String(text).slice(0, 400), engine: 'whisper.cpp' }
    try { appendFileSync(join(this.dir, 'audio.jsonl'), JSON.stringify(rec) + '\n', 'utf8') } catch { /* 写失败不炸 */ }
    this._writeMeta({ segments: this.meta.segments + 1, chars: this.meta.chars + rec.text.length, last_ok_at: localTs(), state: 'running' })
    if (this.meta.segments % 5 === 1) this._trim()
  }

  _trim() {
    try {
      const keepMs = this.meta.keep * 1000
      const lines = readFileSync(join(this.dir, 'audio.jsonl'), 'utf8').split('\n').filter((x) => x.trim())
      const kept = []
      for (const l of lines) {
        try {
          const o = JSON.parse(l)
          const t = Date.parse((o.end || o.ts).replace(' ', 'T'))
          if (!Number.isNaN(t) && t >= Date.now() - keepMs) kept.push(l)
        } catch { /* 半行 */ }
      }
      writeFileSync(join(this.dir, 'audio.jsonl'), kept.join('\n') + (kept.length ? '\n' : ''), 'utf8')
      this._writeMeta({ kept_lines: kept.length })
    } catch { /* 忽略 */ }
  }

  async run() {
    if (this.stopped) return
    if (!this.url || Date.now() > this.urlExpiresAt) { const ok = await this._refreshUrl(); if (!ok) { setTimeout(() => this.run(), 5000); return } }
    this._startFfmpeg()
  }

  stop() {
    this.stopped = true
    try { this.child?.kill() } catch { /* 已退 */ }
    if (this.tmp) { try { rmSync(this.tmp, { recursive: true, force: true }) } catch { /* 算了 */ } }
    this._writeMeta({ state: 'stopped', stopped_at: localTs() })
  }
}

export function audioStop({ dir, room, home }) {
  const listener = audioRegistry.get(Number(room))
  if (listener) { listener.stop(); audioRegistry.delete(Number(room)); return { room_id: room, changed: true, message: '已收工' } }
  const snap = audioSnapshot(dir, room)
  if (snap.alive && snap.pid && snap.pid !== process.pid) {
    try { process.kill(snap.pid) } catch { /* 没了 */ }
    return { room_id: room, pid: snap.pid, changed: true, message: '已收工（外部 pid）' }
  }
  return { room_id: room, pid: snap.pid, changed: false, message: '本来就没在听' }
}

export function stopAllAudio(watchRoot, home) {
  const out = []
  for (const [room] of audioRegistry) { out.push(audioStop({ dir: join(watchRoot, String(room)), room, home })) }
  return out
}

/** 裸 s16le PCM 包成 WAV（44 字节头） */
export function pcmToWav(pcm, sampleRate = 16000, channels = 1) {
  const byteRate = sampleRate * channels * 2
  const h = Buffer.alloc(44)
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8)
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22)
  h.writeUInt32LE(sampleRate, 24); h.writeUInt32LE(byteRate, 28); h.writeUInt16LE(channels * 2, 32); h.writeUInt16LE(16, 34)
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([h, pcm])
}

function require_append(dir, name, text) {
  const { appendFileSync } = require_fs()
  appendFileSync(join(dir, name), text, 'utf8')
}
let _fs
function require_fs() { if (!_fs) _fs = { appendFileSync: (...a) => import('node:fs').then(() => {}) }; return _fs }

/** 转写体检（对齐参考插件的 asr_probe 语义，纯 Node） */
export function asrProbe({ home, cfg }) {
  const ffmpeg = findFfmpeg()
  const whisper = findWhisper(home)
  const model = findModel(home, cfg?.audio?.model || 'small')
  const recommend = whisper && model ? (ffmpeg ? 'vulkan/cpu' : 'cpu-no-ffmpeg') : 'unavailable'
  return {
    ok: Boolean(ffmpeg && whisper && model),
    ffmpeg: ffmpeg || null,
    whisper_cpp: whisper || null,
    model: model || null,
    recommend,
    advice: !ffmpeg ? '装 ffmpeg 并放进 PATH（或设 DSH_BILI_LIVE_FFMPEG）。'
      : !whisper ? '装 whisper.cpp 的 whisper-cli 并设 DSH_BILI_LIVE_WHISPERCPP（或放 HOME/bin）。'
      : !model ? `放一个 ggml-${cfg?.audio?.model || 'small'}.bin 到 HOME/bin（或设 DSH_BILI_LIVE_WHISPERCPP_MODEL）。`
      : '转写环境就绪（whisper.cpp，CPU/Vulkan 取决于构建）。',
    engines: [
      { engine: 'whisper.cpp', ok: Boolean(whisper && model), needs: ['ffmpeg', 'whisper-cli', 'ggml model'] },
      { engine: 'faster-whisper（可选，走 Python）', note: '本插件纯 Node，不驱动 faster-whisper；需要它请用 dsh-bili-danmaku-lite' },
    ],
  }
}
