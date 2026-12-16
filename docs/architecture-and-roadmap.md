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

## 三、三期已落地能力（`v0.5.0`，2026-12-12）
1. **可插拔多厂商 ASR / TTS 协议适配层（`src/voice/tts-providers.mjs` & `asr-providers.mjs`）**
   - TTS 原生支持按配置切换：`edge`（纯 Node 24 零依赖微软 Edge V2 免费神经语音，替代系统人机声作为默认首选）、`doubao`（火山引擎豆包 V1 & V3 HTTP，支持原生 `emotion` / `emotion_scale`）、`dashscope`（阿里云百炼 Qwen-TTS & CosyVoice HTTP REST）、`openai`（OpenAI `gpt-4o-mini-tts` 含 `instructions` / 硅基流动 / 智谱 `glm-tts` / 本地服务）及 `system` 离线兜底；
   - ASR 原生支持按配置切换：`openai` / `zhipu` / `dashscope` / `doubao` Flash ASR。
2. **TTS 动态情绪与语气联动（`src/voice/emotion.mjs`）**
   - 基于游戏实时状态（凌晨 0:30+、矿洞低血、雨夜）与回复语境无侵入推断 6 类标准情绪（`neutral` / `excited` / `urgent` / `gentle` / `playful` / `serious`），自动映射至豆包情感枚举、OpenAI/百炼自然语言指令、Edge 韵律微调或系统语速平滑降级，零污染 DSH 聊天记录。
3. **流式分句低延迟播报与人设音色联动（`src/voice/stream-speaker.mjs`）**
   - `SentenceChunker` 接入 `agent/assistant-stream` 增量流式切句，配合 `TtsPlayer` 并发预合成队列显著降低首字发声延迟；PTT 按下立即清空队列打断；4 套搭子风格预设支持联动推荐神经音色与默认情绪。

---

## 四、四期已落地能力（`v0.6.0`，2026-12-13）
1. **单连接全双工 WSS 语音流 + Windows 常驻 `waveOut` 直出（`src/voice/dashscope-stream.mjs` & `win-playback-helper.ps1`）**
   - 阿里云百炼 `qwen-audio-3.1-tts-flash` / `cosyvoice-*`（`/api-ws/v1/inference`）与 `*-realtime`（`/api-ws/v1/realtime`）支持**单连接全双工流式合成**：一整轮回复只建立 1 条 WSS 连接，LLM 每产出一个文本片段即 `continue-task` / `input_text_buffer.append` 推送，收到 24kHz 16-bit PCM 二进制音频帧立即写入 Windows 常驻 `winmm.dll` `waveOut` 音频队列，彻底消除句间断层与每句冷启动 `powershell.exe` 延迟；Edge/豆包/OpenAI 也复用同一常驻进程的 `PLAY_FILE` 通道，PTT 按下通过 `waveOutReset` 实现 `<15ms` 即时打断。
2. **LLM 驱动 8 类标准情绪联动（`src/voice/emotion.mjs` & `src/config.mjs`）**
   - 扩展至 8 类标准情绪（`neutral` / `excited` / `urgent` / `gentle` / `playful` / `sympathetic` / `surprised` / `serious`）；在 `buildPersonaAddon` 中动态注入句首单标签指令，由流式 `EmotionPrefixParser` 增量解析并在送入 TTS 前自动剥离标签，精准驱动百炼 `instruction`、豆包 `emotion`、OpenAI `instructions` 与 Edge 韵律参数；未输出标签时无缝回退至游戏状态+文本推断。
3. **语音提问附带本轮实时状态快照（`voice.attachLiveContext`）**
   - `CompanionRuntime.getQuickVoiceContextSnapshot()` 在发送语音转写文本前附带紧凑 1 行 `[本轮实时状态：时间/地点/金币/体力/生命]`（命中 10s 缓存或 450ms 快速观察），让常见游戏状态问答在 1 轮 LLM 调用内直接回复，免去 `stardew_observe_game` 工具往返。
4. **主对话与视觉副模型解耦（`vision.model`）**
   - 支持为 `stardew_get_screenshot` 配置独立 `vision.model`（`provider/model`），通过 DSH `ctx.get('llm').stream()` 携带原生 `ImageBlock` 旁路调用视觉模型，仅将纯文本 `visual_description` 返回给主会话，使主陪玩会话可以始终运行极速无思考文本模型。

---

## 五、已落地能力（`v0.7.0` ~ `v0.8.0`，2026-12-13 ~ 2026-12-16）
1. **StarDojo Mod v1.2.0 深度对接（`v0.7.0` ~ `v0.7.2`）**：按需单帧截屏 `capture_screenshot%<maxWidth>`、`get_config%` / `set_config%<base64_json>` 热配置同步、事件推送直用轻量快照（免定时轮询）、打通 `npcs` 好感度 / 商店真购买价 / `weather` 天气 / `MaxHealth` / `MaxStamina` / `SaveFolderName`。
2. **通用联网搜索接入 & 下线冗余直连 Wiki 工具（`v0.7.3` ~ `v0.8.0`）**：在 `stardew-partner` Preset 中按官方规范挂载 `tool-web`（`@deepseek-ai/dsh-tool-web`，`searchTimeoutMs: 60000`），并移除受 Cloudflare 403 拦截的 `stardew_wiki_search` / `stardew_wiki_read`（核心工具精简至 9 个）。
3. **提示词 SSOT 去重与默认人设可视化可编辑（`v0.8.0`）**：将 `cordis.patch.yml` 中的默认身份与“活人感”说话风格抽为动态变量 `{{stardew_base_persona}}`（`chat.basePersona`），在 `8766` 面板支持全文热编辑与一键恢复默认；单工具参数细则收敛回 `src/tools.mjs` Schema。
4. **双向语音情绪增强与百炼模型族能力档案（`v0.8.0`）**：
   - **TTS 通用三维声学 + 百炼模型能力档案**：`src/voice/emotion.mjs` 实现 8 情绪三维声学参数（`rate` / `pitch` / `volume`）与高对比度导演指令；`dashscope` 适配器按 `resolveDashScopeModelProfile` 分发：`qwen-audio-3.1-*` 支持高对比度自由 `instruction` + 可选开关细粒度副语言标签（`[excited]`/`[giggles]`/`[sighing]`/`[gasp]`），`cosyvoice-*` 自动切官方固定句式，`qwen3-tts-*-realtime` 按 `instruct` 能力透传；8766 面板支持自填试听台词分情绪 AB 对比与参数日志。
   - **ASR 听情绪共情**：`src/voice/asr-providers.mjs` 解析百炼 `qwen3-asr-flash` `annotations[].emotion`（7 类情绪）及 `SenseVoiceSmall` `<|HAPPY|>`/`<|LAUGHTER|>` 等标签，自动在用户语音前附带 `[玩家语气：...]` 给主模型共情。
5. **视觉副模型 `maxTokens` 可配置 & 卸载防 `EPIPE`（`v0.7.1`）**：开放 `vision.maxTokens` 配置项，加固常驻音频进程 `dispose()` 管道关闭流程。

---

## 六、后续可选扩展方向
1. **更多全双工 TTS/ASR 厂商与可选离线 KWS**：按需接入豆包双向 WSS、MiniMax Speech-02、讯飞 WebSocket，以及可选本地 Sherpa-ONNX 唤醒词守护进程。
2. **离线《星露谷 1.6》静态数据索引**：如需零延迟离线查原版价格/NPC 喜好，可按需挂载轻量本机 JSON 静态表替代网络往返。
