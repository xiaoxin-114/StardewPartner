# 星露谷陪玩助手（`dsh-stardew-partner`）架构方案与演进路线

> 演进定稿于 2026-12-09：收拢为 **纯 Node.js 24+ 标准 DeepSeek Harness（`dsh`）Cordis 插件包**（单进程、零 Python 运行时、零外部 npm 依赖、零双份模型配置），原生承载《星露谷物语》StarDojo 观察、SQLite 记忆与 SL 时间线回滚、官方 Wiki 查证、实时 `temperature` 对话控制与轻量状态配置面板，并为二期无页面免点击语音（特定词唤醒 + 手柄/键盘按住说双兜底）做好完整结构预留。

---

## 一、总体架构（纯 DSH 插件单进程）

```text
+-----------------------------------------------------------------------+
|  DeepSeek Harness (`dsh web --patch ./cordis.patch.yml` / bundle)     |
|  - 对话 UI / 历史压缩 / KV Prefix Cache / 多模型管理 (Settings->Models)|
|  - 自定义 `stardew-partner` Preset（静态口语人设，移除代码/终端工具）  |
|                                                                       |
|  [dsh-stardew-partner 插件 (src/index.mjs)]                           |
|   ├── 原生工具 (`src/tools.mjs` -> `ctx.tools.register`)              |
|   │     stardew_get_brief / list_saves / observe_game / wiki_*        |
|   │     save_goal / create_reminder / update_reminder / set_preference|
|   │     control / history_search                                      |
|   ├── 采样钩子 (`agent/request` waterfall)                            |
|   │     实时向每轮 `stardew-partner` 对话注入 `temperature`/`maxTokens`|
|   ├── 后台陪伴循环 (`src/companion-loop.mjs`)                         |
|   │     * 轮询 `SMAPI-latest.txt` + StarDojo TCP `127.0.0.1:10783`    |
|   │     * SL 时间线回滚检测、到期提醒、截图降采样 PNG 环形缓存        |
|   │     * 主动时机 `judge` 直接复用 DSH `ctx.llm.stream`              |
|   │     * 空闲核验后通过 `agent.followup` / `agent.inject` 投递       |
|   ├── 本地持久化 (`src/store.mjs` -> Node 24 内置 `node:sqlite` v4)   |
|   └── 轻量状态与配置面板 (`src/status-panel.mjs` -> 127.0.0.1:8766)   |
|         实时查看游戏连接/目标/提醒，热更新 config.json                |
+-----------------------------------------------------------------------+
```

---

## 二、一期设计定稿与关键约束

### 1. 插件化与单进程运行
- **标准 DSH Bundle**：`package.json` 声明 `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`，既可通过 `dsh plugin --profile web add` 安装进任意 DSH profile，也可通过 `run.cmd` 直接 `--patch` 拉起。
- **零外部依赖**：完全基于 Node.js >= 24.9.0 内置模块（`node:sqlite`、`node:net`、`node:zlib`、`node:http`、`fetch`），Windows 下无需 Python、无需 C++ 原生编译。
- **单会话不断流**：每次启动应用自动准备好 `stardew-partner` 会话；游戏过程中换存档或 SL 重读不撕裂会话，通过 `agent.inject` 注入边界标记并在 SQLite 层按 `save_profile_id` 强隔离。

### 2. 统一配置与对话采样参数生效
- **单一热重载配置**：默认位于 `%LOCALAPPDATA%\StardewPartner\config.json`（可通过 `http://127.0.0.1:8766/` 可视化编辑并热生效）。
- **一期文字对话采样控制**：核查 `@deepseek-ai/dsh@0.2.2-rc.5` 源码，`dsh-llm` 的 `GenerateOptions` 原生透传 `temperature`、`maxTokens`、`stop`（不含 `top_p`/`top_k`）。插件通过 `'agent/request'` waterfall 钩子将 `chat.temperature`（及可选 `chat.maxTokens`）实时注入每一轮 `stardew-partner` 模型请求，保证文字对话即时按配置参数生成。
- **无双份模型 Key**：主对话与后台主动 `judge` 均直接复用 DSH 的 **Settings → Models** 凭据体系（`proactive.judgeModel` 留空则复用当前会话模型，也可指定为已配的其他轻量模型）。

### 3. 跨模型工具容错（根治实测 Bug）
- 使用 DSH 原生工具注册接口，保留清晰扁平的 JSON Schema（不再出现 Pydantic schema 清理误删 `title` 属性的缺陷）。
- 所有工具入参统一清洗 `""` / `"null"` / `"none"` / `"undefined"` 等占位字符串；`stardew_create_reminder` 中同时传入 `season + day` 与占位 `relative_days: 0` 时优先采用明确游戏日历；`game_day` 附带有效 `game_hhmm` 时自动按指定时刻触发；无效 `goal_id` 给出明确可执行的纠错指引。

### 4. 游戏时间线回滚（SL Rollback）与截图环形缓存
- 完整保留 v4 SQLite 结构（`save_profiles` 游标、`plan_state_history` 操作流水、`screenshot_frames` 环形索引）：
  - 当 `load_epoch` 变化且游戏时间回退时，自动恢复已触发/过期的游戏内提醒为 `pending`，给刚完成的目标标记 `needs_recheck` 待玩家确认，保留现实时间提醒与全局偏好；
  - 后台按状态变化降采样压缩 StarDojo `ScreenShot`（RGBA → 640×360 PNG），环形保留最近 30 张供二期视觉开放使用。

---

## 三、二期规划目标（Phase 2 Roadmap）

1. **无页面免点击本机语音（双触发兜底 + 连续追问）**
   - 在插件宿主机进程内直接接入本机麦克风与扬声器（彻底摆脱浏览器自动开麦与后台按键限制，`dsh web --no-open` 启动即可直接陪玩）。
   - **双触发入口兜底（均可通过配置独立关闭其中一种，至少保留一种）**：
     - **特定词唤醒（Wake Word）**：本机离线低功耗 KWS（如 Sherpa-ONNX / openWakeWord）监听自定义唤醒词（默认“小星”），不上传云端、零闲置成本；
     - **手柄 / 键盘按住说话（Push-to-Talk）**：Windows 全局热键 / 手柄按键（如 `RightAlt` / `R3`）零误触触发，播报中按一下立即打断。
   - **连续追问窗口**：由 `voice.followUpWindowSeconds`（默认 15 秒）控制，助手回复结束后短暂保持收音，无需每句重复喊唤醒词。
   - **后台主动播报**：到期提醒与主动时机直接推送至本机语音播报队列，边玩游戏边听提醒。
2. **StarDojo Mod 轻量化扩展（C# 端改造）**
   - 直接输出稳定存档唯一标识及按需开关 `ScreenShot` 的轻量观察接口；
   - 挂钩 SMAPI `Warped`、`MenuChanged`、`TimeChanged`、`DayStarted` 事件，主动推送实时事件替代轮询。
3. **多模态视觉理解开放**
   - 接入支持视觉输入的模型后，向模型开放 `stardew_list_screenshots` 与 `stardew_get_screenshot`，实现“看当前农场/箱子/菜单”与“回看刚才那一幕”。
4. **异步旁路记忆提炼**
   - 在空闲间隙异步提炼隐式玩家偏好与跨天游玩总结，降低主对话工具调用频率。
