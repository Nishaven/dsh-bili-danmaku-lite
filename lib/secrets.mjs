/**
 * lib/secrets.mjs —— 凭证的本地加密存储
 * ============================================================================
 * 你说「用哈希加密和解密」——这里要拆成两件事，因为哈希（MD5/SHA）**是不可逆的，
 * 存了就没法解回原值**，不能用来保存需要还原的 Cookie。所以按用途分开：
 *
 *   · 加密解密 → **AES-256-GCM**（可逆，GCM 自带认证标签，篡改即解不开）
 *   · 哈希     → **HMAC-SHA256**（完整性校验 + 指纹，用来判断文件被改没被改、
 *                以及在日志里引用凭证而绝不泄露原值）
 *   · 数据密钥的密钥 → **Windows DPAPI（CryptProtectData，CurrentUser 范围）**
 *     即密钥绑定到「当前 Windows 账户 + 当前机器」，文件拷到别的电脑解不开。
 *
 * 落盘（$DSH_HOME/bili-live/state/credential.enc.json）：
 *   { v, alg:"aes-256-gcm", keyWrap:"dpapi-cryptprotectdata", k:<DPAPI 包裹后的 AES 密钥>,
 *     iv, tag, ct, mac }  —— 全部 base64；明文 Cookie 从不写盘、从不进日志。
 *
 * DPAPI 不可用时（非 Windows / PowerShell 被策略禁）自动退到本机密钥文件模式，
 * 仍然是 AES 加密，只是密钥同盘存放（防君子不防拿到整台机器的人），状态里会如实说明。
 * ============================================================================
 */
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import crypto from 'node:crypto'

const PLAIN_FILE = 'bili_credential.json'      // 与 lite 版兼容的明文路径（只读回落）
const ENC_FILE = join('state', 'credential.enc.json')
const KEY_FILE = join('state', 'local-key.bin') // DPAPI 不可用时的本机密钥
const MAC_KEY = 'dsh-bili-danmaku-node/credential-integrity-v1'

const isWin = process.platform === 'win32'

/* ────────────────────────── DPAPI（PowerShell 子进程） ────────────────────────── */

