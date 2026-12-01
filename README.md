# dsh-bili-danmaku-node

> **这是 [dsh-bili-danmaku-lite](https://www.npmjs.com/package/dsh-bili-danmaku-lite) 的纯 Node 等价实现**：同样的能力、同样的文件布局、同样的安全闸，但**核心不需要 Python**。弹幕流（WebSocket + WBI 签名 + brotli 拆包）、发弹幕、节流、放行名单、挂机、自动陪聊全部跑在 DSH 宿主进程里 —— 装完即用，闲时几乎不占 CPU，也没有孤儿进程。
>
> 数据家目录仍是 `$DSH_HOME/bili-live/`（可用 `DSH_BILI_LIVE_HOME` 改）：`bili_credential.json`、`live-allow.json`、`config.json`、`live-chat/<房间>/`、`logs/danmaku.jsonl` 与 lite 版逐字一致，两边换着装不丢数据。运行时 id 是 `bili-live-node`、HTTP 前缀是 `/dsh-bili-node/*`，**与 lite 版同装也不冲突**。

**English:** A pure-Node Bilibili live plugin for DeepSeek Harness: read live chat, send danmaku only under user-granted permission, idle-watch, and optionally auto-chat with AI. No Python, no subprocess for the core — the WebSocket danmaku stream, WBI signing, send path, throttling, allowlist and webhooks all run in the host process.

## 它能做什么

| 能力 | 谁触发 | 说明 |
| --- | --- | --- |
| **扫码登录取凭证** | 设置页 | 内置二维码（本机渲染），凭证 AES-256-GCM + DPAPI 加密存本机 |
| 查房间信息 / 最近弹幕 | 模型 | 只读。是否在播、标题、分区、在线人数 |
| 监听实时弹幕若干秒 | 模型 | 只读。弹幕 / 礼物 / SC / 进场（进程内 WS，5–120 秒） |
| **发弹幕** | 模型（要 `confirm=true`）或设置页 | 默认关；同一房间 60 秒 1 条；每次写日志 |
| **申请进入某房间** | 模型 | 只写一条待批申请，**放行必须人来点** |
| **挂着听** | 模型或设置页 | 进程内管理器收弹幕写 hint，够得着时 POST 到 **webhook 白名单** 里的地址 |
| **自动陪聊** | 设置页开关 | 定时读增量弹幕（有转录时也读）→ 调一次宿主模型判断要不要接话 → 写进队列由管理器按节流发 |
| **进场欢迎** | 设置页开关 | 有人进直播间就欢迎，来一个欢迎一个（不限次数/间隔）。新面孔与名单里的老观众各用一套 A字段+ID+B字段 模板（如「欢迎XXX老战友进入直播间」） |
| **听声音 / 语音转写**（可选） | 模型或设置页 | 纯 Node 驱动 ffmpeg + whisper-cli；**只转文字，不发弹幕**；默认只留最近 5 分钟 |
| **高光时间点**（可选） | 设置页 + 模型查询 | 离线读本机日志算「哪一段弹幕突然变密」，输出脱敏索引给模型查 |

## 它和 lite 版的差别（一句话）

| 维度 | 这个（node 版） | lite 版 |
| --- | --- | --- |
| 运行时依赖 | **只要 DSH + Node**（D 版内置） | 一个 Python venv（bilibili_api + mcp） |
| 登录取凭证 | **设置页内置扫码**，AES-256-GCM + DPAPI 加密落盘 | 手填 bili_credential.json（明文） |
| 弹幕流 / 发送 | 宿主进程内（WebSocket / fetch） | 子进程 MCP（stdio JSON-RPC） |
| 挂机 | 进程内管理器，插件停它就停 | 每房间一个 Python worker 进程 |
| 听声音 | ffmpeg + whisper-cli（无 Python） | Python faster-whisper 或 whisper.cpp |
| 高光分析 | 内置纯 Node 实现 | Python 脚本离线跑 |
| 数据 / 闸 / 日志格式 | 完全一致，可互换 | 完全一致 |

## 安装

开发/本地目录安装（推荐，改了代码重启即生效）：DSH 界面 **Plugins → Add plugin** 选这个目录即可；或让 Agent 用 `plugin_manager install_bundle` 指到本目录。

npm 安装（发布后）：

```bash
dsh plugin --profile desktop add dsh-bili-danmaku-node
```

装好后：

1. **登录（发弹幕才需要，只读功能不用）**：打开 DSH 设置页 →「B站直播（Node）」→「B站 账号 · 内置扫码登录」→ **生成登录二维码** → 用**手机 B站 App 扫一扫**扫 → 手机上点确认。凭证会 AES-256-GCM 加密存进本机（详见下面「登录」一节）。不想扫码也可以手填 `$DSH_HOME/bili-live/bili_credential.json`：
   ```json
   { "sessdata": "...", "bili_jct": "...", "buvid3": "...", "dedeuserid": "..." }
   ```
   这个文件只落本机运行目录，不进仓库、不进发布包。
2. 设置页环境卡看到 **B站 连接就绪** 才算装好。
3. 想要「听声音」再装外部工具（核心弹幕不需要）：`ffmpeg` 进 PATH（或设 `DSH_BILI_LIVE_FFMPEG`），whisper.cpp 的 `whisper-cli` + 一个 `ggml-<model>.bin` 模型（或设 `DSH_BILI_LIVE_WHISPERCPP` / `DSH_BILI_LIVE_WHISPERCPP_MODEL`，或放 `$DSH_HOME/bili-live/bin/`）。

## 怎么用

1. **先放行**：设置页「放行名单」→ 填房间号 / UP主昵称 / UID → 「放行」。名单为空 = 哪个房间都进不去，这是刻意的（连只读 info/feed 都会被拒）。
2. **要发弹幕**：先扫码登录（见上），再打开「允许发弹幕」总开关。之后模型调 `bili_live_send`（带 `confirm=true`）或你在设置页手动发。
3. **再挂机**（可选）：「挂着听」里填房间；webhook 是**下拉选的**，选项来自「挂机叫醒 · webhook 白名单」（留空就只写 hint，不打扰任何人）。模型不能自己往白名单里加地址。
4. **自动陪聊**（可选）：选 provider / 模型、写人设、定节奏，勾「启用」。它大多数时候会沉默（模型回 `SKIP`）。
5. **高光**：先挂机攒一段弹幕日志，设置页点「算一遍高光」，之后模型用 `bili_highlights` 查。

## 给模型的工具

| 工具 | 作用 |
| --- | --- |
| `bili_live_info` | 房间信息 + 最近弹幕（只读） |
| `bili_live_feed` | 监听 N 秒实时弹幕（只读） |
| `bili_live_send` | 发弹幕（默认草稿，`confirm=true` 才真发；总开关关着会被拒） |
| `bili_live_request` | 申请进入某房间（只写待批，**不**自行放行） |
| `bili_live_allow` | 只能 `list`；模型改名单一律被拒 |
| `bili_live_watch_start` / `watch_status` / `watch_stop` | 挂机的开关与状态 |
| `bili_live_log` | 最近的发送日志（含草稿/被拦/失败） |
| `bili_live_watching` | 我此刻在看的房间 |
| `bili_live_audio_start` / `audio_stop` / `audio_status` | 听声音（语音转写） |
| `bili_live_transcript` | 读最近的语音转写（带时间戳） |
| `bili_live_asr_probe` | 转写体检：ffmpeg / whisper-cli / 模型在不在 |
| `bili_highlights` | 查离线算好的高光时间点（只读） |
| `bili_live_doctor` | 环境自检（连接 / 凭证 / 放行 / 转写工具） |

## 登录：内置扫码，凭证加密存本机

**不用 F12、不用手抄 Cookie。** 设置页 →「B站直播（Node）」→「B站 账号 · 内置扫码登录」→ 点「生成登录二维码」→ 用**手机 B站 App 的扫一扫**扫 → 手机上点确认。

流程（`lib/login.mjs`，接口本机实测）：

1. `GET passport.bilibili.com/x/passport-login/web/qrcode/generate` → `{ url, qrcode_key }`
   （字段名是 **`qrcode_key`**；generate 与 poll 必须带同一份 buvid3/4 cookie，否则直接报「二维码已失效」）
2. **二维码在宿主本地渲染**（`vendor/qrcode-svg`，MIT，零依赖）—— 那个 URL 里就含登录票据，
   把它交给任何第三方渲染服务 = 把账号交出去。**绝不外传。**
3. 每 2 秒 `poll`：`86101` 待扫码 / `86090` 已扫码待确认 / `86038` 已失效 / `0` 成功
4. 成功时从**三处**捞票据（B站 这几条投递路都走过，全兼容）：`Set-Cookie` 响应头、
   `data.url` 的查询串、以及跟随一次 `data.url` 再收一遍头
5. `nav` 验明正身取 UID/昵称 → 加密落盘

仍然支持手填 `bili_credential.json`（与 lite 版互通），扫码只是让你不必去翻 DevTools。

### 存储：加密 + 哈希，各干各的

`lib/secrets.mjs`。你说的「用哈希加密和解密」这里拆成两件事 —— **哈希是不可逆的**，
存了就解不回原值，不能用来保存需要还原的 Cookie。所以：

| 用途 | 算法 | 说明 |
| --- | --- | --- |
| 加密 / 解密 Cookie | **AES-256-GCM** | 可逆；GCM 带认证标签，密文改一个字节就整个拒绝解出 |
| 完整性校验 / 指纹 | **HMAC-SHA256** | 状态页显示「是哪份凭证」用，**不含任何原值** |
| AES 主密钥的保管 | **Windows DPAPI**（`CryptProtectData`，CurrentUser） | 密钥绑定「当前 Windows 账户 + 本机」，密文拷到别的电脑解不开 |

落盘 `state/credential.enc.json`（`{ v, alg, keyWrap, iv, tag, ct, mac, saved_at }`，全 base64）：
**明文 Cookie 从不写盘、从不进日志、从不进对话。** 主密钥在 `state/master-key.dpapi`。
DPAPI 不可用时（非 Windows / PowerShell 被策略禁）自动退回本机随机密钥文件，
仍然是 AES 加密，只是密钥同盘存放 —— 状态里会如实标出来，不含糊。

「清除凭证」只删凭证，**保留主密钥**（删了它旧密文永远解不开，属于无谓破坏）。

> 已知代价：`SESSDATA` 会随你在 B站 改密码 / 退出登录而失效，那时重新扫一次即可。

### 为什么不做成「模型也能调工具登录」

登录等于把你的账号交出去，**必须是人的动作**。所以 `/dsh-bili-node/login` 只挂在设置页
（要过宿主信任栅栏 + 本机同源两道闸），模型侧没有对应工具 —— 它能 `list` 放行名单、
能读弹幕、能在你开后发弹幕，但拿不到你的登录态，也开不了自己的门。

## 配置

配置在 `$DSH_HOME/bili-live/config.json`，设置页就是它的前端（与 lite 版同结构）：

```json
{
  "botName": "大肥鱼",
  "sendEnabled": false,
  "webhookAllowlist": [],
  "autoChat": {
    "enabled": false, "provider": "", "model": "",
    "persona": "你是直播间里的一个普通观众，说话短、口语、不客套。",
    "tickSec": 20, "windowSec": 150,
    "minLines": 2, "minGapSec": 240, "perHour": 8, "maxChars": 60
  },
  "audio": { "model": "small", "device": "auto", "window": 15, "overlap": 2, "keep": 300 },
  "welcome": { "enabled": false, "template": "欢迎{name}（ID:{uid}）进入直播间", "veteranTemplate": "欢迎{name}（ID:{uid}）老战友进入直播间", "coolSec": 600 }
}
```

环境变量：`DSH_BILI_LIVE_HOME`（数据家目录）、`DSH_BILI_LIVE_DEFAULT_ROOM`（默认房间号）、`DSH_BILI_LIVE_FFMPEG` / `DSH_BILI_LIVE_WHISPERCPP` / `DSH_BILI_LIVE_WHISPERCPP_MODEL`（听声音外部工具）。

## 安全（沿用 lite 版的三件套）

1. **先过 DSH 的信任栅栏** `connection.requestRejection`（宿主级鉴权）；**再过本机同源**（Host 必须回环、Origin/Referer 同端口）；**认证不可用时一律 503**，不降级放行。
2. **webhook 只认人预先放行在 `webhookAllowlist` 里的地址**：工具入口、`/watch`、`/config` 三处各核一次；POST 不跟随 3xx 跳转、响应最多读 4 KB、落日志再截 500 字、超时 10 秒。模型给的白名单外地址直接 `webhook_not_allowed`，管理器都不会拉起。
3. **发弹幕的房间闸**：房间不在 `live-allow.json` 一律拒绝（草稿也不例外）；总开关 `sendEnabled` 关着谁都发不出；每房间 60 秒 1 条、连续 3 次被拦停重试；每次动作（含草稿/被拦/失败）写 `logs/danmaku.jsonl`。

## 限制（有意不做）

- **不看画面**：不抽帧、不做视觉理解。
- **不自动进房**：名单必须人来放行。
- **弹幕发出去收不回**：冷却 + 每小时上限只能减少手滑。
- **不常驻外部进程**：管理器由宿主进程拉起，DSH 停它就停。但它记着「你要挂哪些房间」（`state/plugin-state.json` 的 `watching`），下次加载时自动接回 —— 重启是快速复位，不是断线。手动「停」才会撤销这个意图。
- 弹幕内容会交给你在设置页选的那个模型供应商 —— 完整的数据流向与本机存储清单见 [docs/PRIVACY.md](docs/PRIVACY.md)。

## 开发

```
index.js              host 半端：工具注册 + /dsh-bili-node/* 路由 + 自动陪聊
client.js             设置页（浏览器那半，含扫码登录卡片）
lib/bili.mjs          B站 API 客户端 + WS 包协议（WBI / FrameReader）
lib/feed.mjs          弹幕流 LiveFeed（认证 / 心跳 / 重连）
lib/watcher.mjs       进程内挂机管理器（hint / queue / wake / closed）
lib/store.mjs         config / 放行名单 / 节流 / 日志
lib/secrets.mjs       凭证加密存储（AES-256-GCM + HMAC 指纹 + DPAPI 包主密钥）
lib/login.mjs         内置扫码登录（generate / poll / 本地渲染二维码）
lib/asr.mjs           听声音（ffmpeg + whisper-cli，无 Python）
lib/highlights.mjs    高光时间点（离线算 + 脱敏索引）
lib/webhook.mjs       webhook 白名单校验（纯函数）
lib/hostdeps.mjs      从宿主树取 defineTool（拿不到用本地等价实现）
vendor/qrcode-svg/    内置二维码渲染器（MIT，零依赖，显式标 commonjs）
test/core.test.mjs    协议 / 配置 / 节流 / 放行 / 高光 单测
test/secrets.test.mjs 加密存储 / 扫码解析 单测
```

协议关键点（本机实测）：匿名 `getDanmuInfo` / `getInfoByRoom` 会被风控拦成 **-352，必须 WBI 签名**；弹幕流认证包字段是 **`key`**（写 `token` 会 1006 被踢）；WS 消息会粘包/拆包，**必须缓存半个包**否则丢弹幕；发弹幕走 `POST /msg/send` + 真实 room_id + `SESSDATA`/`bili_jct`（这个端点不 WBI）；扫码登录字段是 **`qrcode_key`** 且 generate/poll 必须同 buvid cookie；DPAPI 那层用 PowerShell 子进程走**临时文件**传数据（本环境会拦管道 stdio）。

跑测试：`node --test`（30 项：协议、配置、节流、放行回收、高光规则、加密往返、防篡改、扫码解析）。

## 许可与来源

MIT。功能规格来自 [dsh-bili-danmaku-lite](https://github.com/rentaoyan0628-collab/dsh-bili-danmaku-lite)（MIT）；协议层参照 [bilibili-api-python](https://github.com/Nemo2011/bilibili-api)（MIT）与 B站 Web 端公开行为，用 Node 原生 `fetch` / `WebSocket` / `zlib` 重写。
