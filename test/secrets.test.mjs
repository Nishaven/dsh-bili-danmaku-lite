import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { saveCredential, loadCredential, secretStatus, fingerprint, deleteCredential, sanitize } from '../lib/secrets.mjs'
import { cookiesFromUrl, pickLoginCookies, isBilibiliUrl, CODE_TEXT } from '../lib/login.mjs'

const home = () => mkdtempSync(join(tmpdir(), 'bili-sec-'))

const GOOD = {
  sessdata: '1e2a3b4c%2Cd5e6f7a8%2C1790000000%2C96a5b1c2d3e4f5a6b7c8d9e0f1a2b3c4',
  bili_jct: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6',
  dedeuserid: '100000001',
  buvid3: 'ABCDEF01-2345-6789-ABCD-EF0123456789infoc',
}

test('凭证加密往返：存进去取得回来', () => {
  const h = home()
  try {
    const saved = saveCredential(h, GOOD, () => {})
    assert.equal(saved.ok, true)
    assert.ok(['dpapi-cryptprotectdata', 'local-keyfile'].includes(saved.wrap), 'wrap=' + saved.wrap)
    const back = loadCredential(h, () => {})
    assert.equal(back.cred.sessdata, GOOD.sessdata)
    assert.equal(back.cred.bili_jct, GOOD.bili_jct)
    assert.equal(back.cred.dedeuserid, GOOD.dedeuserid)
    assert.equal(back.mode, 'enc')
  } finally { rmSync(h, { recursive: true, force: true }) }
})

test('落盘不是明文：Cookie 原值不出现在文件里', () => {
  const h = home()
  try {
    saveCredential(h, GOOD, () => {})
    const raw = readFileSync(join(h, 'state', 'credential.enc.json'), 'utf8')
    assert.ok(!raw.includes(GOOD.sessdata), '密文含 sessdata')
    assert.ok(!raw.includes(GOOD.bili_jct), '密文含 bili_jct')
    assert.ok(!raw.includes('100000001'), '密文含 uid')
    const box = JSON.parse(raw)
    assert.equal(box.alg, 'aes-256-gcm')
    assert.ok(box.iv && box.tag && box.ct)
  } finally { rmSync(h, { recursive: true, force: true }) }
})

test('密文被改一个字节 → 拒绝解密（GCM 认证）', () => {
  const h = home()
  try {
    saveCredential(h, GOOD, () => {})
    const p = join(h, 'state', 'credential.enc.json')
    const box = JSON.parse(readFileSync(p, 'utf8'))
    const ct = Buffer.from(box.ct, 'base64')
    ct[0] ^= 0xff
    writeFileSync(p, JSON.stringify({ ...box, ct: ct.toString('base64') }), 'utf8')
    const r = loadCredential(h, () => {})
    assert.equal(r.cred.sessdata, '')
    assert.ok(r.error, '应给出错误说明')
  } finally { rmSync(h, { recursive: true, force: true }) }
})

test('密钥不是这份文件生成时的那把 → 解不开', () => {
  const h1 = home(), h2 = home()
  try {
    saveCredential(h1, GOOD, () => {})
    const blob = readFileSync(join(h1, 'state', 'credential.enc.json'), 'utf8')
    // 只搬密文，不搬主密钥（h2 自己的密钥是另一把）
    mkdirSync(join(h2, 'state'), { recursive: true })
    writeFileSync(join(h2, 'state', 'credential.enc.json'), blob, 'utf8')
    const r = loadCredential(h2, () => {})
    assert.equal(r.cred.sessdata, '')
  } finally { rmSync(h1, { recursive: true, force: true }); rmSync(h2, { recursive: true, force: true }) }
})

test('指纹：同一份同码，改一位就变，且不含原值', () => {
  const a = fingerprint({ s: GOOD.sessdata.slice(0, 6), j: GOOD.bili_jct, u: GOOD.dedeuserid })
  const b = fingerprint({ s: GOOD.sessdata.slice(0, 6), j: GOOD.bili_jct, u: '999' })
  assert.equal(a.length, 16)
  assert.notEqual(a, b)
  assert.ok(!a.includes(GOOD.sessdata))
})

