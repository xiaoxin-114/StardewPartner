# 星露谷陪玩助手（`dsh-stardew-partner`）

面向 Windows 玩家的《星露谷物语》中文陪玩插件，基于 **DeepSeek Harness（`dsh`）** 单进程 Cordis 插件架构构建：无需 Python 运行时，无需维护两套模型配置。直接通过 Node.js 24+ 内置能力（`node:sqlite`、`node:net`、`node:zlib`、`fetch`）连接原版 StarDojo 与 SMAPI 日志，提供实时游戏观察、按存档隔离与 SL 时间线回滚的目标/提醒/偏好记忆、官方 Wiki 查证、主动陪伴触发，以及实时生效的对话采样参数（`temperature` / `maxTokens`）与轻量状态配置面板。

详细架构与二期语音演进路线见：[docs/architecture-and-roadmap.md](docs/architecture-and-roadmap.md)。

---

## 快速开始（Windows / macOS / Linux）

### 前置依赖
1. **Node.js >= 24.9.0**（自带 `node:sqlite` 与 `npx`，无需安装 Python）。
2. Steam + SMAPI + 原版预编译 StarDojo Mod（默认本机端口 `10783`）。

### 方式 A：直接运行（推荐）
1. 在项目根目录运行一次 `setup.cmd`（验证 Node.js >= 24.9.0 并初始化默认配置文件 `config.json`）。
2. 运行 `run.cmd`（或 `npm start`）：
   - 将拉起 `dsh web --patch ./cordis.patch.yml` 并自动加载 `stardew-partner` 人设与全部原生工具；
   - 在 DSH 网页端的 **Settings → Models** 中配置任意你想用的模型（DeepSeek、智谱 GLM、OpenAI、Anthropic、Ollama 等均可）；
   - 打开插件内置的状态与配置面板 **`http://127.0.0.1:8766/`**，可实时查看游戏连接状态、当前存档、活跃目标/提醒/偏好，并在线调整 `temperature`、`maxTokens`、主动陪伴开关等参数（保存即对下一轮 DSH 文字对话热生效）。

### 方式 B：作为标准 DSH 插件包安装到现有 Profile
本项目已按标准 DSH Bundle 规范在 `package.json` 中声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，可直接通过 DSH 插件管理器安装到任意 profile：
```sh
dsh plugin --profile web add /path/to/StardewPartner
```

---

## 统一配置说明

配置文件默认位于 `%LOCALAPPDATA%\StardewPartner\config.json`（macOS 为 `~/Library/Application Support/StardewPartner/config.json`，支持环境变量 `STARDEW_PARTNER_DATA_DIR` 覆写），修改保存或通过 `http://127.0.0.1:8766/` 提交均会立即热生效：

| 配置段 | 说明 |
| --- | --- |
| `chat` | `temperature`（0.0~2.0，默认 `0.7`）、`maxTokens`（可选上限）、`extraPersona`。通过 DSH `'agent/request'` 钩子直接作用于每一轮 `stardew-partner` 对话（注：当前 DSH `0.2.2-rc.5` 原生只支持 `temperature`/`maxTokens`/`stop`）。 |
| `game` | StarDojo `host` / `port`（默认 `10783`）、`smapiLogPath`、轮询周期 `pollSeconds`、后台 PNG 截图缓存开关与环形上限。 |
| `proactive` | 主动陪玩插话总开关 `enabled`、临时静音 `quiet`、冷却秒数 `cooldownSeconds`、可选 `judgeModel`（留空则直接复用当前 DSH 会话模型，无需配第二份 Key）。 |
| `panel` | 轻量状态与配置面板开关与端口（默认 `http://127.0.0.1:8766`）。 |
| `voice` | 二期语音触发预留配置：`wakeWord`（特定词唤醒）与 `pushToTalk`（手柄/键盘按住说）双入口兜底，支持独立关闭其中一种，并配置 `followUpWindowSeconds` 连续追问窗口。 |

---

## 本地开发与测试

```sh
npm run check
npm test
npm run package:windows
```
