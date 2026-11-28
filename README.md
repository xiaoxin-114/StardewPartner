# 星露谷陪玩助手

Windows 自用的中文文字助手。通过原版 StarDojo 只读查询当前游戏，按需查官方 Wiki，支持本机目标、偏好、一次性提醒和主动陪玩。计划、对话和通知保存在本机 SQLite。

## Windows 启动

1. 使用现有的 Steam 和 SMAPI 安装，在相同 Stardew Valley 环境中安装官方预编译的原版 StarDojo。通过 SMAPI 启动游戏并进入存档。StarDojo 默认地址是本机 10783。
2. 安装 64 位 Python 3.14。运行 `setup.cmd`。源码构建前端还需要 Node.js；带构建后前端的包可直接安装 Python 依赖。
3. 在同一个 PowerShell 窗口为主模型设置凭据，再运行助手。

   ```powershell
   $env:LLM_API_KEY = "<你的主模型 API Key>"
   .\run.cmd
   ```

4. 打开本机页面 `http://127.0.0.1:8765`。先发一句普通问候，再问「我现在有多少钱」。如果尚未进档，仍可聊天和查 Wiki。

配置由启动进程的环境变量读取。更改后重启服务。

| 配置 | 默认值或用途 |
| --- | --- |
| `LLM_BASE_URL` | `https://api.deepseek.com`。更换时填 OpenAI 兼容 Chat Completions 的 API 根地址 |
| `LLM_MODEL` | `deepseek-flash`。替换模型需要支持客户端函数工具 |
| `LLM_API_KEY` | 主会话模型的密钥 |
| `PROACTIVE_JUDGE_BASE_URL` | 独立主动判断模型的 API 根地址 |
| `PROACTIVE_JUDGE_MODEL` | 与主会话模型不同的模型，返回严格布尔 JSON |
| `PROACTIVE_JUDGE_API_KEY` | 判断模型的密钥 |
| `STARDEW_PARTNER_PORT` | 默认 8765 |
| `STARDEW_PARTNER_SMAPI_LOG` | 默认读取 `%APPDATA%\StardewValley\ErrorLogs\SMAPI-latest.txt` |
| `STARDEW_PARTNER_STARDOJO_PORT` | 默认 10783 |
| `STARDEW_PARTNER_DATA_DIR` | Windows 下默认 `%LOCALAPPDATA%\StardewPartner` |

到期提醒由本机程序直接处理。主动话题需要独立判断模型，并在界面开启陪玩。助手关闭时不会发送系统通知；启动后会恢复仍有效的未送达提醒。

原版 StarDojo 自身会处理部分调试按键、失焦行为与出货结算。作物只有当前地图范围，动物和机器缺少实时依据时报告未知。标题、休眠、切档或读取失败均可能使实时数据暂不可用。

## 本机开发

在 Python 3.14 环境中运行 `python -m pip install -e ".[dev]"`；前端使用 `npm ci` 和 `npm run build`。回到仓库根目录运行 `python -m stardew_partner.web`，测试运行 `python -m pytest`。

[一期实施方案](docs/main/stardew-partner-stage1/plan.md)
