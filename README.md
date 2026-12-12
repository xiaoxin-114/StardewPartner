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

## 语音陪玩指南（三期多厂商协议 + 动态情绪 + 流式分句）

在 **`http://127.0.0.1:8766/`** 中打开「启用本机语音陪玩」并保存即热生效（Windows 下自动通过系统内置 `winmm.dll` / `user32.dll` / `XInput` 监听麦克风与全局键盘/手柄，游戏全屏同样有效）：

1. **多厂商 TTS 协议（按配置自由切换，彻底告别系统人机声）**：
   - **微软 Edge 免费神经语音（`edge`，默认推荐，零 API Key）**：内置晓晓 / 晓伊 / 云希 / 云健 / 云扬等高质量中文神经音色，开箱点「测试语音播报」直接能听；
   - **火山引擎 · 豆包语音大模型（`doubao`）**：同时支持 V1（AppID + Token + Cluster）与 V3（Seed-TTS 2.0），原生透传多情感标签 `emotion` 与强度 `emotion_scale`；
   - **阿里云百炼 · DashScope（`dashscope`）**：支持 `qwen3-tts-flash` / `qwen-tts` 与 `cosyvoice-v3.5-flash` HTTP REST；
   - **OpenAI 兼容（`openai`）**：支持 OpenAI `gpt-4o-mini-tts`（透传自然语言语气 `instructions`）、硅基流动 `CosyVoice2`、智谱 `glm-tts`（自动切 `wav`）与本地 Fish-Speech / GPT-SoVITS；
   - **系统自带语音（`system`）**：作为纯离线兜底（开启「断网自动回退」后云端异常自动降级）。
2. **游戏状态动态情绪联动（无侵入）**：结合当前实时游戏状态（如凌晨 0:30 后、矿洞残血 → 紧张催促；大丰收/升级 → 开心激动；雨夜闲聊 → 温柔轻声）与搭子风格自动映射各厂商情绪参数，不在 DSH 聊天记录中插入任何多余标签。
3. **流式分句低延迟播报 + 随时打断**：监听 `agent/assistant-stream` 边生成边按标点切句并**并发预合成**，首句生成完毕立刻发声；播报中按下键盘/手柄按住说按键（如右 `Alt` / 手柄 `R3`）立刻清队列打断（Barge-in）。
4. **多厂商 ASR（语音转文字）**：支持按配置切换 `openai`（硅基流动 / OpenAI / 本机 Whisper）、`zhipu`（智谱 `glm-asr-2512`）、`dashscope`（百炼）与 `doubao`（豆包 Flash ASR），面板内置一键快捷预设。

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