test('sanitize 挡住占位符与非 ASCII（否则会把请求头炸掉）', () => {
  const bad = sanitize({ sessdata: '把 SESSDATA 的值粘到这里', bili_jct: '把 bili_jct 的值粘到这里' })
  assert.equal(bad.sessdata, '')
  assert.equal(bad.bili_jct, '')
  // 全角/中文一律丢
  assert.equal(sanitize({ sessdata: 'ｓｅｓｓｄａｔａｖａｌｕｅ123456' }).sessdata, '')
  // bili_jct 必须是 32 位十六进制；大小写归一为小写
  const up = sanitize({ sessdata: 'x'.repeat(30), bili_jct: 'A1B2C3D4E5F6A7B8C9D0E1F2A3B4C5D6' })
  assert.equal(up.bili_jct, 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6')
  assert.equal(sanitize({ sessdata: 'x'.repeat(30), bili_jct: 'z'.repeat(32) }).bili_jct, '')
  // 太短的 sessdata 丢
  assert.equal(sanitize({ sessdata: 'short', bili_jct: GOOD.bili_jct }).sessdata, '')
  // dedeuserid 只能是数字
  assert.equal(sanitize({ dedeuserid: 'x100000001' }).dedeuserid, '')
  assert.equal(sanitize({ dedeuserid: '100000001' }).dedeuserid, '100000001')
})

test('status 不泄露任何敏感值', () => {
  const h = home()
  try {
    saveCredential(h, GOOD, () => {})
    const s = JSON.stringify(secretStatus(h))
    assert.ok(!s.includes(GOOD.sessdata) && !s.includes(GOOD.bili_jct))
    assert.ok(s.includes('"stored":true'))
    assert.ok(s.includes('aes-256-gcm'))
  } finally { rmSync(h, { recursive: true, force: true }) }
})

test('logout 删凭证但保留主密钥（否则旧密文永远解不开）', () => {
  const h = home()
  try {
    saveCredential(h, GOOD, () => {})
    const keyFile = join(h, 'state', 'master-key.dpapi')
    const altKey = join(h, 'state', 'local-key.bin')
    const keyPresent = () => existsSync(keyFile) || existsSync(altKey)
    const hadKey = keyPresent()
    const d = deleteCredential(h)
    assert.equal(d.ok, true)
    assert.equal(loadCredential(h, () => {}).cred.sessdata, '')
    if (hadKey) assert.ok(keyPresent(), '主密钥不该被删')
    // 重新登录仍可加密保存
    assert.equal(saveCredential(h, GOOD, () => {}).ok, true)
  } finally { rmSync(h, { recursive: true, force: true }) }
})

test('明文 bili_credential.json 仍可读（与 lite 版互通）', () => {
  const h = home()
  try {
    writeFileSync(join(h, 'bili_credential.json'), JSON.stringify(GOOD), 'utf8')
    const r = loadCredential(h, () => {})
    assert.equal(r.mode, 'plain-file')
    assert.equal(r.cred.sessdata, GOOD.sessdata)
  } finally { rmSync(h, { recursive: true, force: true }) }
})

/* ── 扫码登录的解析纯函数 ── */

test('cookiesFromUrl 从回调 URL 捞票据（B站 投递路径之一）', () => {
  // 下面全是合成假值，与任何真实账号无关
  const url = 'https://account.bilibili.com/h5/auth?SESSDATA=fake%252Cdata%252C1700000000%252Cdeadbe&bili_jct=0123456789abcdef0123456789abcdef&DedeUserID=100000001&refresh_token=rt&navhide=1'
  const got = cookiesFromUrl(url)
  assert.equal(got.DedeUserID, '100000001')
  assert.equal(got.bili_jct, '0123456789abcdef0123456789abcdef')
  assert.ok(got.SESSDATA)
  assert.equal(got.navhide, undefined, '无关参数不该收')
  assert.deepEqual(cookiesFromUrl(''), {})
  assert.deepEqual(cookiesFromUrl('https://x.com/noquery'), {})
})

test('pickLoginCookies 只收登录相关键', () => {
  const pairs = [['SESSDATA', 'abc'], ['buvid3', 'b3'], ['sid', 'x'], ['unrelated', 'y'], ['', 'z']]
  const got = pickLoginCookies(pairs)
  assert.deepEqual(Object.keys(got).sort(), ['SESSDATA', 'buvid3', 'sid'])
  assert.deepEqual(pickLoginCookies([]), {})
  assert.deepEqual(pickLoginCookies(null), {})
})

test('isBilibiliUrl 只放行 bilibili 自家域（防回调被打到外部主机）', () => {
  assert.equal(isBilibiliUrl('https://account.bilibili.com/h5/auth?x=1'), true)
  assert.equal(isBilibiliUrl('https://bilibili.com/'), true)
  assert.equal(isBilibiliUrl('https://live.bilibili.com/12345678'), true)
  // 仿冒域必须拒
  assert.equal(isBilibiliUrl('https://bilibili.com.evil.test/x'), false)
  assert.equal(isBilibiliUrl('https://evil.test/?u=https://account.bilibili.com'), false)
  assert.equal(isBilibiliUrl('https://notbilibili.com/x'), false)
  assert.equal(isBilibiliUrl('javascript:alert(1)'), false)
  assert.equal(isBilibiliUrl(''), false)
  assert.equal(isBilibiliUrl(null), false)
})

test('扫码状态码都有中文文案', () => {
  for (const code of [86101, 86090, 86038, 0]) assert.ok(CODE_TEXT[code], '缺 ' + code)
})
