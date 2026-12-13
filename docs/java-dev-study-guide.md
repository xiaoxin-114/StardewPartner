# 给 Java 开发者的 `StardewPartner` 架构拆解与 AI 时代协作指南

> 这份学习笔记不是逐行代码说明书，而是按 **Java / Spring 后端视角** 提炼出的系统骨架、核心设计取舍、真实踩坑复盘，以及能直接迁移到日常企业级开发与 AI 协作中的工程方法论。
>
> **阅读建议**：按模块花 2~3 小时看核心链路即可；底层胶水代码（PowerShell `winmm.dll` P/Invoke、RFC 6455 WebSocket 帧编解码、Edge 签名算法）只需知道对外契约，无需精读。

---

## 一、先看全局：用 Spring / Java 概念映射整个项目

如果不看 JS 语法，这个项目本质上就是一个**嵌入式事件驱动微服务 + 插件化多模态 Agent 编排器**。

| StardewPartner 模块 | 对应文件 | Java / Spring 工程类比 | 你该关注的重点 |
|---|---|---|---|
| **插件装配清单** | [cordis.patch.yml](../cordis.patch.yml) | Spring Boot `auto-configuration` / `application.yml` | Host 与 Preset 如何做模块隔离 |
| **宿主生命周期与钩子** | [src/index.mjs](../src/index.mjs) | `@Configuration` + `HandlerInterceptor` (AOP) | 不改宿主源码，如何拦截请求与监听响应流 |
| **模式作用域插件** | [src/preset.mjs](../src/preset.mjs) | 子 `ApplicationContext` / 自定义 Bean Scope | 工具可见性隔离 + 动态提示词变量注入 |
| **热配置中心** | [src/config.mjs](../src/config.mjs) | Nacos `@RefreshScope` + `ConfigurationProperties` | 原子写盘、校验兜底、敏感字段脱敏 |
| **领域引擎与后台轮询** | [src/companion-loop.mjs](../src/companion-loop.mjs) | 核心 `@Service` + `@Scheduled` 状态机 | 双时钟模型、快照缓存、主动插话冷却控制 |
| **持久化与回档事务** | [src/store.mjs](../src/store.mjs) | Repository + 事务 + Event Sourcing 流水表 | `plan_state_history` 时间线回滚 + 老库 DDL 兼容 |
| **LLM 工具契约层** | [src/tools.mjs](../src/tools.mjs) | 面向大模型的 Controller / Facade 层 | 极简 Schema + 参数防御清洗 + 纠错式报错 |
| **多厂商音色与情绪适配** | [src/voice/tts-providers.mjs](../src/voice/tts-providers.mjs)、[src/voice/emotion.mjs](../src/voice/emotion.mjs) | Java SPI / 策略模式 + 熔断降级（Fallback） | 统一领域语义映射到 5 种异构协议 |
| **全双工语音编排** | [src/voice/voice-controller.mjs](../src/voice/voice-controller.mjs)、[src/voice/dashscope-stream.mjs](../src/voice/dashscope-stream.mjs) | Reactive Stream / 异步管线 + `CancellationToken` | 单连接全双工、流式剥离标签、`<15ms` 打断 |
| **旁路记忆提炼** | [src/memory-extractor.mjs](../src/memory-extractor.mjs) | `@Async` 异步事件消费者 | 零阻塞主链路、静默沉淀长期偏好 |

### 核心数据流全景图

