# 星露谷陪玩助手

Windows 自用的中文陪玩助手。以 **DeepSeek Harness（`dsh`）** 作为对话界面、会话压缩与上下文引擎，由本机 Python 领域服务通过原版 StarDojo + SMAPI 日志提供实时游戏观察、按存档隔离与 SL 时间线回滚的目标/偏好/提醒记忆、官方 Wiki 查询，以及截图环形缓存管线。

详细架构设计与二期规划见：[架构方案与演进路线](docs/architecture-and-roadmap.md)

## Windows 启动

1. 使用现有的 Steam 和 SMAPI 安装原版预编译的 StarDojo，启动游戏并进入存档（默认端口 `10783`）。
2. 安装 64 位 Python 3.14 与 Node.js 22+，在项目根目录运行 `setup.cmd`。
3. 打开生成的 `config.local.toml`，在 `[main]` 中填写 `api_key`（主动判断可另配 `[judge]`）。
4. 双击 `run.cmd`（或运行 `python scripts/run_dsh_companion.py`），将同时拉起本机领域/MCP 服务与 `dsh web` 对话页面。

### 配置与提示词

完整示例见 [config.example.toml](config.example.toml)。环境变量（`LLM_*`、`PROACTIVE_JUDGE_*`、`STARDEW_PARTNER_*`）优先级高于配置文件。

| 配置段 | 用途 |
| --- | --- |
| `main`、`judge` | 模型地址、名称、密钥与超时秒数；`[main].api_key` 会在启动时自动传递给 `dsh`（若未单独设置 `DEEPSEEK_API_KEY`）。 |
| `server` | 本机领域/MCP 服务端口（默认 `8766`）与数据目录（Windows 默认 `%LOCALAPPDATA%\StardewPartner`）。 |
| `game`、`wiki` | SMAPI 日志路径、StarDojo 端口（`10783`）、轮询周期与 Wiki 超时。 |
| `logging` | 应用日志与 `model-io.jsonl` 模型跟踪开关。 |
| `prompts` | Python 侧后台主动判断提示词（`judge`、`proactive`），保存后下一轮热生效；主聊天人设在 [dsh/stardew.cordis.patch.yml](dsh/stardew.cordis.patch.yml) 中由 `@deepseek-ai/dsh-persona` 管理。 |

### 本机开发与测试

在 Python 3.14 环境中运行：
```sh
python -m pip install -e ".[dev]"
python -m pytest
```
启动完整联调服务（Python MCP/Bridge + `dsh web`）：
```sh
python scripts/run_dsh_companion.py
```
