/**
 * dsh-bili-danmaku-node —— 设置页（浏览器那半）
 * 在 设置 → 插件 →「B站直播（Node）」里出现。所有数据都从 /dsh-bili-node/* 拿。
 * 与 dsh-bili-danmaku-lite 同一个接口前缀与运行时 id（bili-live），但这是纯 Node 实现。
 */
window.__ModuleLoader__.load({
  id: 'dsh-bili-danmaku-node',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback } = React
    const CSS = '.bn-wrap{display:flex;flex-direction:column;gap:14px;font-size:13px;color:var(--dsw-alias-label-primary,inherit)}.bn-card{border:1px solid var(--dsw-alias-bg-layer-3,rgba(127,127,127,.22));border-radius:12px;padding:14px 16px;background:var(--dsw-alias-bg-layer-1,rgba(127,127,127,.06))}.bn-h{font-weight:600;font-size:14px;margin:0 0 10px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}.bn-mut{color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.92));font-size:12px;line-height:1.6}.bn-row{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin:8px 0}.bn-row>label{min-width:96px;color:var(--dsw-alias-label-secondary,inherit)}.bn-in,.bn-sel{background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));border:1px solid var(--dsw-alias-bg-layer-4,rgba(127,127,127,.3));color:inherit;border-radius:8px;padding:6px 9px;font-size:13px;min-width:120px}.bn-in.bn-w{min-width:260px}.bn-btn{border:1px solid var(--dsw-alias-bg-layer-4,rgba(127,127,127,.32));background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));color:inherit;border-radius:8px;padding:6px 12px;font-size:13px;cursor:pointer}.bn-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(127,127,127,.18))}.bn-btn.bn-primary{background:#3b82f6;border-color:#3b82f6;color:#fff}.bn-btn.bn-danger{background:rgba(239,68,68,.18);border-color:rgba(239,68,68,.5);color:#fca5a5}.bn-btn:disabled{opacity:.5;cursor:not-allowed}.bn-tag{font-size:11px;padding:2px 7px;border-radius:999px;border:1px solid var(--dsw-alias-bg-layer-4,rgba(127,127,127,.32))}.bn-ok{border-color:rgba(34,197,94,.5);color:#86efac}.bn-bad{border-color:rgba(239,68,68,.5);color:#fca5a5}.bn-list{display:flex;flex-direction:column;gap:6px}.bn-item{display:flex;gap:10px;align-items:center;justify-content:space-between;border:1px solid var(--dsw-alias-bg-layer-3,rgba(127,127,127,.22));border-radius:8px;padding:6px 10px}.bn-pre{font-family:ui-monospace,monospace;font-size:11.5px;line-height:1.5;white-space:pre-wrap;word-break:break-all;max-height:220px;overflow:auto;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.08));border-radius:8px;padding:8px}.bn-sep{height:1px;background:var(--dsw-alias-bg-layer-3,rgba(127,127,127,.22));margin:10px 0}.bn-msg{padding:8px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.1));font-size:12px}.bn-msg-bad{background:rgba(239,68,68,.12);color:#fca5a5}.bn-qr{width:240px;height:240px;border:1px solid var(--dsw-alias-bg-layer-4,rgba(127,127,127,.32));border-radius:10px;background:#fff;padding:6px;display:flex;align-items:center;justify-content:center}.bn-qr svg{width:100%;height:100%;display:block}.bn-qr-wait{width:240px;height:240px;border:1px dashed var(--dsw-alias-bg-layer-4,rgba(127,127,127,.32));border-radius:10px;display:flex;align-items:center;justify-content:center;color:var(--dsw-alias-label-tertiary,rgba(127,127,127,.9));font-size:12px;flex-direction:column;gap:8px}'

    const api = async (path, body) => {
      const opt = body === undefined
        ? { headers: { accept: 'application/json' } }
        : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
      const r = await fetch('/dsh-bili-node/' + path, opt)
      let data = null
      try { data = await r.json() } catch { data = { ok: false, error: 'HTTP ' + r.status } }
      return data || { ok: false, error: 'HTTP ' + r.status }
    }

    const Field = ({ label, children, hint }) => h('div', { className: 'bn-row' },
      h('label', null, label), children, hint ? h('span', { className: 'bn-mut' }, hint) : null)
    const Tag = ({ ok, children }) => h('span', { className: 'bn-tag ' + (ok ? 'bn-ok' : 'bn-bad') }, children)

    function Panel() {
      const [st, setSt] = useState(null)
      const [models, setModels] = useState({ providers: [], available: false })
      const [busy, setBusy] = useState('')
      const [msg, setMsg] = useState('')
      const [draft, setDraft] = useState({ room_id: '', text: '' })
      const [watchForm, setWatchForm] = useState({ room_id: '', webhook: '' })
      const [audioForm, setAudioForm] = useState({ room_id: '', model: '', device: '' })
      const [reqRoom, setReqRoom] = useState('')
      const [hlRoom, setHlRoom] = useState('')
      const [cfg, setCfg] = useState(null)
      const [allowText, setAllowText] = useState('')
      const [login, setLogin] = useState({ status: 'idle', svg: '', seconds_left: 0, profile: null, error: '' })
      const [resumeWatch, setResumeWatch] = useState(true)

      const load = useCallback(async () => {
        setBusy('load')
        const s = await api('state')
        if (s.ok) {
          setSt(s); setCfg(s.config)
          setAllowText(((s.config && s.config.webhookAllowlist) || []).join('\n'))
        } else setMsg(s.error || '读取失败')
        setBusy('')
      }, [])

      useEffect(() => { void load() }, [load])
      useEffect(() => { void api('models').then((m) => { if (m.ok) setModels(m) }) }, [])

      const saveCfg = async (patch) => {
        setBusy('save')
        const r = await api('config', patch)
        if (r.ok) { setCfg(r.config); setMsg('已保存') } else setMsg(r.error || '保存失败')
        setBusy('')
      }
      const saveAuto = async (patch) => {
        setBusy('autosave')
        const r = await api('autochat', patch)
        if (r.ok) {
          setCfg((c) => ({ ...(c || {}), autoChat: r.autoChat }))
          setSt((s) => (s ? { ...s, auto: { ...(s.auto || {}), ...r.autoChat } } : s))
          setMsg('自动陪聊已保存')
        } else setMsg(r.error || '保存失败')
        setBusy('')
      }
      const act = async (path, body, label) => {
        setBusy(label)
        try {
          const r = await api(path, body)
          setMsg(r && r.ok === false ? (r.error || r.message || '失败') : (label + '完成'))
          await load()
          return r
        } catch (e) { setMsg('请求失败：' + String((e && e.message) || e)); return { ok: false } } finally { setBusy('') }
      }

      /* ── 扫码登录：二维码本机渲染，成功后 AES-256-GCM 加密落盘 ── */
      const startLogin = async () => {
        setBusy('登录二维码')
        setLogin({ status: 'starting', svg: '', seconds_left: 180, profile: null, error: '' })
        const r = await api('login', { action: 'start' })
        if (r.ok) {
          setLogin({ status: r.status || 'waiting', svg: r.svg || '', seconds_left: r.expires_in || 180, profile: null, error: '' })
          setMsg('用「手机 B站 App → 扫一扫」扫这个码（3 分钟内有效）')
        } else {
          setLogin({ status: 'error', svg: '', seconds_left: 0, profile: null, error: r.error || '生成失败' })
          setMsg('二维码生成失败：' + (r.error || ''))
        }
        setBusy('')
      }
      const cancelLogin = async () => {
        await api('login', { action: 'cancel' })
        setLogin({ status: 'idle', svg: '', seconds_left: 0, profile: null, error: '' })
      }
      const logout = async () => {
        const r = await api('login', { action: 'logout' })
        setMsg(r.ok ? '已清除本机凭证（要再登录就点扫码登录）' : (r.error || '清除失败'))
        await load()
      }
      /* ── 手动重启本插件 ── */
      const doRestart = async (resume) => {
        setBusy('重启插件')
        try {
          const r = await api('restart', { resume: resume !== false })
          if (r.ok) {
            setMsg('已重启：扫描周期 ' + r.tick_sec + ' 秒，恢复挂机 ' + ((r.resumed || []).join('、') || '无')
              + '（第 ' + r.restarts + ' 次）。' + (r.note || ''))
          } else setMsg('重启失败：' + (r.error || '未知错误'))
          await load()
        } catch (e) { setMsg('重启请求失败：' + String((e && e.message) || e)) } finally { setBusy('') }
      }
      // 二维码期间每 2 秒轮询；confirmed / expired 自动停
      useEffect(() => {
        if (login.status !== 'waiting' && login.status !== 'scanned') return
        let stop = false
        const t = setInterval(async () => {
          if (stop) return
          const r = await api('login', { action: 'poll' })
          if (stop) return
          if (r.status === 'confirmed') {
            setLogin({ status: 'confirmed', svg: '', seconds_left: 0, profile: r.profile || null, error: '' })
            setMsg(r.message || '登录成功')
            void load()
          } else if (r.status === 'expired' || r.status === 'error') {
            setLogin((s) => ({ ...s, status: r.status, error: r.error || '' }))
            if (r.error) setMsg(r.error)
          } else {
            setLogin((s) => ({ ...s, status: r.status || s.status, seconds_left: r.seconds_left ?? s.seconds_left }))
          }
        }, 2000)
        return () => { stop = true; clearInterval(t) }
      }, [login.status])

      if (!st) return h('div', { className: 'bn-wrap' }, h('div', { className: 'bn-mut' }, busy ? '正在读取…' : (msg || '没有数据')))

      const A = (cfg && cfg.autoChat) || {}
      const allow = st.allow || { enforce: true, rooms: {} }
      const rooms = Object.entries(allow.rooms || {})
      const reqs = st.requests || []
      const watching = st.watching || []
      const send = st.send || { total: 0, by_result: {}, recent: [] }
      const apiOk = Boolean(st.python && st.python.ok)
      const modelOptions = []
      for (const p of (models.providers || [])) for (const m of (p.models || [])) modelOptions.push({ provider: p.id, model: m.id, label: p.name + ' / ' + m.name })

      return h('div', { className: 'bn-wrap' },
        (msg || busy) ? h('div', { className: 'bn-msg' + ((msg && /失败|错|HTTP|缺|拒绝|超时|error/i.test(msg)) ? ' bn-msg-bad' : '') }, busy ? ('正在处理：' + busy + '…') : msg) : null,

        // ── 手动重启本插件（置顶）
        (() => {
          const R = st.runtime || {}
          const up = R.uptime_sec >= 60 ? (Math.floor(R.uptime_sec / 60) + ' 分 ' + (R.uptime_sec % 60) + ' 秒') : (R.uptime_sec + ' 秒')
          return h('div', { className: 'bn-card' },
            h('div', { className: 'bn-h' }, '重启本插件',
              R.ticker_alive ? h(Tag, { ok: true }, '运行中') : h(Tag, { ok: false }, '定时器没跑'),
              R.restarts ? h(Tag, { ok: true }, '已重启 ' + R.restarts + ' 次') : null,
            ),
            h('div', { className: 'bn-mut' },
              '改了扫描周期，点一下就生效，不用再回对话里喊我。它会拆掉定时器、挂机管理器、B站 连接和各种缓存，重读配置与加密凭证，'
              + '然后接回刚才在挂、且仍在放行仍在播的房间 —— 重启不丢挂机、不丢日志。'),
            h('div', { className: 'bn-mut' },
              '本次已运行 ' + (R.uptime_sec ? up : '（刚启动）') + '　扫描周期 ' + (R.tick_sec || '?') + ' 秒　已跑 ' + (R.ticks || 0) + ' 个 tick'
              + (R.last_restart ? ('　上次重启 ' + R.last_restart) : '')),
            h('div', { className: 'bn-row' },
              h('button', { className: 'bn-btn bn-primary', disabled: busy !== '', onClick: () => doRestart(resumeWatch) }, busy === '重启插件' ? '正在重启…' : '立即重启'),
              h('label', { className: 'bn-mut', style: { display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' } },
                h('input', { type: 'checkbox', checked: resumeWatch, onChange: (e) => setResumeWatch(e.target.checked) }),
                '重启后自动接回在播的房间')),
            h('div', { className: 'bn-mut' }, '注：这重启的是插件自己的运行时。若你改了本插件的 JS 代码，还需在「插件」页把本插件关掉再打开（或重启 DSH）才会换新模块世代。'),
          )
        })(),

        // ── 环境（纯 Node，无 Python）
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, 'B站直播 · 环境（纯 Node）',
            apiOk ? h(Tag, { ok: true }, 'B站 连接就绪') : h(Tag, { ok: false }, '连不上 B站'),
            st.credential_degraded ? h(Tag, { ok: false }, '凭证已过期·匿名只读') : (st.has_credential ? h(Tag, { ok: true }, '已有 B站 凭证') : h(Tag, { ok: false }, '还没有 B站 凭证')),
          ),
          st.credential_degraded
            ? h('div', { className: 'bn-msg bn-msg-bad' }, '⚠ 登录凭证已过期：弹幕能看（匿名模式），但发言和进场欢迎都发不出，服务器也会频繁踢连接。下面重新扫一次码即可恢复。')
            : null,
          h('div', { className: 'bn-mut' }, '家目录：' + st.home + '（凭证、放行名单、弹幕日志都在这，不进仓库）。这个版本不需要 Python —— 弹幕流、发送、挂机、自动陪聊都跑在 DSH 里。'),
          st.python && st.python.tried && st.python.tried[0] && st.python.tried[0].error
            ? h('div', { className: 'bn-mut' }, '连接诊断：' + st.python.tried[0].error) : null,
          h('div', { className: 'bn-row' },
            h('button', { className: 'bn-btn', disabled: busy !== '', onClick: () => act('doctor', {}, '重新自检') }, '重新自检'),
            st.logged_in === true ? h('span', { className: 'bn-mut' }, '已登录，能发弹幕') : h('span', { className: 'bn-mut' }, '发弹幕需凭证（下面扫码登录，或手填文件）'),
          ),
        ),

        // ── 扫码登录（内置，凭证加密存本机）
        (() => {
          const cr = st.credential || {}
          const showQr = login.status === 'waiting' || login.status === 'scanned' || login.status === 'starting'
          const statusText = {
            idle: '未登录', starting: '正在生成二维码…', waiting: '等待扫码',
            scanned: '已扫码，请在手机上点确认', confirmed: '已登录', expired: '二维码已失效', error: '出错',
          }[login.status] || login.status
          return h('div', { className: 'bn-card' },
            h('div', { className: 'bn-h' }, 'B站 账号 · 内置扫码登录',
              st.has_credential ? h(Tag, { ok: true }, '已有凭证') : h(Tag, { ok: false }, '无凭证'),
              cr.mode === 'enc' ? h(Tag, { ok: true }, 'AES-256-GCM 已加密') : (cr.mode === 'plain-file' ? h(Tag, { ok: false }, '明文文件（建议改用扫码登录）') : null),
              cr.keyWrap === 'dpapi-cryptprotectdata' ? h(Tag, { ok: true }, '密钥绑定本机 Windows 账户') : null,
            ),
            h('div', { className: 'bn-mut' },
              '点「生成登录二维码」→ 用「手机 B站 App → 扫一扫」扫 → 手机上点确认。凭证（SESSDATA / bili_jct）由 DSH 取回后'
              + '用 AES-256-GCM 加密写入本机 state/credential.enc.json，主密钥再用 Windows DPAPI 封存：'
              + '换台电脑或换 Windows 账户都解不开；明文 Cookie 不落盘、不进日志、不进对话。'),
            showQr ? h('div', { className: 'bn-row' },
              h('div', { className: login.svg ? 'bn-qr' : 'bn-qr-wait' },
                login.svg ? h('div', { dangerouslySetInnerHTML: { __html: login.svg } }) : h('span', null, '正在生成…')),
              h('div', { className: 'bn-list' },
                h('div', { className: 'bn-mut' }, '状态：' + statusText + (login.status === 'waiting' && login.seconds_left ? ('（剩 ' + login.seconds_left + ' 秒）') : '')),
                login.status === 'scanned' ? h('div', { className: 'bn-mut' }, '请在手机上点「确认登录」') : null,
                h('div', { className: 'bn-row' },
                  h('button', { className: 'bn-btn bn-danger', disabled: busy !== '', onClick: cancelLogin }, '取消'),
                  h('button', { className: 'bn-btn', disabled: busy !== '', onClick: startLogin }, '换一张'))),
            ) : null,
            !showQr ? h('div', { className: 'bn-row' },
              h('button', { className: 'bn-btn bn-primary', disabled: busy !== '', onClick: startLogin }, st.has_credential ? '重新扫码登录' : '生成登录二维码'),
              st.has_credential ? h('button', { className: 'bn-btn bn-danger', disabled: busy !== '', onClick: logout }, '清除凭证') : null,
            ) : null,
            login.status === 'confirmed' && login.profile
              ? h('div', { className: 'bn-mut' }, '已登录：' + (login.profile.uname || '（没取到昵称）') + '　UID ' + (login.profile.mid || '?') + (login.profile.verified ? '　（已验证）' : ''))
              : null,
            cr.mac ? h('div', { className: 'bn-mut' }, '凭证指纹（HMAC-SHA256，用来核对是不是同一份，不含原值）：' + cr.mac + (cr.saved_at ? ('　保存于 ' + String(cr.saved_at).slice(0, 19).replace('T', ' ')) : '')) : null,
            cr.load_error ? h('div', { className: 'bn-mut' }, '读取提示：' + cr.load_error) : null,
            login.error ? h('div', { className: 'bn-mut' }, '错误：' + login.error) : null,
            h('div', { className: 'bn-sep' }),
            h('div', { className: 'bn-mut' }, '不想扫码也可以手填：把 bili_credential.json 放在 ' + st.home + ' 下（键名 sessdata / bili_jct / dedeuserid / buvid3），插件同样能读。'),
          )
        })(),

        // ── 总开关
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, '发弹幕的总开关'),
          h(Field, { label: '允许发弹幕' },
            h('input', { type: 'checkbox', checked: Boolean(cfg.sendEnabled), onChange: (e) => saveCfg({ sendEnabled: e.target.checked }) }),
            h('span', { className: 'bn-mut' }, cfg.sendEnabled ? '开着：模型和这个页面都能发' : '关着：谁都发不出去（先看后发）')),
          h(Field, { label: '它在房里的名字' },
            h('input', { className: 'bn-in', value: cfg.botName || '', onChange: (e) => setCfg({ ...cfg, botName: e.target.value }), onBlur: () => saveCfg({ botName: cfg.botName }) }),
            h('span', { className: 'bn-mut' }, '用来判断「有人点名」')),
          h('div', { className: 'bn-mut' }, '同一房间 60 秒只能发 1 条。发出去删不掉 —— 每次（含草稿/被拦/失败）都写进 logs/danmaku.jsonl。'),
        ),

        // ── 进场欢迎（来了就欢迎：新面孔/老战友两套 A字段+ID+B字段）
        (() => {
          const W = (cfg && cfg.welcome) || {}
          const tNew = String(W.template || '欢迎{name}（ID:{uid}）进入直播间')
          const tVet = String(W.veteranTemplate || '欢迎{name}（ID:{uid}）老战友进入直播间')
          const watching = (st.watching || []).find((w) => w.alive)
          const prev = (t) => t.replace(/\{uid\}|\{id\}/g, '12345678').replace(/\{name\}|\{uname\}/g, '示例观众').replace(/\{[^}]{0,20}\}/g, '')
          return h('div', { className: 'bn-card' },
            h('div', { className: 'bn-h' }, '进场欢迎',
              W.enabled ? h(Tag, { ok: true }, '开着') : h(Tag, { ok: false }, '关着'),
              W.enabled && !cfg.sendEnabled ? h(Tag, { ok: false }, '总开关没开，发了也发不出') : null,
            ),
            h('div', { className: 'bn-mut' },
              '有人进直播间就欢迎，来一个欢迎一个（不限次数、不限间隔）。插件按本机名单区分新旧：'
              + '第一次见的用「欢迎」模板，名单里认得的用「老战友」模板。'),
            h(Field, { label: '启用' },
              h('input', { type: 'checkbox', checked: Boolean(W.enabled), onChange: (e) => saveCfg({ welcome: { enabled: e.target.checked } }) }),
              h('span', { className: 'bn-mut' }, '还要「允许发弹幕」开着才会真发')),
            h(Field, { label: '新面孔模板' },
              h('input', { className: 'bn-in bn-w', value: tNew,
                placeholder: '欢迎{name}（ID:{uid}）进入直播间',
                onChange: (e) => setCfg({ ...cfg, welcome: { ...W, template: e.target.value } }),
                onBlur: () => saveCfg({ welcome: { template: (cfg.welcome || {}).template } }) }),
              h('span', { className: 'bn-mut' }, '{name}=昵称 {uid}=ID')),
            h('div', { className: 'bn-mut' }, '预览：' + prev(tNew)),
            h(Field, { label: '老战友模板' },
              h('input', { className: 'bn-in bn-w', value: tVet,
                placeholder: '欢迎{name}（ID:{uid}）老战友进入直播间',
                onChange: (e) => setCfg({ ...cfg, welcome: { ...W, veteranTemplate: e.target.value } }),
                onBlur: () => saveCfg({ welcome: { veteranTemplate: (cfg.welcome || {}).veteranTemplate } }) }),
              h('span', { className: 'bn-mut' }, '名单里认得的观众用这句')),
            h('div', { className: 'bn-mut' }, '预览：' + prev(tVet)),
            h(Field, { label: '防刷屏' },
              h('input', { className: 'bn-in', style: { minWidth: 60 }, type: 'number', value: W.coolSec ?? 600, onChange: (e) => setCfg({ ...cfg, welcome: { ...W, coolSec: Number(e.target.value) } }) }),
              h('span', { className: 'bn-mut' }, '秒内同一人再进场不重复欢迎'),
              h('button', { className: 'bn-btn', disabled: busy !== '', onClick: () => saveCfg({ welcome: { coolSec: (cfg.welcome || {}).coolSec ?? 600 } }) }, '保存')),
            h('div', { className: 'bn-mut' },
              '不限每小时句数、不限两句间隔（已按需求移除）。唯一的节奏来自 B站 平台硬限：'
              + '每房间 60 秒 1 条 —— 多条欢迎会排队，按每分钟一条依次发出，不会丢。'),
            watching ? h('div', { className: 'bn-mut' },
              '当前：进场 ' + (watching.entry_count || 0) + ' 人次，已欢迎 ' + (watching.welcomed_count || 0)
              + '，名单里认得 ' + (watching.known_users ?? '?') + ' 人')
              : null,
            h('div', { className: 'bn-mut' }, 'B站 弹幕上限 40 字：昵称太长时插件会先保住 ID、截短昵称。'),
          )
        })(),

        // ── webhook 白名单
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, '挂机叫醒 · webhook 白名单'),
          h('div', { className: 'bn-mut' }, '挂机管理器够得着时只会 POST 到这里的地址；模型没法自己添新地址（添了也会被拒）。一行一个，留空=谁都不叫醒、只写 hint。'),
          h('textarea', { className: 'bn-in bn-w', rows: 4, value: allowText, placeholder: 'https://example.com/hook', onChange: (e) => setAllowText(e.target.value) }),
          h('div', { className: 'bn-row' },
            h('button', { className: 'bn-btn', disabled: busy !== '', onClick: () => saveCfg({ webhookAllowlist: allowText.split('\n').map((x) => x.trim()).filter(Boolean) }) }, '保存白名单'),
            h('span', { className: 'bn-mut' }, '已放行：' + (((cfg && cfg.webhookAllowlist) || []).join('、') || '（空）'))),
        ),

        // ── 放行名单
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, '放行名单 · 只有人能加'),
          h('div', { className: 'bn-mut' }, '模型只能「申请」，放行在这里点。名单为空 = 哪个房间都进不去（连只读 info/feed 都会被拒）。'),
          h('div', { className: 'bn-list' },
            rooms.length === 0 ? h('div', { className: 'bn-mut' }, '（名单是空的）')
              : rooms.map(([rid, info]) => h('div', { className: 'bn-item', key: rid },
                h('span', null, '房间 ' + rid + (info && info.anchor ? ('　' + info.anchor) : '') + (info && info.until_offline ? '（只待这一场）' : '')),
                h('button', { className: 'bn-btn bn-danger', disabled: busy !== '', onClick: () => act('allow', { room_id: rid, action: 'remove' }, '收回放行') }, '收回')))),
          h('div', { className: 'bn-sep' }),
          h('div', { className: 'bn-h' }, '待批申请（' + reqs.length + '）'),
          reqs.length === 0 ? h('div', { className: 'bn-mut' }, '暂时没有待批的申请')
            : reqs.map((r, i) => h('div', { className: 'bn-item', key: (r.room_id || '') + i },
              h('span', null, '房间 ' + (r.room_id || '?') + (r.anchor ? ('　' + r.anchor) : '') + (r.reason ? ('　理由：' + r.reason) : '')),
              h('span', null,
                h('button', { className: 'bn-btn bn-primary', disabled: busy !== '', onClick: () => act('request', { room_id: r.room_id, action: 'approve' }, '放行') }, '放行'), ' ',
                h('button', { className: 'bn-btn', disabled: busy !== '', onClick: () => act('request', { room_id: r.room_id, action: 'dismiss' }, '忽略') }, '忽略')))),
          h('div', { className: 'bn-sep' }),
          h(Field, { label: '手动放行' },
            h('input', { className: 'bn-in', placeholder: '房间号 / UP主昵称 / UID', value: reqRoom, onChange: (e) => setReqRoom(e.target.value) }),
            h('button', { className: 'bn-btn', disabled: busy !== '' || !reqRoom.trim(), onClick: async () => { await act('request', { room_id: reqRoom.trim(), action: 'approve' }, '放行'); setReqRoom('') } }, '放行')),
        ),

        // ── 挂着听
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, '挂着听（' + watching.length + ' 个房间）'),
          h('div', { className: 'bn-mut' }, '进程内管理器收弹幕、写 hint；够得着时 POST 到上面白名单里的地址。收工点「停」。'),
          h('div', { className: 'bn-list' },
            watching.length === 0 ? h('div', { className: 'bn-mut' }, '（没有在挂的房间）')
              : watching.map((w) => h('div', { className: 'bn-item', key: String(w.room_id) },
                h('span', null, '房间 ' + w.room_id + (w.anchor ? ('　' + w.anchor) : '') + '　' + (w.alive ? '在跑' : '已停') + '　弹幕 ' + w.danmaku_count + '　发出 ' + w.sent_count + '　叫醒 ' + w.wake_count),
                h('button', { className: 'bn-btn bn-danger', disabled: busy !== '' || !w.alive, onClick: () => act('watch', { action: 'stop', room_id: String(w.room_id) }, '停') }, '停')))),
          h('div', { className: 'bn-sep' }),
          h(Field, { label: '房间' },
            h('input', { className: 'bn-in', placeholder: '房间号 / 昵称 / UID', value: watchForm.room_id, onChange: (e) => setWatchForm({ ...watchForm, room_id: e.target.value }) }),
            h('select', { className: 'bn-in bn-w', value: watchForm.webhook, onChange: (e) => setWatchForm({ ...watchForm, webhook: e.target.value }) },
              h('option', { value: '' }, '不叫醒任何人（只写 hint）'),
              ...(((cfg && cfg.webhookAllowlist) || []).map((u) => h('option', { key: u, value: u }, u)))),
            h('button', { className: 'bn-btn bn-primary', disabled: busy !== '' || !watchForm.room_id.trim(), onClick: () => act('watch', { action: 'start', room_id: watchForm.room_id.trim(), webhook: watchForm.webhook.trim() }, '开始挂机') }, '开始挂机')),
        ),

        // ── 听声音（可选，whisper.cpp）
        (() => {
          const AU = (cfg && cfg.audio) || {}
          const list = st.audio || []
          const live = list.filter((a) => a.alive)
          const ready = st.audioReady
          const form = { room_id: audioForm.room_id, model: audioForm.model || AU.model || 'small', device: audioForm.device || AU.device || 'auto' }
          return h('div', { className: 'bn-card' },
            h('div', { className: 'bn-h' }, '听声音（语音转写 · 可选）',
              live.length ? h(Tag, { ok: true }, '在听 ' + live.length + ' 个房间') : h(Tag, { ok: false }, '没在听'),
              ready ? h(Tag, { ok: true }, '转写工具就绪') : h(Tag, { ok: false }, '缺 ffmpeg / whisper-cli'),
            ),
            h('div', { className: 'bn-mut' }, '纯 Node 驱动 ffmpeg + whisper.cpp：拉流 → 每 ' + (AU.window || 15) + ' 秒一段 → 转写。只转文字，不发弹幕。没装工具不影响弹幕功能。'),
            h('div', { className: 'bn-list' },
              list.length === 0 ? h('div', { className: 'bn-mut' }, '（没有房间在听）')
                : list.map((a) => h('div', { className: 'bn-item', key: a.room_id },
                  h('span', null, '房间 ' + a.room_id + '　' + (a.alive ? '在跑' : a.state) + '　' + (a.engine || '?') + '　已转 ' + a.segments + ' 段 / ' + a.chars + ' 字' + (a.last_error ? '　最近错误：' + String(a.last_error).slice(0, 60) : '')),
                  h('button', { className: 'bn-btn bn-danger', disabled: busy !== '' || !a.alive, onClick: () => act('audio', { action: 'stop', room_id: a.room_id }, '关听觉') }, '停')))),
            h('div', { className: 'bn-sep' }),
            h(Field, { label: '房间' },
              h('input', { className: 'bn-in', placeholder: '房间号 / 昵称 / UID', value: form.room_id, onChange: (e) => setAudioForm({ ...form, room_id: e.target.value }) }),
              h('select', { className: 'bn-sel', value: form.model, onChange: (e) => setAudioForm({ ...form, model: e.target.value }) }, ['tiny', 'base', 'small', 'medium'].map((m) => h('option', { key: m, value: m }, m))),
              h('select', { className: 'bn-sel', value: form.device, onChange: (e) => setAudioForm({ ...form, device: e.target.value }) },
                h('option', { value: 'auto' }, 'CPU/Vulkan'), h('option', { value: 'cpu' }, '只用 CPU'), h('option', { value: 'cuda' }, '强要 GPU（whisper.cpp 可能不支持）')),
              h('button', { className: 'bn-btn bn-primary', disabled: busy !== '' || !form.room_id.trim(), onClick: () => act('audio', { action: 'start', room_id: form.room_id.trim(), model: form.model, device: form.device }, '开听觉') }, '开始听')),
            h('div', { className: 'bn-row' },
              h('button', { className: 'bn-btn', disabled: busy !== '', onClick: async () => { setBusy('asr'); const r = await api('asr'); const p = (r && r.probe) || {}; setMsg(r.ok ? ('转写自检：' + (p.advice || '') + (p.ffmpeg ? '' : '（缺 ffmpeg）')) : (r.error || '自检失败')); setBusy('') } }, '转写自检'),
              h('span', { className: 'bn-mut' }, '看 ffmpeg / whisper-cli / ggml 模型在不在')),
          )
        })(),

        // ── 手动发一条
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, '手动发一条'),
          h('div', { className: 'bn-mut' }, '今日已发 ' + send.total + ' 条' + (Object.keys(send.by_result || {}).length ? ('　（' + Object.entries(send.by_result).map(([k, v]) => k + ' ' + v).join('，') + '）') : '')),
          h(Field, { label: '房间' }, h('input', { className: 'bn-in', placeholder: '房间号 / 昵称 / UID', value: draft.room_id, onChange: (e) => setDraft({ ...draft, room_id: e.target.value }) })),
          h(Field, { label: '内容' },
            h('input', { className: 'bn-in bn-w', placeholder: '不超过 40 字', value: draft.text, onChange: (e) => setDraft({ ...draft, text: e.target.value }) }),
            h('button', { className: 'bn-btn bn-primary', disabled: busy !== '' || !draft.room_id.trim() || !draft.text.trim(), onClick: async () => { await act('send', { room_id: draft.room_id.trim(), text: draft.text.trim() }, '发送'); setDraft({ ...draft, text: '' }) } }, '发送')),
          send.recent && send.recent.length ? h('pre', { className: 'bn-pre' }, send.recent.map((x) => (x.ts || '') + '  ' + (x.result || '?') + '  ' + (x.text || '')).join('\n')) : null,
        ),

        // ── 自动陪聊
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, '自动陪聊（可选）',
            A.enabled ? h(Tag, { ok: true }, '开着') : h(Tag, { ok: false }, '关着'),
            models.available ? null : h(Tag, { ok: false }, '这台宿主没有可用模型')),
          h('div', { className: 'bn-mut' }, '每 ' + (A.tickSec || 20) + ' 秒看一眼增量弹幕 → 调一次模型判断要不要接话 → 写进 queue，由挂机管理器按节流发。大多数时候它会选择沉默（模型回 SKIP）。'),
          h(Field, { label: '启用' },
            h('input', { type: 'checkbox', checked: Boolean(A.enabled), onChange: (e) => saveAuto({ enabled: e.target.checked }) }),
            h('span', { className: 'bn-mut' }, '还要「允许发弹幕」开着、房间在挂机，才会真的发')),
          h(Field, { label: '模型' },
            h('select', { className: 'bn-sel', value: (A.provider || '') + '|' + (A.model || ''), onChange: (e) => { const v = e.target.value; if (!v) return saveAuto({ provider: '', model: '' }); const p = v.split('|'); saveAuto({ provider: p[0], model: p[1] }) } },
              h('option', { value: '' }, '（没选）'), modelOptions.map((m) => h('option', { key: m.provider + '|' + m.model, value: m.provider + '|' + m.model }, m.label)))),
          h(Field, { label: '人设' },
            h('input', { className: 'bn-in bn-w', value: A.persona || '', onChange: (e) => setCfg((c) => ({ ...(c || {}), autoChat: { ...((c && c.autoChat) || {}), persona: e.target.value } })), onBlur: () => saveAuto({ persona: (cfg.autoChat || {}).persona }) })),
          h(Field, { label: '节奏' },
            h('input', { className: 'bn-in', style: { minWidth: 70 }, type: 'number', value: A.tickSec || 20, onChange: (e) => setCfg((c) => ({ ...(c || {}), autoChat: { ...((c && c.autoChat) || {}), tickSec: Number(e.target.value) } })) }),
            h('span', { className: 'bn-mut' }, '秒看一次　不重复开口' ),
            h('input', { className: 'bn-in', style: { minWidth: 70 }, type: 'number', value: A.minGapSec || 240, onChange: (e) => setCfg((c) => ({ ...(c || {}), autoChat: { ...((c && c.autoChat) || {}), minGapSec: Number(e.target.value) } })) }),
            h('span', { className: 'bn-mut' }, '秒　每小时最多'),
            h('input', { className: 'bn-in', style: { minWidth: 60 }, type: 'number', value: A.perHour || 8, onChange: (e) => setCfg((c) => ({ ...(c || {}), autoChat: { ...((c && c.autoChat) || {}), perHour: Number(e.target.value) } })) }),
            h('span', { className: 'bn-mut' }, '句　最长'),
            h('input', { className: 'bn-in', style: { minWidth: 60 }, type: 'number', value: A.maxChars || 60, onChange: (e) => setCfg((c) => ({ ...(c || {}), autoChat: { ...((c && c.autoChat) || {}), maxChars: Number(e.target.value) } })) }),
            h('span', { className: 'bn-mut' }, '字')),
          h('div', { className: 'bn-row' },
            h('button', { className: 'bn-btn', disabled: busy !== '', onClick: () => saveAuto({ tickSec: Number((cfg.autoChat || {}).tickSec) || 20, minGapSec: Number((cfg.autoChat || {}).minGapSec) || 240, perHour: Number((cfg.autoChat || {}).perHour) || 8, maxChars: Number((cfg.autoChat || {}).maxChars) || 60 }) }, '保存节奏'),
            h('button', { className: 'bn-btn', disabled: busy !== '', onClick: () => act('autochat', { runNow: true }, '试一次') }, '立刻试一次'),
            st.auto && st.auto.lastError ? h('span', { className: 'bn-mut' }, '上次出错：' + st.auto.lastError) : null),
        ),

        // ── 高光时间点
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, '高光时间点（离线）'),
          h('div', { className: 'bn-mut' }, '读完本机弹幕日志（有转写也算进去），标出哪一段弹幕突然变密、多人同时在反应，输出去敏索引给模型查。不联网、不看画面。要先挂过机有日志。'),
          h(Field, { label: '房间' },
            h('input', { className: 'bn-in', placeholder: '房间号', value: hlRoom, onChange: (e) => setHlRoom(e.target.value) }),
            h('button', { className: 'bn-btn bn-primary', disabled: busy !== '' || !hlRoom.trim(), onClick: async () => { const r = await act('highlights', { room_id: hlRoom.trim() }, '算高光'); if (r && r.ok) setMsg('高光索引已生成：' + (r.candidates || 0) + ' 段（' + ((r.coverage && r.coverage.dates) || []).join('/') + '）') } }, '算一遍高光')),
        ),

        // ── 日志
        h('div', { className: 'bn-card' },
          h('div', { className: 'bn-h' }, '插件日志（最近 25 行）'),
          h('pre', { className: 'bn-pre' }, (st.log_tail || []).join('\n') || '（还没有日志）')),
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const style = document.createElement('style')
        style.textContent = CSS
        document.head.appendChild(style)
        ctx.effect(() => () => style.remove(), 'dsh-bili-danmaku-node-style')
        const slots = (typeof ctx.get === 'function' ? ctx.get('slots') : undefined) || ctx.slots
        if (!slots) return
        slots.inject('settings.section', () => slots.register({
          name: 'settings.section', id: 'bili-live-node', order: 46, label: 'B站直播（Node）',
        }, () => h(Panel)))
      },
    }
  },
})