```mermaid
flowchart LR
  Game["星露谷 + StarDojo (TCP 10783) + SMAPI日志"] --> Runtime["StardewRuntime (companion-loop.mjs)"]
  Runtime <--> Store["SQLite v4 (store.mjs / plan_state_history)"]
  Runtime --> Panel["本地状态配置面板 (127.0.0.1:8766)"]

  Mic["键盘/手柄 PTT + 麦克风 (win-audio-helper.ps1)"] --> VC["VoiceController"]
  VC -->|"WAV -> 文字"| ASR["多厂商 ASR 适配器"]
  ASR -->|"附带 1 行实时状态快照"| Host["DSH Host 插件 (index.mjs)"]
  Host -->|"agent/request 注入 temperature"| LLM["主陪玩 LLM (极速纯文本模型)"]

  LLM -->|"按需调用工具"| Tools["11+2 作用域工具 (tools.mjs)"]
  Tools -->|"vision.model 非空时旁路调用"| VLM["视觉副模型 (VLM Sidecar)"]
  Tools --> Wiki["官方星露谷 Wiki"]
  Tools --> Runtime

  LLM -->|"agent/assistant-stream 增量 Delta"| VC
  VC -->|"EmotionPrefixParser 剥离句首情绪标签"| Duplex["DashScope 全双工 WSS / 分句队列"]
  Duplex -->|"24kHz PCM 直出 / 音频热播放"| Speaker["Windows 常驻 waveOut (win-playback-helper.ps1)"]
  Host -.->|"空闲时异步旁路"| Mem["MemoryExtractor (偏好提炼)"]
```

---

## 二、5 个高 ROI 核心模块精读路线（按推荐顺序）

### 模块 1：IoC 作用域隔离与 AOP 钩子（最容易建立全局观）

