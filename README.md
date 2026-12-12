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

## 语音陪玩指南（全双工 WSS 实时播报 + 8 类 LLM 情绪联动 + 多厂商协议）

在 **`http://127.0.0.1:8766/`** 中打开「启用本机语音陪玩」并保存即热生效（Windows 下自动通过系统内置 `winmm.dll` / `user32.dll` / `XInput` 监听麦克风、全局键盘/手柄，并通过常驻 `waveOut` 引擎直出实时 PCM 音频流，彻底消除句间冷启动停顿，游戏全屏同样有效）：

1. **多厂商 TTS 协议（按配置自由切换，告别系统人机声与句间卡顿）**：
   - **阿里云百炼 · DashScope（`dashscope`，全双工零停顿推荐）**：`qwen-audio-3.1-tts-flash` / `cosyvoice-*` 走单连接全双工 `/api-ws/v1/inference` WSS（`qwen3-tts-flash-realtime` 走 `/api-ws/v1/realtime`），一轮回复只建 1 条 WSS 连接，边生成文字边向 Windows `waveOut` 实时送入 24kHz PCM 音频流，无句间切分停顿，且原生支持自由情绪 `instruction`；同时保留 `qwen3-tts-flash` HTTP 兼容；
   - **微软 Edge 免费神经语音（`edge`，免费零 API Key 推荐）**：内置晓晓 / 晓伊 / 云希 / 云健 / 云扬等高质量中文神经音色，通过常驻音频进程热播报，开箱点「测试语音播报」直接能听；
   - **火山引擎 · 豆包语音大模型（`doubao`）**：同时支持 V1（AppID + Token + Cluster）与 V3（Seed-TTS 2.0），原生透传多情感标签 `emotion` 与强度 `emotion_scale`；
   - **OpenAI 兼容（`openai`）**：支持 OpenAI `gpt-4o-mini-tts`（透传自然语言语气 `instructions`）、硅基流动 `CosyVoice2`、智谱 `glm-tts`（自动切 `wav`）与本地 Fish-Speech / GPT-SoVITS；
   - **系统自带语音（`system`）**：作为纯离线兜底（开启「断网自动回退」后云端异常自动降级）。
2. **LLM 驱动 8 类标准情绪联动**：开启「LLM 句首标准情绪标签」后，主模型按语境自动在回复开头选择 `[平静]` / `[开心]` / `[紧张]` / `[温柔]` / `[调侃]` / `[心疼]` / `[惊讶]` / `[干练]`，流式送入 TTS 前自动剥离方括号标签并映射给对应 TTS 引擎；若模型未输出标签，自动回退至游戏实时状态 + 文本语境推断。
3. **语音直连低延迟优化（省 1 轮工具调用）**：开启「语音附带本轮实时状态」（默认开）后，语音提问自动附带紧凑 1 行 `[本轮实时状态：时间/地点/金币/体力/生命]`，问时间、钱、位置、体力等问题可直接 1 轮答出；播报中按下键盘/手柄按住说按键（如右 `Alt` / 手柄 `R3`）立刻触发 `waveOutReset` 在 `<15ms` 内打断（Barge-in）。
4. **多厂商 ASR（语音转文字）**：支持按配置切换 `openai`（硅基流动 / OpenAI / 本机 Whisper）、`zhipu`（智谱 `glm-asr-2512`）、`dashscope`（百炼 `qwen3-asr-flash`）与 `doubao`（豆包 Flash ASR），面板内置一键快捷预设。

---

## 其他核心特性
- **主对话与视觉解耦（`vision.enabled` + `vision.model`）**：开启视觉工具并配置 `vision.model`（如 `zai/glm-4.6v-flash` 或 `openai/gpt-4o-mini`）后，主陪玩会话可以始终使用极速无思考纯文本模型保证语音秒回；仅在玩家要求“帮我看看屏幕上这是什么/布局怎么样”时，由 `stardew_get_screenshot` 内部临时调用视觉副模型看图并返回纯文本描述给主模型。留空 `vision.model` 时则直接返回原生图片附件给主模型。
- **异步旁路记忆提炼（`memory.autoExtract`）**：对话空闲时异步提炼未记录的长期偏好，不影响主回复速度。
- **C# Mod 推送事件接口**：`POST http://127.0.0.1:8766/api/game-event` 可接收未来自定义 SMAPI Mod 推送的 `warped` / `menu_changed` / `day_started` 事件并立即触发观察。

---

## 本地开发与测试

```sh
npm run check
npm test
npm run package:windows
```