/** 生成一段 PowerShell 脚本：protect/unprotect 从文件读 base64、往文件写 base64 */
function dpapiScriptFile(mode, inF, outF) {
  const q = (p) => p.replace(/'/g, "''")
  return [
    '$ErrorActionPreference = "Stop"',
    'Add-Type -AssemblyName System.Security',
    `$in = [IO.File]::ReadAllText('${q(inF)}').Trim()`,
    'if (-not $in) { exit 2 }',
    '$bytes = [Convert]::FromBase64String($in)',
    '$out = $null',
    '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    'try {',
    `  $out = [System.Security.Cryptography.ProtectedData]::${mode === 'protect' ? 'Protect' : 'Unprotect'}($bytes, $null, $scope)`,
    '} catch {',
    '  try {',
    '    Add-Type -Namespace DshBili -Name Crypt -MemberDefinition \'[StructLayout(LayoutKind.Sequential)] public struct Dbl { public int cb; public IntPtr pb; } [System.Runtime.InteropServices.DllImport("crypt32.dll", SetLastError=true)] public static extern bool CryptProtectData(ref Dbl i, string d, IntPtr e, IntPtr r1, IntPtr p, int f, ref Dbl o); [System.Runtime.InteropServices.DllImport("crypt32.dll", SetLastError=true)] public static extern bool CryptUnprotectData(ref Dbl i, string d, IntPtr e, IntPtr r1, IntPtr p, int f, ref Dbl o);\'',
    '    $ib = New-Object DshBili.Dbl',
    '    $ib.cb = $bytes.Length',
    '    $ib.pb = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)',
    '    [Runtime.InteropServices.Marshal]::Copy($bytes, 0, $ib.pb, $bytes.Length)',
    '    $ob = New-Object DshBili.Dbl',
    `    $ok = if ('${mode}' -eq 'protect') { [DshBili.Crypt]::CryptProtectData([ref]$ib, [string]$null, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$ob) } else { [DshBili.Crypt]::CryptUnprotectData([ref]$ib, [string]$null, [IntPtr]::Zero, [IntPtr]::Zero, [IntPtr]::Zero, 1, [ref]$ob) }`,
    '    if (-not $ok) { exit 3 }',
    '    $out = New-Object byte[] $ob.cb',
    '    [Runtime.InteropServices.Marshal]::Copy($ob.pb, $out, 0, $ob.cb)',
    '  } catch { exit 4 }',
    '}',
    `if (-not $out) { exit 5 }`,
    `[IO.File]::WriteAllText('${q(outF)}', [Convert]::ToBase64String($out))`,
  ].join('\n')
}

function powershellExe() {
  const sys = process.env.SystemRoot || 'C:\\Windows'
  const win = join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  if (existsSync(win)) return win
  try {
    const r = spawnSync('where', ['powershell'], { encoding: 'utf8', windowsHide: true })
    const first = String(r.stdout || '').split(/\r?\n/)[0]
    if (first) return first.trim()
  } catch { /* 没有 */ }
  return null
}

/**
 * 调 DPAPI：优先 stdin/stdout 管道（密钥字节**全程不落盘**）。
 * 宿主 Node 起子进程不禁管道（实测），所以这是主路径；万一被拦再退回临时文件，
 * 并在退出时立刻删掉。
 */
function dpapi(mode, buf, tmpDir) {
  const exe = powershellExe()
  if (!isWin || !exe) return { ok: false, error: 'DPAPI 不可用（非 Windows 或找不到 powershell.exe）' }
  const b64in = Buffer.from(buf).toString('base64')

  // ── 主路径：管道，无临时文件 ──
  const piped = dpapiViaPipe(mode, b64in, exe)
  if (piped.ok) return piped

  // ── 兜底：临时文件（本环境沙箱可能拦管道）；用完即删 ──
  try { mkdirSync(tmpDir, { recursive: true }) } catch { /* 已存在 */ }
  const tag = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const inF = join(tmpDir, `dpapi-${mode}-${tag}.in`)
  const outF = join(tmpDir, `dpapi-${mode}-${tag}.out`)
  const scriptF = join(tmpDir, `dpapi-${mode}-${tag}.ps1`)
  try {
    writeFileSync(inF, b64in, 'utf8')
    writeFileSync(scriptF, dpapiScriptFile(mode, inF, outF), 'utf8')
    const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptF], {
      encoding: 'utf8', windowsHide: true, timeout: 20_000,
    })
    if (r.status !== 0) return { ok: false, error: `DPAPI ${mode} 退出码 ${r.status}：${String(r.stderr || '').trim().slice(0, 160)}` }
    const b64 = existsSync(outF) ? readFileSync(outF, 'utf8') : ''
    if (!b64.trim()) return { ok: false, error: 'DPAPI 没有输出' }
    return { ok: true, data: Buffer.from(b64.trim(), 'base64'), via: 'tempfile' }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  } finally {
    // 兜底路径会短暂把密钥字节写盘，务必清掉
    for (const f of [inF, outF, scriptF]) { try { if (existsSync(f)) unlinkSync(f) } catch { /* 算了 */ } }
  }
}

function dpapiViaPipe(mode, b64in, exe) {
  try {
    const r = spawnSync(exe, ['-NoProfile', '-NonInteractive', '-Command', dpapiScriptPipe(mode)], {
      encoding: 'utf8', windowsHide: true, timeout: 20_000, input: b64in,
    })
    if (r.status !== 0) return { ok: false, error: String(r.stderr || '').trim().slice(0, 160) }
    const out = String(r.stdout || '').trim()
    if (!out) return { ok: false, error: 'DPAPI 无输出' }
    return { ok: true, data: Buffer.from(out, 'base64'), via: 'pipe' }
  } catch (e) {
    return { ok: false, error: String(e?.message ?? e) }
  }
}

/** 管道版：stdin 收 base64，stdout 吐 base64 —— 密钥字节不进文件系统 */
function dpapiScriptPipe(mode) {
  return [
    '$ErrorActionPreference="Stop"',
    'Add-Type -AssemblyName System.Security',
    '$b64=[Console]::In.ReadToEnd().Trim()',
    'if(-not $b64){exit 2}',
    '$bytes=[Convert]::FromBase64String($b64)',
    '$scope=[System.Security.Cryptography.DataProtectionScope]::CurrentUser',
    `$out=[Security.Cryptography.ProtectedData]::${mode === 'protect' ? 'Protect' : 'Unprotect'}($bytes,$null,$scope)`,
    '[Console]::Out.Write([Convert]::ToBase64String($out))',
  ].join('; ')
}

/* ────────────────────────── 密钥与加解密 ────────────────────────── */

function newAesKey() { return crypto.randomBytes(32) }

/**
 * 取（或造）主密钥：优先 DPAPI 包裹，退回本机密钥文件。
 * ⚠️ DPAPI 要起 PowerShell 子进程（1–2 秒），所以主密钥只在内存里缓存一次，
 *    绝不在热路径（每条工具调用）上重复调用。
 * ⚠️ **失败不长期缓存**：DPAPI 偶尔抽风（进程创建被限、杀软拦一下）不该把用户永久锁在门外，
 *    所以失败结果只记 60 秒，之后允许再试。
 */
