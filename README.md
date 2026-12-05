# DSH Approval Guard

DeepSeek Harness 的原生 Shell 审查插件。完整命令命中确定性规则时继续执行，其余调用交给独立的 LLM 请求判定。已针对 DSH `0.2.2-rc.5` 的 Cordis、工具执行和模型流接口开发。

## 启用

适用于桌面版或 Web 的标准 Agent 模式，审查 Windows 的 `pwsh` 和其他平台的 `bash`。在会话的权限菜单选择 **工作区内修改 · 自动审批**，或输入 `/permission workspace-write-auto-approval`。该预设使用 DSH 的工作区写入沙箱，单次升级继续交给原生审批服务。

切回「工作区内修改」即可恢复原生工具链。插件仅在独立预设下进行匹配、模型审查或记录，用同一个权限菜单按会话切换。

可以从源码包试用，无需先发布 npm 包。用 Node.js 24 的终端在仓库中执行：

```powershell
npm.cmd test
npm.cmd pack
```

在 DSH 桌面版的「应用 → 管理 dsh 命令」中注册 CLI。完全退出桌面版，然后用生成的 tarball 安装并重新打开 DSH：

```powershell
dsh plugin --profile desktop add ./dsh-approval-guard-0.2.1.tgz
```

Web 安装时将 `--profile desktop` 换成 `--profile web`，然后重启 Web 进程。可以在对应 profile 的 `cordis.patch.yml` 中通过 `id: approval-guard` 配置审查器。例如，以下配置使用已登录的 DeepSeek 账号：

```yaml
- id: approval-guard
  config:
    provider: deepseek-account
    model: deepseek-flash
    mode: active
```

使用自定义权限表的 profile，需要把 bundle 中的 `workspace-write-auto-approval` 条目加入现有 `permission.config.presets`。DSH 会优先使用 profile 自己的完整权限表。

headless 先将 tarball 装到 `headless` profile，再通过 `--permission-mode workspace-write-auto-approval` 选择。使用 `--approval-policy never` 时，独立预设仍然审查工具，需人工裁决的操作由原生策略拒绝。



## 配置

| 配置 | 默认值 | 行为 |
| --- | --- | --- |
| `mode` | `active` | 在独立预设下，`observe` 计算并记录意见，执行结果遵循原生链路。 |
| `provider` / `model` | 当前 Agent 的请求路由 | 设置时须成对指定。每次审查用独立的无工具请求。 |
| `reasoningEffort` | 审查模型默认值 | 填写该 DSH 路由支持的推理级别。 |
| `guidance` | 空 | 追加到固定审查策略的部署指引。 |
| `allowCommands` | 使用内置快路径 | 配置 `bash` 或 `pwsh` 时，使用逐字匹配的命令数组替换该 Shell 的内置规则。空数组关闭该 Shell 的快路径。 |
| `timeoutMs` / `maxOutputTokens` | `15000` / `1024` | 一次审查的总等待时间和模型输出预算。 |
| `maxAuthorizationBytes` / `maxActionBytes` | `12000` / `16000` | 授权文本与调用参数的 UTF-8 字节预算。调用参数超限时交人工。 |
| `maxScriptBytes` | `8192` | 仅收集直接调用且可确定目标的工作区内脚本。设为 `0` 可停止读取脚本。 |
| `auditFile` | 关闭 | 指向已存在目录下的绝对 JSONL 文件路径。记录结果、来源、模型、延迟和路由可用的 token 用量。 |

研究缓存时，可以比较相同任务下的 `cacheReadTokens`、`inputTokens`（未命中的普通输入）和 `elapsedMs`。请求顺序固定为系统策略、带来源约束的用户授权、本次动作。末尾包含原始工具参数、有效工作目录、沙箱范围和可用的脚本证据。审查请求只传选出的上下文，省略主会话 ID、工具和 Agent 工作日志。

## 内置快路径

安装后默认启用以下只读操作。规则匹配整条调用，只接受列出的参数形态。

| 用途 | PowerShell | Bash |
| --- | --- | --- |
| 定位和列目录 | `Get-Location`、`Get-ChildItem -Name`、`dir -LiteralPath src -File` | `pwd -P`、`ls -lh src`、`command -v python` |
| 读取小型项目文本 | `Get-Content -LiteralPath README.md -TotalCount 80` | `cat README.md`、`head -n 40 README.md`、`tail -n 40 README.md`、`wc -l README.md` |
| 元数据与存在性 | `Get-Item README.md`、`Get-FileHash -LiteralPath README.md`、`Test-Path -LiteralPath src/app.js` | `stat README.md`、`test -f src/app.js` |
| 搜索文件和文本 | `rg --no-config --files src`、`rg --no-config -n -F -- hello README.md` | 同左 |
| 查询 Git 元数据、提交和暂存变更 | `git rev-parse --show-toplevel`、`git --no-pager branch --show-current`、`git --no-pager --no-lazy-fetch log --no-show-signature --oneline -10`、`git --no-pager --no-lazy-fetch diff --cached --no-ext-diff --no-textconv --ignore-submodules=all --stat` | 同左 |

快路径检查实际工作目录和路径参数是否处于工作区。隐藏目录、常见敏感文件名、符号链接、Windows 目录联接、特殊设备和复合命令都会送审。读取和文本搜索限于白名单类型且不超过 256 KiB 的普通文件。目录搜索可列文件名，文本搜索要明确列出文件。如果设有 `RIPGREP_CONFIG_PATH`，也要显式用 `--no-config`，避免加载自定义预处理器。裸 `git status` 和工作树 `git diff` 可能触发 Git 的本地配置和扩展，因此保留模型审查。命令名称以本机可信安装及原生 Shell 环境为前提。

## 审查器提示词

插件使用自己编写的独立系统提示词。它根据真实用户的授权及原始工具参数判断动作的全部副作用。Agent 的说明、脚本和路径只作为证据。明确授权的低风险动作可以在原沙箱内继续，明显的凭据窃取、未授权外发、破坏或持久降低安全性的动作应拒绝。影响重大、意图不清或缺关键证据时要求人工裁决。用 `guidance` 可以给固定准则增加本地说明。


## 执行边界

- 快路径命中后仍走已有的 DSH 工具策略。独立模型只有在明确返回低风险和清楚授权时才能自动放行。模型拒绝会拦截该调用，超时、无效结果和关键证据不足会走人审。在无审批答复端的 headless 中，人审请求按 DSH 原生逻辑拒绝。
- 独立预设内的显式单次升级仍使用 DSH 自带审批。原生「仅可查看」「工作区内修改」「完全权限」依照 DSH 自己的规则运行。
- 本插件只管上述原生 Shell。Code Mode、终端输入、MCP、文件工具和其他插件各有自己的入口。Windows DSH 沙箱主要约束文件写入，读取和联网仍受宿主环境权限支配。
- 用户授权和原始调用中疑似包含密钥时会尽力跳过，但脱敏检测无法识别所有专有数据。审查端点可收到用户文本、命令和符合条件的脚本内容。审核日志只留决策元数据。
- 脚本证据在允许后会再次检查文件身份和状态。检查和操作系统实际打开文件之间仍存在竞态。
