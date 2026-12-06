# 星露谷陪玩助手（StardewPartner）架构方案与演进路线

> 确立于 2026-12-06：以 **DeepSeek Harness（`dsh`，不二开源码）** 接管对话循环、上下文压缩与前缀缓存，以 **Python 本地领域服务（MCP + 事件控制面）** + **极薄 Cordis 桥接插件** 承载《星露谷物语》存档识别、SL 时间线回滚、记忆存储、官方 Wiki 查证与主动陪伴触发。

---

## 一、总体架构选型（方案 A）

```text
+-------------------------------------------------------------------+
|  DeepSeek Harness (`dsh web --patch dsh/stardew.cordis.patch.yml`) |
|  - 对话 UI / 历史压缩 / KV Prefix Cache / 模型适配器               |
|  - 自定义 `stardew-partner` Preset（静态口语人设，裁剪全部编程工具）|
|  - `@deepseek-ai/dsh-mcp-client`  <---->  http://127.0.0.1:8766/mcp|
|  - 薄 Cordis 插件 (`dsh/stardew-bridge.mjs`)                      |
|      * 启动/切话注入初始档案，追踪 agent idle/running 状态         |
|      * 轮询 Python 事件总线，二次核验后通过 followup/inject 投递   |
+------------------------------+------------------------------------+
                               |
                               v
+-------------------------------------------------------------------+
|  Python 本地领域与控制服务 (`stardew_partner.companion_service`)   |
|  - Streamable HTTP MCP Server (`POST /mcp`) + Bridge API (`/bridge/*`)|
|  - 游戏数据源：`SMAPI-latest.txt`（存档唯一目录名 & load_epoch）    |
|               + StarDojo `127.0.0.1:10783` (`observe_v2%3`)       |
|  - SQLite (`store.py` v4)：目标/提醒/偏好/时间线流水/截图环形缓存   |
|  - 低频后台观察循环：SL 回滚检测、到期提醒、judge 判定、截图落盘    |
|  - 官方 Wiki 查询与本地缓存 (`source_wiki.py`)                     |
+-------------------------------------------------------------------+
```

---

## 二、一期设计定稿与关键约束

### 1. 运行形态与会话生命周期
- **不二开 `dsh` 源码**：通过 `dsh/stardew.cordis.patch.yml` 注册独立 Preset（`stardew-partner`），关闭 `tool-bash`、`tool-pwsh`、`tool-fs`、`tool-subagent`、`tool-workflow` 等代码开发工具，并替换掉 `dsh-base` 的编程系统提示词。
- **单项目单会话不断流**：`dsh` 只开 1 个固定工作区。**每次启动陪玩应用开启一次新会话；游戏过程中换存档或 SL 重读不新建、不撕裂 `dsh` 会话**（天然兼容未来 `dsh-realtime-voice` 的 `sessionId` 1:1 通话绑定），由后台向会话追加切档/SL 边界上下文标记，并在 MCP/SQLite 层按 `save_profile_id` 强隔离数据。
- **未进游戏 / 标题页可用**：允许正常聊天与查 Wiki；默认作用域收口为 `global`，修改具体存档目标/提醒前需通过 `list_saves` 显式选定 `save_profile_id`（防止同名角色写错档）。

### 2. 存档识别与 StarDojo 边界（本期不改 Mod 源码）
- **存档唯一标识**：原版 StarDojo `observe_v2%3` 不含稳定存档 ID（建筑 ID 不可跨新建/拆建提升为存档 ID），因此一期继续以 `SMAPI-latest.txt` 中的 `Context: loaded save '<directory_name>'` 作为全局唯一存档键，以 `returning to title` 及日志重开计算 `load_epoch`。
- **已知 Mod 边界**：继续屏蔽不准确的 `ShopMenu` 观察价格（购买价以官方 Wiki 为准）；在提示词中告知原版 Mod 存在“失焦不暂停”特性；背景探测保持低频并串行避让前台提问，避免主线程卡顿与编码（`Encoding.ASCII`）引起的中文匹配误差。

### 3. KV Cache 友好的记忆注入与扁平化工具
- **静态 System Prompt**：`dsh` System Prompt 保持完全静态，不每轮注入实时时间或动态目标列表，避免击穿 DeepSeek 前缀缓存。新会话首轮及发生写入/切档/SL 时，通过增量消息或按需调用 `get_companion_brief` 获取轻量记忆卡片。
- **扁平化 MCP 工具**：
  - `get_companion_brief` / `list_saves` / `observe_game` / `wiki_search` / `wiki_read_page`
  - `save_goal`（`create | update | complete | pause | cancel`，支持 `goal_id`，服务端自动处理版本号）
  - `create_reminder` / `update_reminder`（单层扁平参数，不再要求 4 层嵌套 Union 与 `expected_version`）
  - `set_preference`（标准 `key` 枚举：`proactivity_level`、`reply_style`、`spoiler_policy`、`playstyle_focus`、`addressing`、`custom`，强制绑定合法 `scope`）
  - `companion_control`（临时静音 `quiet/unquiet`，立即作废在途主动插话，默认保留用户明确设定的到期提醒）
  - 取消 `evidence.quote` 连续子串强拦截，保留宽松 `source_utterance` 审计留档，避免后续语音识别错别字阻塞写入。

### 4. 游戏时间线回滚（SL Rollback）机制
- 利用星露谷**“只有睡觉进入次日 06:00 才存盘”**的特性：
  - `save_profiles` 持久化游标：`last_epoch`、`last_game_date_index`、`last_game_time_hhmm`（兼容 Alt+F4 强退重开）。
  - 新增 `plan_state_history` 操作流水表：每次计划创建/状态变更记录 `from_state -> to_state`、`game_date_index`、`game_time_hhmm`、`load_epoch` 与 `timeline_bound` 标志。
  - **回滚判定**：当 `load_epoch != current_epoch` 且发生时间线回退（`game_date_index > cur_day` 或 `game_date_index == cur_day and game_time_hhmm >= cur_time`）时：
    - **自动回滚**：游戏内提醒的 `delivered` / `expired` 状态自动恢复为 `pending`（并清理对应旧通知锁）；
    - **标注待核对**：单档目标的 `completed` 变更生成待确认提示（或结合最新余额/建筑核对），由助手向玩家确认是否恢复；
    - **保留意图**：`wall_at` 现实提醒、`global` 偏好以及旧时间线口头新创建的计划默认保留（跨天时提示核对相对日期）。

### 5. 截图环形缓存与主动陪伴兜底
- **截图管线**：后台按需/状态变化时从 `observe_v2%3` 提取 `ScreenShot`（RGBA 1280×720），降采样压缩为轻量 PNG 存盘，数据库 `screenshot_frames` 表环形保留最近 30 张索引元数据。**本期主模型为纯文本，默认关闭 `expose_screenshot_tools`，不向模型暴露 `get_screenshot`**，避免无效调用或协议报错。
- **主动陪伴**：本期以低频后台轮询做本地 diff（进高价值地点、开商店菜单、跨天/深夜、资金跨门槛等）+ 冷却去重 + `judge` 评估（补齐余额、时钟、约束、有效偏好与近期上下文）+ `stardew-bridge` 投递前二次核验（`idle` + 实时位置/代次复核）。

---

## 三、二期规划目标（Phase 2 Roadmap）

1. **全双工语音交互（`dsh-realtime-voice` 集成）**
   - 直接安装启用社区插件 `dsh-realtime-voice`，接入低延迟流式 ASR/TTS 与说话打断（barge-in）。
   - 为语音平面提示词加入强 `handoff_to_dsh_agent` 约束（涉及记目标、设提醒、静音、查游戏必须转交 DSH 工具执行）。
   - 为 `stardew-bridge` 补齐“后台到期提醒/主动插话直推语音播报队列”通道，解决纯语义桥监听不到后台主动消息的问题。
   - 保持回复纯口语化、短句化，消除长 URL 与复杂 Markdown 表格。
2. **StarDojo Mod 轻量化扩展（C# 端改造）**
   - 在 Mod 返回中直接输出稳定存档唯一标识（`Constants.SaveFolderName` 等）及轻量状态接口（按需开关 `ScreenShot`，避免每次轮询传输 ~5MB 像素缓冲）。
   - 挂钩 SMAPI `Warped`、`MenuChanged`、`TimeChanged`、`DayStarted` 事件，主动向本地 Python 服务推送几十字节的实时事件，彻底替代一期定时轮询，实现毫秒级开店/进图/深夜触发。
3. **多模态视觉理解开放**
   - 接入支持视觉输入的 VLM 或 `dsh-vision` 侧车插件后，开启 `expose_screenshot_tools=true`，正式向模型开放 `list_screenshots` 与 `inspect_screenshot(current | screenshot_id)`，实现“看当前屏幕布局/箱子/菜单”与“回看刚才那一幕”。
4. **异步旁路记忆提炼（Memory Extractor）**
   - 在每轮或空闲间隙异步扫描近期对话，自动沉淀隐式玩家偏好、游玩风格与跨天游玩总结，彻底消除手动交代记忆的负担，进一步降低主对话链路延迟。
5. **桌面全屏体验增强**
   - 增加 Windows 手柄/全局热键绑定（按住说话、松开提交、再按打断）及不抢游戏焦点的轻量悬浮字幕/提醒提示。