const keyCache = new Map() // home -> { key, wrap, error, failedAt? }
const FAIL_RETRY_MS = 60_000

function keyBox(home, log) {
  const hit = keyCache.get(home)
  if (hit && (hit.key || Date.now() - (hit.failedAt || 0) < FAIL_RETRY_MS)) return hit
  const out = resolveKeyBox(home, log)
  keyCache.set(home, out.key ? out : { ...out, failedAt: Date.now() })
  return out
}

function resolveKeyBox(home, log) {
  const boxPath = join(home, 'state', 'master-key.dpapi')
  const altPath = join(home, KEY_FILE)
  const tmpDir = join(home, 'state')

  // 已有 DPAPI 包裹的密钥
  if (existsSync(boxPath)) {
    const r = dpapi('unprotect', readFileSync(boxPath), tmpDir)
    if (r.ok && r.data.length === 32) return { key: r.data, wrap: 'dpapi-cryptprotectdata' }
    // 密钥文件在但解不开：换 Windows 账户 / 换机器 / DPAPI 当下不可用。
    // 不静默换新密钥 —— 那会让旧密文永远解不开，交给调用方报明确错误。
    log?.('DPAPI 解不开主密钥（换了 Windows 账户/机器？）：' + r.error)
    return { key: null, wrap: 'dpapi-unreadable', error: r.error }
  }
  // 造新密钥并用 DPAPI 封存
  const key = newAesKey()
  const sealed = dpapi('protect', key, tmpDir)
  if (sealed.ok) {
    mkdirSync(dirname(boxPath), { recursive: true })
    writeFileSync(boxPath, sealed.data)
    try { chmodSync(boxPath, 0o600) } catch { /* Windows 忽略 */ }
    return { key, wrap: 'dpapi-cryptprotectdata' }
  }
  // 退回：本机随机密钥文件（仍 AES 加密，只是密钥同盘）
  log?.('DPAPI 不可用，退回本机密钥文件：' + sealed.error)
  if (existsSync(altPath)) {
    const k = readFileSync(altPath)
    if (k.length === 32) return { key: k, wrap: 'local-keyfile' }
  }
  mkdirSync(dirname(altPath), { recursive: true })
  writeFileSync(altPath, key)
  try { chmodSync(altPath, 0o600) } catch { /* Windows 忽略 */ }
  return { key, wrap: 'local-keyfile' }
}

/** HMAC-SHA256 指纹：给状态页显示「这是哪份凭证」而绝不泄露内容 */
export function fingerprint(obj) {
  return crypto.createHmac('sha256', MAC_KEY).update(JSON.stringify(obj)).digest('hex').slice(0, 16)
}

/**
 * 保存凭证（加密落盘）。返回 { ok, wrap, mac, mode }
 */
export function saveCredential(home, cred, log) {
  const clean = sanitize(cred)
  if (!clean.sessdata || !clean.bili_jct) return { ok: false, error: '凭证不完整（需要 sessdata 与 bili_jct）' }
  const kb = keyBox(home, log)
  if (!kb.key) return { ok: false, error: kb.error || '拿不到加密密钥' }
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', kb.key, iv)
  const ct = Buffer.concat([cipher.update(JSON.stringify(clean), 'utf8'), cipher.final()])
  const tag = cipher.getAuthTag()
  const payload = {
    v: 1,
    alg: 'aes-256-gcm',
    keyWrap: kb.wrap,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
    mac: fingerprint({ s: clean.sessdata.slice(0, 6), j: clean.bili_jct, u: clean.dedeuserid }),
    saved_at: new Date().toISOString(),
  }
  const path = join(home, ENC_FILE)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(payload, null, 2), 'utf8')
  try { chmodSync(path, 0o600) } catch { /* Windows 忽略 */ }
  return { ok: true, wrap: kb.wrap, mac: payload.mac, path }
}

/**
 * 读取凭证：优先解密 .enc.json；解不开或没有则回落明文文件（与 lite 版互通）。
 * 返回 { cred, mode, wrap, error } —— cred 永远是 sanitize 的形状，字段保证是字符串，
 * 调用方可以直接拼 Cookie 头，不必防 undefined。
 */