**推荐阅读**：[cordis.patch.yml](../cordis.patch.yml)、[src/index.mjs:184-455](../src/index.mjs#L184-L455)、[src/preset.mjs:16-57](../src/preset.mjs#L16-L57)

- **核心问题**：如何在**完全不侵入 DSH 宿主源码、不影响其他默认对话模式**的前提下，给 `星露谷陪玩` 模式挂载专属工具、专属人设、自定义采样参数和语音链路？
- **架构解法（对比 Spring）**：
  1. **双作用域挂载**：
     - `src/index.mjs` 挂在根容器（类似根 `ApplicationContext`），负责全局单例 `StardewRuntime`、后台游戏轮询、配置中心、`8766` 面板和语音进程；
     - `src/preset.mjs` 通过 package export `'dsh-stardew-partner/preset'` 挂在 `preset-stardew-partner` 子容器里（类似子 `ApplicationContext`），它调用 `ctx.tools.register(...)` 注册的工具**天然只对陪玩模式可见**。
  2. **AOP 拦截与事件流**：
     - `ctx.on('agent/request', ...)`（类似 Spring `HandlerInterceptor`）：在请求发给 LLM 之前判断 `isStardewAgent(agent, ctx)`，只给陪玩会话注入 `temperature` / `maxTokens`；
     - `ctx.on('agent/assistant-stream', ...)`（类似响应体 `StreamListener`）：监听模型吐出的每一个 `text-delta` 增量块，实时喂给 `VoiceController.pushStreamDelta(...)`，实现边生成边发声。
- **真实踩坑复盘（#1 与 #2）**：
  - **坑 1（Cordis 严格依赖代理）**：Cordis 像严格的依赖注入容器，没在 `export const inject = [...]` 里声明的可选服务（如 `agentPresets`、`llm`、`attachments`），直接写 `ctx.agentPresets` 会当场抛 `Error: cannot get property "agentPresets" without inject`。**解法**：所有可选服务统一封装为 `ctx.get('agentPresets')`（见 [src/index.mjs:31-36](../src/index.mjs#L31-L36)）。
  - **坑 2（嵌套插件相对路径解析）**：DSH 桌面版只会改写顶层插件相对路径 `./src/index.mjs`，不会改写嵌套在 preset 里的 `./src/preset.mjs`。**解法**：在 `package.json` 的 `exports` 声明 `"./preset": "./src/preset.mjs"`，并在 `cordis.patch.yml` 用包名 `'dsh-stardew-partner/preset'` 引用。

---

### 模块 2：双时钟状态机与 SL 时间线回滚（Java 领域建模精华）

**推荐阅读**：[src/store.mjs:221-265](../src/store.mjs#L221-L265)（老库兼容）、[src/store.mjs:657-740](../src/store.mjs#L657-L740)（回档事务）、[src/companion-loop.mjs:112-147](../src/companion-loop.mjs#L112-L147)（快速快照）

- **核心问题**：《星露谷物语》玩家可以随时退出重进（SL 回档），导致游戏内时间倒流。如果一个“明天提醒收菜”刚触发完、或一个“买鸡舍目标”刚标成完成，玩家读档回到了前一天，状态该如何自洽？
- **架构解法**：
  1. **双时钟隔离**：严格区分**游戏内时间提醒**（`game_day` / `game_at` / `money_ge`）与**现实时间提醒**（`wall_at`，例如“现实 2 分钟后喝水”）。回档绝不影响现实提醒。
  2. **审计流水表驱动回滚（Event Sourcing 思路）**：新增 `plan_state_history` 记录每次计划状态变更对应的 `(load_epoch, game_date_index, game_time_hhmm)`。一旦检测到游戏时间倒退，`rollbackSaveTimeline(...)` 在单个 SQLite 事务（`BEGIN IMMEDIATE ... COMMIT`）中：
     - 把操作时间晚于回档点的游戏内提醒自动恢复为待触发；
     - 把回档前刚标为完成的目标打上 `needs_recheck` 标记（交由陪玩向玩家二次确认，避免误判跨档手动操作）。
  3. **生产级老库自省兼容（`_introspectSchema`）**：早期版本表里有额外非空列（如 `plans.source NOT NULL`）或缺少新列（`preferences.created_at`）。Store 启动时通过 `PRAGMA table_info(...)` 动态自省列结构，写 SQL 时按实有列自适应组装，确保从 `v0.2.0` 到 `v0.6.0` 无损平滑升级。
- **Java 迁移价值**：这和你在 Java 后端处理**资金/订单冲正流水**、**灰度多版本共用同一张数据库表**的工程原则完全一致。

---

### 模块 3：面向大模型的 Tool 契约设计（最值得带回 Java AI 业务）

**推荐阅读**：[src/tools.mjs:18-60](../src/tools.mjs#L18-L60)、[src/tools.mjs:441-532](../src/tools.mjs#L441-L532)

- **核心教训（模型连调 20 次全报错的真实案例）**：
  - 早期在实测中，某个模型反复调用 `stardew_create_reminder` 失败 20 次不肯停，原因有三个：
    1. 传了 `"wall_time_iso": "null"`（字符串 `"null"` 而不是省略字段）和 `"relative_days": 0`；
    2. 省略了本可自动推断的 `scope`；
    3. 报错信息只说“参数校验失败”，没告诉模型应该怎么改。
- **面向 LLM 的工具层 4 条铁律**：
  1. **Schema 极简 + 只用标准子集**：不要嵌套复杂 `anyOf`/`oneOf`，只留扁平基础字段；
  2. **入口宽容清洗（`sanitizeToolArgs`）**：自动把 `"null"` / `"undefined"` / 空字符串洗掉，避免模型习惯性填占位符；
  3. **上下文可推导的字段绝不强求模型填**：比如当前已加载存档时，`scope` 默认推断为 `'save'`，而不是直接抛错打断对话；
  4. **把错误消息当成 Prompt 写**：失败返回里明确写清“缺少哪个字段 + 示例值 + 未用字段请直接省略”，让模型 1 次重试必过，绝不陷入死循环。

---

### 模块 4：多厂商协议适配、LLM 8 情绪联动与降级（SPI + 策略模式）

**推荐阅读**：[src/voice/emotion.mjs:82-260](../src/voice/emotion.mjs#L82-L260)、[src/voice/tts-providers.mjs:21-100](../src/voice/tts-providers.mjs#L21-L100)、[src/config.mjs:43-68](../src/config.mjs#L43-L68)

- **核心问题**：市面上语音厂商协议五花八门——微软 Edge 是私有 WSS + SSML 韵律，火山豆包是 V1/V3 HTTP + 原生 `emotion` 枚举，阿里云百炼同时有 Inference WSS、Realtime WSS 和 HTTP REST 三套接口，OpenAI 用自然语言 `instructions`，离线兜底是 Windows `System.Speech`。如何避免业务代码写满 `if/else`？
- **架构解法**：
  1. **统一注册表（对应 Java SPI）**：`registerTtsProvider(id, adapter)` 把所有厂商统一收敛为标准契约；新增厂商无需改动上层 `VoiceController`。
  2. **统一 8 类内部情绪领域模型**：
     - 上游（LLM）：通过 `buildPersonaAddon` 在语音开启时要求模型句首吐一个标准标签（`[平静]` / `[开心]` / `[紧张]` / `[温柔]` / `[调侃]` / `[心疼]` / `[惊讶]` / `[干练]`）；
     - 中游（流式解析）：`EmotionPrefixParser` 在增量 token 流里安全缓冲前几个字符，拿到标签立即锁死情绪并**剥离方括号**，确保 TTS 绝不把标签念出声；若模型没输出标签，自动降级到 `inferSpeechEmotion`（结合游戏低血/凌晨两点/雨天等实时状态推断）；
     - 下游（厂商翻译）：`mapEmotionForProvider(providerId, emotion)` 把统一情绪翻译成对应厂商参数（百炼 `instruction`、豆包 `emotion`、Edge 语速/音调、系统 TTS 自动忽略）。
  3. **熔断兜底**：任何云端 TTS 异常时，`fallbackToSystem` 自动降级本机系统语音并记录日志，确保陪玩不会突然“失声”。

---

### 模块 5：全双工流式管线、延迟优化与打断控制（异步编排的精髓）

**推荐阅读**：[src/voice/dashscope-stream.mjs](../src/voice/dashscope-stream.mjs)、[src/voice/voice-controller.mjs:540-750](../src/voice/voice-controller.mjs#L540-L750)、[src/index.mjs:107-170](../src/index.mjs#L107-L170)

这一模块集中了我们在 `v0.6.0` 解决的**三大真实体感延迟难题**：

1. **消除 TTS 句间停顿（单连接全双工 + 常驻 `waveOut`）**：
   - 旧方案：按句号切句 → 每句新建一次 WSS/HTTP + 写临时文件 + 冷启动一次 `powershell.exe`（每次冷启动浪费 `0.8~1.2s`，导致句间断层）。
   - 新方案：一轮回复只建 **1 条 WSS**（`DashScopeDuplexSession`），LLM 每吐出几字就 `continue-task` 推送，收到的 24kHz PCM 帧直接通过管道写进常驻 Windows 进程的 `winmm.dll` `waveOutWrite` 队列，全程零临时文件、零冷启动。
2. **消除常见问答的“2 轮 LLM 往返”延迟**：
   - 过去语音问“我现在几点了、有多少钱”，需要 `LLM(决定调 observe) -> 工具 -> LLM(组织语言)` 两次推理。
   - 现在语音消息发出前，`getQuickVoiceContextSnapshot()` 用 10 秒热缓存（或 450ms 快速探针）在消息头拼 1 行 `[本轮实时状态：时间 | 地点 | 金币 | 体力 | 生命]`，80% 的日常问题 **1 轮直接答出**。
3. **解决“快响应文本模型 vs 慢吞吞思考多模态模型”的冲突**：
   - 主对话保持**极速非思考纯文本模型**；仅在需要看游戏画面时，`stardew_get_screenshot` 内部通过 `runHostVisionAnalysis` 临时调用独立的 `vision.model`（VLM），把图片转成纯文本 `visual_description` 喂回主模型。
4. **流式系统的两个经典并发边界（看代码时重点留意）**：
   - **竞态缓冲**：在 `startPcmStream()` 异步就绪前如果已经有 PCM 到达，先暂存 `duplexBufferedPcm`，就绪瞬间按序冲刷，防丢首帧；
   - **级联打断（Barge-in）**：用户按下 PTT 键时，`handlePttSignal(true)` 同步触发 `_abortAllStreamTurns()`（中止 WSS + 标记 cancelled）+ `winPlayback.stop()`（底层 `waveOutReset` 在 `<15ms` 内静音），防止旧回合的残留尾音盖住新对话。

---

## 三、带回日常 Java 工作与 AI 协作的实战心法

### 1. 企业级 AI 落地：永远用“大小模型分工 + 异步旁路”
不要指望一个旗舰思考模型既当快速客服、又看图、又做后台总结。学这个项目的 4 路拆法：
- **主链路**：极速非思考模型 + 必要实时上下文预注入（控首字延迟）；
- **重能力按需副模型**：多模态/深度推理封装在 Tool 内部按需调用，不拖慢日常轮次；
- **非阻塞旁路**：记忆提炼、日志归档、标签分析全走异步队列（类似 Spring `@Async` / MQ）；
- **轻量小裁判**：主动触发/意图路由交给极便宜的小模型做二分类 JSON 判断。

### 2. 用“四层验证”管住 AI，而不是靠肉眼盲信
回看本项目的测试目录 [tests/](../tests/)，为什么后期迭代越跑越稳？
1. **语法与静态检查**（`npm run check`）：每次改动秒级扫全量文件；
2. **核心状态机与边界单测**（`tests/plugin.test.mjs`、`tests/phase2.test.mjs`、`tests/phase3.test.mjs`、`tests/phase4.test.mjs`）：覆盖回档事务、老库兼容、工具异常入参、流式拆分标签、打断清理；
3. **真实宿主容器集成验证**：不要只测 Mock！我们用临时目录装真实 `@deepseek-ai/cordis` + `@deepseek-ai/dsh-tools` 跑加载校验，才彻底消灭了“单测全绿、装进桌面版报错”的问题；
4. **端到端打包产物校验**：校验 `.zip` 里有没有漏掉非 JS 资源（如 `.ps1` 脚本）。

在你的 Java 工作中，同样应该把审查精力从“逐行看 AI 写的 CRUD”转向：**把关领域模型、数据库迁移兼容性、并发/打断边界、以及要求 AI 补齐真实 Spring Context / Testcontainers 集成测试**。

### 3. 避免沦为“纯传话筒”的 3 个协作习惯
1. **动工前先对齐契约，不急着写代码**：要求 AI 先列出数据流、关键状态表结构、失败降级路径和方案取舍（就像一期讨论 SL 回滚和四期拆视觉副模型那样），你来拍板。
2. **大需求交付后，索要“架构变更导读”**：只看“新增了哪些状态、数据怎么流转、为什么没选另一种方案”，10 分钟保持对全局的掌控。
3. **遇到 Bug 多问一句“根因与防复发机制”**：不只满足于修通报错，而是顺手补一条回归单测或机制约束（例如把 `ctx.get(...)` 写进审计检查），让 AI 和你一起越用越稳。

---

## 四、附：2 小时高效精读清单（打勾即通关）

- [ ] **15 min**：通读 [cordis.patch.yml](../cordis.patch.yml) + [src/preset.mjs](../src/preset.mjs) + [src/index.mjs:184-455](../src/index.mjs#L184-L455)（理解插件隔离与钩子拦截）
- [ ] **25 min**：看 [src/store.mjs:221-265](../src/store.mjs#L221-L265) 与 [src/store.mjs:657-740](../src/store.mjs#L657-L740)（理解老库兼容与 SL 时间线回滚事务）
- [ ] **20 min**：看 [src/tools.mjs:18-60](../src/tools.mjs#L18-L60) 与 [src/tools.mjs:441-532](../src/tools.mjs#L441-L532)（理解 LLM 工具防呆清洗与视觉副模型解耦）
- [ ] **25 min**：看 [src/voice/emotion.mjs:82-260](../src/voice/emotion.mjs#L82-L260) 与 [src/voice/tts-providers.mjs:21-100](../src/voice/tts-providers.mjs#L21-L100)（理解 8 情绪流式剥离与多厂商 SPI 适配）
- [ ] **35 min**：看 [src/voice/dashscope-stream.mjs](../src/voice/dashscope-stream.mjs) 与 [src/voice/voice-controller.mjs:540-750](../src/voice/voice-controller.mjs#L540-L750)（理解单连接全双工、竞态缓冲与 Barge-in 打断）
- [ ] **加分项**：跑一次 `npm test`，对照 [tests/phase4.test.mjs](../tests/phase4.test.mjs) 看怎么为异步流式系统写零 flakiness 的单元测试。
