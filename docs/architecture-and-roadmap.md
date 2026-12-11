# 星露谷陪玩助手（`dsh-stardew-partner`）架构方案与演进路线

> 二期已落地于 2026-12-11：纯 Node.js 24+ 标准 DeepSeek Harness（`dsh`）单进程 Cordis 插件包（零 Python、零外部 npm 依赖、零 C++ 原生编译），完整覆盖一期记忆/SL 回滚/游戏观察与二期免点击本机语音、多模态截图工具、异步旁路记忆提炼及 Mod 事件推送接口。

---

## 一、总体架构（Host + Preset 双作用域单进程插件）

```text
+-----------------------------------------------------------------------+
|  DeepSeek Harness（DSH 桌面版 / `dsh web`）                           |
|  - 多模式严格隔离：不改动 DSH 默认模式与其他模式                      |
|  - 独立 `stardew-partner` Preset（静态口语人设 + 压缩 + 11+2 作用域工具）|
|                                                                       |
|  [Host 插件: src/index.mjs]                                           |
|   ├── 统一热重载配置 (`src/config.mjs` -> config.json)                |
|   ├── 采样钩子 (`agent/request` -> 仅 stardew-partner 注入 temperature)|
|   ├── 后台陪伴循环 (`src/companion-loop.mjs`)                         |
|   │     * SMAPI 日志 + StarDojo TCP 10783 + PNG 环形截图缓存          |
|   │     * SL 时间线回滚、到期提醒、主动时机 judge (复用 ctx.llm)      |
|   │     * 接收未来 C# Mod 事件推送 (`POST /api/game-event`)           |
|   ├── 本地持久化 (`src/store.mjs` -> Node 24 内置 `node:sqlite` v4)   |
|   ├── 本机语音运行时 (`src/voice/*`)                                  |
|   │     * Windows 零编译 PowerShell+C# 辅助 (winmm/user32/XInput)     |
|   │     * 双触发兜底：本机 VAD+ASR 唤醒词 / 全局键盘&手柄 PTT + 打断  |
|   │     * 连续追问窗口 + 系统自带/OpenAI 兼容 TTS 播报回复与提醒      |
|   ├── 异步旁路记忆提炼 (`src/memory-extractor.mjs`, 复用 ctx.llm)     |
|   └── 本地状态与调试面板 (`src/status-panel.mjs` -> 127.0.0.1:8766)   |
|                                                                       |
|  [Preset 作用域插件: src/preset.mjs]                                  |
|   └── 注册 11 个核心工具 + 2 个按 `vision.enabled` 条件开放的截图工具  |
+-----------------------------------------------------------------------+
```

---

## 二、已落地能力清单

### 一期能力（稳定运行）
1. **标准 DSH Bundle 与模式隔离**：通过 `src/preset.mjs` 在 `preset-stardew-partner` 作用域内注册工具，并通过 `ctx.agentPresets.presetForSession` + `agent-preset/selected` 跟踪桌面版空白会话切换。
2. **统一配置与实时采样注入**：`config.json` 与 `http://127.0.0.1:8766/` 面板热更新，通过 `'agent/request'` 钩子将 `temperature` / `maxTokens` 实时应用于每一轮 `stardew-partner` 文字/语音对话。
3. **跨模型工具容错与 `v0.2.0` 旧库兼容**：兼容 `v0.2.0` SQLite 完整表结构与约束，清洗 `"null"`/`""` 占位符，优先明确日历不被 `relative_days=0` 覆盖，自动推断省略的 `scope`。
4. **SL 时间线回滚与截图环形缓存**：`plan_state_history` 流水表驱动回档自动恢复游戏内提醒与目标待核对，RGBA 画面降采样压缩为 640×360 PNG 环形保留最近 30 张。

### 二期能力（本轮落地）
1. **无页面免点击本机语音（`src/voice/`）**
   - `win-audio-helper.ps1`：基于 Windows 内置 `winmm.dll`（16kHz 单声道 PCM 采集）、`user32.dll`（全局键盘热键）与 `XInput`（全局手柄按键），星露谷全屏时依然有效；
   - **双触发兜底**：特定词唤醒（本机能量 VAD 静音零开销 + OpenAI 兼容 ASR 识别，支持一句话唤醒与两段唤醒）与全局键盘/手柄按住说（支持播报中一键打断），均可独立关闭其中一种；
   - **连续追问窗口**（默认 15 秒）与 **TTS 自动播报**（内置 Windows `System.Speech` / macOS `say` 零配置兜底 + OpenAI 兼容 `/audio/speech` 高品质语音），助手回复与后台到期提醒自动念出；
   - 面板内置「测试语音播报」「停止播报」「模拟唤醒词输入」调试入口。
2. **多模态视觉理解开放（`vision.enabled`）**
   - 开启后向 `stardew-partner` 开放 `stardew_list_screenshots` 与 `stardew_get_screenshot`，通过 DSH `ctx.attachments.saveImage` 转为原生 `image` ContentBlock 交给视觉模型查看。
3. **异步旁路记忆提炼（`memory.autoExtract`）**
   - 监听 `agent/assistant-stream` 最终文本回复，在空闲间隙异步调用 `ctx.llm` 提炼隐式长期偏好并静默保存，不增加主回复延迟。
4. **StarDojo C# Mod 推送事件接收口**
   - `POST http://127.0.0.1:8766/api/game-event` 接收自定义 C# Mod 的轻量事件推送并防抖触发即时 `pollOnce()`。

---

## 三、后续可选增强（三期方向，待二期 `v0.4.0` Windows 实测跑稳后推进）
1. **TTS 动态情绪与语气联动（语音沉浸感核心）**
   - 结合游戏实时状态/事件（如矿洞残血、临近凌晨 2 点 → `urgent`；钓到大鱼、节日、升级、大丰收 → `excited`；睡前、雨天闲聊 → `gentle` 等）与/或 LLM 对话语境情绪信号，动态切换每轮语音播报的情绪与语速；
   - 建立统一的情绪映射适配层：对支持自然语言指令的模型（如 OpenAI `gpt-4o-mini-tts` / CosyVoice2）映射为 `instructions`；对支持情感标签的模型（如豆包 TTS）映射为 `emotion` 枚举与强度；对不支持的引擎（如 Windows `system` TTS）自动降级忽略；
   - 避免情绪标签污染 DSH 聊天界面原始文本（优先采用基于游戏事件的无侵入推断，或不破坏阅读体验的极简方式）。
2. **多厂商 ASR / TTS 协议可扩展适配层（按配置切换）**
   - 抽象统一的 ASR / TTS Provider 协议接口，通过 `config.json` / 配置面板中的 `provider`（及对应协议参数）自由切换不同厂商实现，而无需改动上层 `VoiceController` 状态机；
   - 支持按需扩展非 OpenAI 标准协议的各主流厂商与本地引擎：如 OpenAI 兼容协议、智谱 BigModel（`glm-asr` / `glm-tts`）、火山引擎/豆包语音大模型（WebSocket/HTTP 专属协议与多情感标签）、阿里云百炼/DashScope（CosyVoice / Paraformer）、讯飞、Azure/Edge-TTS 以及本地语音服务。
3. **三期语音沉浸感关联扩展（备选）**
   - **流式分句 TTS 播报**：边生成边按标点切句合成播放，降低首字发声延迟；
   - **搭子人设预设**：风格 Prompt + 音色 + 默认情绪一键切换。
4. **StarDojo C# Mod 轻量化源码改造**（独立 C# SMAPI 工程）：挂钩 SMAPI `Warped` / `MenuChanged` / `TimeChanged` / `DayStarted` 推送至 `/api/game-event`，按需关闭默认截图载荷以进一步降低游戏内传输开销。
5. **可选独立本地离线 KWS（Sherpa-ONNX 守护进程）**：如需在无本地 Whisper 服务时也实现零云端 ASR 的纯本地唤醒词检测，可作为可选独立侧车接入现有 `VoiceController`。