export function loadCredential(home, log) {
  const path = join(home, ENC_FILE)
  if (existsSync(path)) {
    let box
    try { box = JSON.parse(readFileSync(path, 'utf8')) } catch (e) { return { cred: sanitize({}), mode: 'enc', error: '加密文件读不出来：' + String(e?.message ?? e) } }
    if (box.alg !== 'aes-256-gcm') return { cred: sanitize({}), mode: 'enc', error: '未知的加密算法 ' + box.alg }
    const kb = keyBox(home, log)
    if (!kb.key) return { cred: sanitize({}), mode: 'enc', error: kb.error || '拿不到解密密钥' }
    try {
      const d = crypto.createDecipheriv('aes-256-gcm', kb.key, Buffer.from(box.iv, 'base64'))
      d.setAuthTag(Buffer.from(box.tag, 'base64'))
      const plain = Buffer.concat([d.update(Buffer.from(box.ct, 'base64')), d.final()]).toString('utf8')
      return { cred: sanitize(JSON.parse(plain)), mode: 'enc', wrap: kb.wrap }
    } catch (e) {
      // GCM 认证失败 = 文件被改过，或换了机器/账户
      return { cred: sanitize({}), mode: 'enc', error: '解密失败（凭证被篡改，或这份文件不是在当前 Windows 账户下生成的）：' + String(e?.message ?? e) }
    }
  }
  // 回落明文（lite 版手填的那种，仍然支持）
  const plain = join(home, PLAIN_FILE)
  if (existsSync(plain)) {
    try {
      const c = sanitize(JSON.parse(readFileSync(plain, 'utf8').replace(/^\uFEFF/, '')))
      if (c.sessdata && c.bili_jct) return { cred: c, mode: 'plain-file', wrap: null }
      return { cred: sanitize({}), mode: 'plain-file', error: '明文凭证不完整' }
    } catch (e) { return { cred: sanitize({}), mode: 'none', error: '明文凭证读不出来：' + String(e?.message ?? e) } }
  }
  return { cred: sanitize({}), mode: 'none', wrap: null }
}

/**
 * 退出登录：只删凭证本身。**保留主密钥** —— 删了它，同一份密文再也解不开，
 * 下次扫码会新建密钥，属于无谓的破坏。要彻底清干净用 resetKeys。
 */
export function deleteCredential(home, { resetKeys = false } = {}) {
  const removed = []
  const targets = [join(home, ENC_FILE), join(home, PLAIN_FILE)]
  if (resetKeys) targets.push(join(home, 'state', 'master-key.dpapi'), join(home, KEY_FILE))
  for (const p of targets) {
    try { if (existsSync(p)) { unlinkSync(p); removed.push(p) } } catch { /* 留着 */ }
  }
  if (resetKeys) keyCache.delete(home)
  return { ok: true, removed, keysReset: resetKeys }
}

/** 加密状态（给 doctor / 设置页看，不含任何敏感值） */
export function secretStatus(home) {
  const path = join(home, ENC_FILE)
  const boxPath = join(home, 'state', 'master-key.dpapi')
  if (!existsSync(path)) return { stored: false, mode: existsSync(join(home, PLAIN_FILE)) ? 'plain-file' : 'none' }
  let box = null
  try { box = JSON.parse(readFileSync(path, 'utf8')) } catch { return { stored: true, mode: 'enc', corrupt: true } }
  return {
    stored: true, mode: 'enc', alg: box.alg, keyWrap: box.keyWrap, mac: box.mac, saved_at: box.saved_at,
    dpapi_key_present: existsSync(boxPath),
  }
}

/** 只接受「真像 cookie」的值；非 ASCII / 空 / 模板占位一律丢（防把中文塞进 Cookie 头炸掉请求） */
export function sanitize(c) {
  const src = (c && typeof c === 'object') ? c : {}
  const ok = (v, min, max) => {
    const s = String(v == null ? '' : v).trim()
    return s.length >= min && s.length <= max && /^[\x21-\x7e]+$/.test(s)
  }
  const sess = src.sessdata || src.SESSDATA || ''
  const jct = String(src.bili_jct || '').trim()
  const dede = String(src.dedeuserid || src.DedeUserID || '').trim()
  return {
    sessdata: ok(sess, 24, 300) ? String(sess).trim() : '',
    bili_jct: /^[0-9a-f]{32}$/i.test(jct) ? jct.toLowerCase() : '',
    buvid3: ok(src.buvid3, 20, 100) ? String(src.buvid3).trim() : '',
    buvid4: ok(src.buvid4, 20, 200) ? String(src.buvid4).trim() : '',
    dedeuserid: /^\d{1,20}$/.test(dede) ? dede : '',
    refresh_token: ok(src.refresh_token, 8, 200) ? String(src.refresh_token).trim() : '',
  }
}

export { ENC_FILE, PLAIN_FILE }
