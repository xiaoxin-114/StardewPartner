# 星露谷陪玩助手

Windows 自用的中文文字助手。通过原版 StarDojo 只读查询当前游戏，按需查官方 Wiki，支持本机目标、偏好、一次性提醒和主动陪玩。计划、对话和通知保存在本机 SQLite。

## Windows 启动

1. 使用现有的 Steam 和 SMAPI 安装，在相同 Stardew Valley 环境中安装官方预编译的原版 StarDojo。通过 SMAPI 启动游戏并进入存档。StarDojo 默认地址是本机 10783。
2. 安装 64 位 Python 3.14。运行 `setup.cmd`。源码构建前端还需要 Node.js；带构建后前端的包可直接安装 Python 依赖。
3. 打开程序目录下由 `setup.cmd` 生成的 `config.local.toml`，在 `[main]` 中填写 `api_key`，按需调整模型和地址。以后双击 `run.cmd` 即可启动。
4. 在浏览器打开 `http://127.0.0.1:8765`。可以先发一句普通问候，进入存档后再问“我现在有多少钱”。

### 配置与提示词

完整示例见 [config.example.toml](config.example.toml)。更新版本时把自己的 `config.local.toml` 放到新版的 `run.cmd` 旁。重新运行安装程序会保留已有配置。旧版的 `LLM_*`、`PROACTIVE_JUDGE_*` 和 `STARDEW_PARTNER_*` 环境变量继续生效，同名项优先使用环境变量。修改配置或提示词后重启助手。

| 配置段 | 用途 |
| --- | --- |
| `main`、`judge` | 会话模型、独立主动判断模型的地址、名称、密钥和每次请求的超时秒数。主模型默认 35 秒，主动判断默认 5 秒。 |
| `server` | 本机端口和数据目录。Windows 下默认使用 `%LOCALAPPDATA%\StardewPartner`。 |
| `game`、`wiki` | SMAPI 日志位置、StarDojo 端口、游戏观察间隔、探活和外部查询的超时秒数。 |
| `logging` | 日志目录、日志级别、单个文件大小和保留份数。 |

[提示词目录](stardew_partner/prompts/) 中每个 UTF-8 文本文件对应一个用途，包含会话、摘要、主动判断、主动发言和工具次数用尽时的提示。

### 排查对话超时和保存失败

复制聊天中显示的轮次编号，在控制台或 `%LOCALAPPDATA%\StardewPartner\logs\stardew-partner.log` 中搜索该编号。自定义数据或日志目录时，以启动日志里的实际路径为准。按顺序查看排队、等待模型、执行工具与写入回执的耗时。工具校验问题会列出字段；模型请求失败会区分连接和响应超时。成功的状态轮询在默认级别隐藏，调至 `DEBUG` 可以在控制台查看。

目标或提醒是否已经保存，以界面显示的保存回执为准。即使生成回复时超时，已提交的变更仍可在计划页查看。轮询中断时可继续查询原轮次。

到期提醒由本机程序直接处理。主动话题需要独立判断模型，并在界面开启陪玩。助手关闭时不会发送系统通知；启动后会恢复仍有效的未送达提醒。

原版 StarDojo 自身会处理部分调试按键、失焦行为与出货结算。作物只有当前地图范围，动物和机器缺少实时依据时报告未知。标题、休眠、切档或读取失败均可能使实时数据暂不可用。

## 本机开发

在 Python 3.14 环境中运行 `python -m pip install -e ".[dev]"`；前端使用 `npm ci` 和 `npm run build`。回到仓库根目录运行 `python -m stardew_partner.web`，测试运行 `python -m pytest`。

[一期实施方案](docs/main/stardew-partner-stage1/plan.md)
