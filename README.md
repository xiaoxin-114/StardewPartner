# 星露谷陪玩助手（`dsh-stardew-partner`）

面向 Windows 玩家的《星露谷物语》中文陪玩插件，基于 **DeepSeek Harness（`dsh`）** 单进程 Cordis 插件架构构建：零 Python 运行时、零外部 npm 依赖、零 C++ 原生编译。支持 **DSH 桌面版** 与 **`dsh web`**，提供多模式严格隔离的 `星露谷陪玩（stardew-partner）` 专属模式，完整集成实时游戏观察、SQLite v4 记忆与 SL 回滚、官方 Wiki 查证、本机免点击语音陪玩（唤醒词 + 手柄/键盘按住说双兜底）、多模态截图工具与异步记忆提炼。

详细架构见：[docs/architecture-and-roadmap.md](docs/architecture-and-roadmap.md)。

---

## 快速开始

### 前置依赖
1. **Node.js >= 24.9.0**（使用 `dsh web` 或本地开发时；DSH 桌面版已自带内置运行时）。
2. Steam + SMAPI + 原版预编译 StarDojo Mod（默认本机端口 `10783`）。

### 方式 A：安装在 DSH 桌面版（推荐）
1. 打开 **DSH 桌面版** → 进入 **插件（Plugins）** 管理页 → 安装来源填写：`github:xiaoxin-114/StardewPartner`。
2. 彻底重启桌面版后，在新建对话的模式下拉菜单中选择 **`星露谷陪玩`（`stardew-partner`）**（其他默认/编程模式完全不受影响）。
3. 浏览器打开 **`http://127.0.0.1:8766/`** 查看实时游戏连接状态、目标/提醒，并在线热调整 `temperature`、**搭子说话风格与自定义补充提示词**、语音开关、ASR/TTS（内置智谱 / 硅基流动 / 本机 Whisper 一键预设）、视觉与记忆参数。

### 方式 B：独立运行 `dsh web`
1. 解压发布包后运行一次 `setup.cmd`，再运行 `run.cmd`（或 `npm start`）。
2. 在 DSH 网页端的 **Settings → Models** 配置任意你偏好的模型（DeepSeek、智谱 GLM、OpenAI、Anthropic、Ollama 等）。

---

## 二期本机免点击语音使用指南

在 **`http://127.0.0.1:8766/`** 中打开「启用本机免点击语音陪玩」并保存即热生效（Windows 下自动通过系统内置 `winmm.dll` / `user32.dll` / `XInput` 监听麦克风与全局键盘/手柄，游戏全屏同样有效）：

1. **双触发兜底（可独立关闭其中一种）**：
   - **特定词唤醒（Wake Word）**：本机实时能量 VAD 过滤静音（静音零网络请求），支持一句话唤醒（例如“**小星，我现在有多少钱？**”）或先喊“**小星**”听到提示音后再提问；
   - **键盘 / 手柄按住说（Push-to-Talk）**：支持右 `Alt` / 鼠标侧键 / 手柄 `R3` / `L3` / `Select` 等全局按键，**播报中按下立刻打断（barge-in）**；
   - **连续追问窗口**：助手语音回复结束后默认保持 15 秒听筒开启，直接追问无需重复喊唤醒词。
2. **ASR（语音转文字）**：填写任意 OpenAI Whisper 兼容地址即可（如硅基流动 `https://api.siliconflow.cn/v1` 配 `FunAudioLLM/SenseVoiceSmall`、智谱 `glm-asr`，或本机部署的 `faster-whisper` / `whisper.cpp`）。
3. **TTS（语音播报）**：默认 `system` 模式直接调用 Windows 内置中文语音（**零配置免费兜底**），也可切为 `openai` 接入硅基流动 CosyVoice / OpenAI TTS / 本机 TTS。助手回复与后台到期提醒会自动语音念出。

---

## 其他二期特性
- **多模态视觉看图（`vision.enabled`）**：使用视觉模型时在 `8766` 面板勾选开启，将向 `stardew-partner` 开放 `stardew_list_screenshots` 与 `stardew_get_screenshot`（自动存入 DSH 图片附件供模型直接查看当前屏幕或历史截图）。
- **异步旁路记忆提炼（`memory.autoExtract`）**：对话空闲时异步提炼未记录的长期偏好，不影响主回复速度。
- **C# Mod 推送事件接口**：`POST http://127.0.0.1:8766/api/game-event` 可接收未来自定义 SMAPI Mod 推送的 `warped` / `menu_changed` / `day_started` 事件并立即触发观察。

---

## 本地开发与测试

```sh
npm run check
npm test
npm run package:windows
```
