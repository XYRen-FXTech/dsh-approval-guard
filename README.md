# DSH Approval Guard

DeepSeek Harness 的原生 Shell 审查插件。完整命令命中确定性规则时继续执行，其余调用交给独立的 LLM 请求判定。已针对 DSH `0.2.2-rc.5` 的 Cordis、工具执行和模型流接口开发。

## 启用

适用于桌面版或 Web 的标准 Agent 模式，主要拦截 Windows 的 `pwsh` 和其他平台的 `bash`。安装插件后，选择「工作区内修改」或「仅可查看」。普通的 DSH 单次沙箱升级请求仍由原生审批服务处理。

可以从源码包试用，无需先发布 npm 包。用 Node.js 24 的终端在仓库中执行：

```powershell
npm.cmd test
npm.cmd pack
```

在 DSH 桌面版的「应用 → 管理 dsh 命令」中注册 CLI。完全退出桌面版，然后用生成的 tarball 安装并重新打开 DSH：

```powershell
dsh plugin --profile desktop add ./dsh-approval-guard-0.1.0.tgz
```

Web 按同样方式选用 `--profile web`，然后重启 Web 进程。也可以通过 `--patch` 给 Web 或 headless 加载源码，避免修改常驻配置：

```yaml
- insert:
    - id: approval-guard
      name: F:/Git_Storage/Github/dsh-approval-guard/src/index.js
      config:
        provider: deepseek-account
        model: deepseek-flash
        mode: active
```

```powershell
dsh --profile web --patch ./guard-local.yml
```

配置已安装的插件时，在对应 profile 的 `cordis.patch.yml` 中使用 `id: approval-guard` 修改现有条目。模型的 provider 和 model 使用 DSH 已配置的路由。上面的示例使用已登录的 DeepSeek 账号。用独立 provider 和 model 配置可将审查交给不同的模型。

## 配置

| 配置 | 默认值 | 行为 |
| --- | --- | --- |
| `mode` | `active` | `observe` 计算并记录意见，执行结果遵循原生链路。 |
| `provider` / `model` | 当前 Agent 的请求路由 | 设置时须成对指定。每次审查用独立的无工具请求。 |
| `reasoningEffort` | 审查模型默认值 | 填写该 DSH 路由支持的推理级别。 |
| `guidance` | 空 | 追加到固定审查策略的部署指引。 |
| `allowCommands` | Bash 的 `pwd`、`pwd -P` 和 PowerShell 的 `Get-Location`（含模块限定写法） | 按 `bash` / `pwsh` 分别替换，逐字匹配整条命令。空数组关闭该工具的快路径。 |
| `timeoutMs` / `maxOutputTokens` | `15000` / `1024` | 一次审查的总等待时间和模型输出预算。 |
| `maxAuthorizationBytes` / `maxActionBytes` | `12000` / `16000` | 授权文本与调用参数的 UTF-8 字节预算。调用参数超限时交人工。 |
| `maxScriptBytes` | `8192` | 仅收集直接调用且可确定目标的工作区内脚本。设为 `0` 可停止读取脚本。 |
| `auditFile` | 关闭 | 指向已存在目录下的绝对 JSONL 文件路径。记录结果、来源、模型、延迟和路由可用的 token 用量。 |

研究缓存时，可以比较相同任务下的 `cacheReadTokens`、`inputTokens`（未命中的普通输入）和 `elapsedMs`。请求顺序固定为系统策略、带来源约束的用户授权、本次动作。末尾包含原始工具参数、有效工作目录、沙箱范围和可用的脚本证据。审查请求只传选出的上下文，省略主会话 ID、工具和 Agent 工作日志。

## 执行边界

- 快路径命中后仍走已有的 DSH 工具策略。独立模型只有在明确返回低风险和清楚授权时才能自动放行。模型拒绝会拦截该调用，超时、无效结果和关键证据不足会走人审。在无审批答复端的 headless 中，人审请求按 DSH 原生逻辑拒绝。
- 启用时，已经处于完全权限的会话无法通过本插件执行原生 Shell。显式的单次升级仍使用 DSH 自带审批，建议只装一个原生审批答复器。
- 本插件只管上述原生 Shell。Code Mode、终端输入、MCP、文件工具和其他插件各有自己的入口。Windows DSH 沙箱主要约束文件写入，读取和联网仍受宿主环境权限支配。
- 用户授权和原始调用中疑似包含密钥时会尽力跳过，但脱敏检测无法识别所有专有数据。审查端点可收到用户文本、命令和符合条件的脚本内容。审核日志只留决策元数据。
- 脚本证据在允许后会再次检查文件身份和状态。检查和操作系统实际打开文件之间仍存在竞态。
