---
name: local-worker
description: >-
  Offload work to the local xGemable-12B model running on mac.local via Ollama
  (the local-ollama MCP server or mcp/local-ollama/cli.js). Two modes: ask_worker
  / batch_ask for pure text work answered from a snippet you provide, and
  agent_task for read-only research where the model greps, reads files, and runs
  whitelisted read-only shell (ls/wc/git) on its own. Use agent_task when a task
  needs reading many files to produce a short answer - it keeps your context
  clean. Do NOT use it for editing, running tests, or self-repair; it has no
  write tools.
disable-model-invocation: true
---

# 把累活外包给本地工人

本地工人在 `mac.local` 上跑 `xGemable-12B-coder-v2`（Q4_K_M，~7.4 GB，Apple M4 / 16 GB）。
**推理在 Mac，工具在 Linux 工作区执行。**

两种模式，选一个：

| 模式 | 工具 | 模型能看到什么 |
| --- | --- | --- |
| 纯文本 | `ask_worker` / `batch_ask` | 只有你给的那段文本 |
| 只读研究 | `agent_task` | 能自己 grep / 读文件 / 跑白名单 shell |

两种模式都**没有写入能力**，都不能跑测试或构建。

## 先探活

每次开工前先调 `worker_status`（或 `node mcp/local-ollama/cli.js --status`）：

- `reachable: false` → Mac 在休眠或断网，先唤醒；不要直接发任务
- `model_present: false` → 模型未安装，回退自己动手
- `notes` 里会写明当前已加载的模型

## 该外包的任务

共同点：**边界清楚、上下文能装进一次请求**。

- 函数级代码生成 / 单文件内的小改写
- 批量补 docstring、批量把注释翻译成中文/英文
- 逐文件或逐段的 code review、命名建议
- 摘要、格式转换、正则与模板改写
- 对一段 diff 做独立审查

## 不该外包的任务

- 仓库级重构、跨模块改名（没有写入能力）
- 需要「跑测试 → 看报错 → 自我修复」的闭环
- 依赖图片输入的任务（该模型无 vision）

这些交回主代理。它是 12B，作者自己在模型卡里写明：完整仓库级自动除错尚未达实用门槛。

## 什么时候值得用 agent_task

判据是**读多写少**：输入量大、输出量小、需要判断。

值得：

- 「这 10 个文件里错误处理都怎么写的，总结成 3 行」——它读，你不用读，你的上下文保持干净
- 「这个符号在哪定义、被谁调用」——比手工 grep 省事，还会顺着线索追
- 「git 最近改了哪些文件、大致做了什么」

不值得：

- 单次 grep 就能答的问题。它要 13–25 s，你自己 0.1 s
- 需要它写回任何东西的任务

## 关键限制

| 项目 | 值 |
| --- | --- |
| 单条输入上限 | 20000 字符（超出会被显式拒绝，不会静默截断） |
| 输出上限 | 8192 token |
| 实际上下文 | 8192 token（16 GB 机器按此预算切块，别信 1M 宣传） |
| 默认温度 | 0.2 |
| thinking | 请求级强制关闭（`think:false`），可用 `think:true` 显式打开 |

## thinking 与空输出

- `think` **只能按请求关闭**：`/api/chat` 传顶层 `think:false`；OpenAI 兼容的 `/v1` 传 `reasoning_effort:"none"`。
- Modelfile 里的 `PARAMETER think false` 是**无效指令**（Ollama 官方 PR 未合并）：`ollama create` 会照常成功，但这行被静默忽略。
- `ask_worker` / `batch_ask` / `agent_task` 默认都发 `think:false`；需要思考时显式传 `think:true`（思考 token 会占用 `num_predict` 预算）。
- **空正文不再静默**：正文为空且预算被打满（`done_reason=length`）或确有思考内容时，会先把 `num_predict` 翻倍重试**一次**；仍为空则显式报错，错误信息带 `done_reason`、thinking 字符数、实际用掉的 `num_predict`。
- 这类失败在 `batch_ask` 里记为 `ok:false`，在 `agent_task` 里记为 `converged:false`（不再把空答案当收敛）。

给**第三方客户端**（`ollama-mcp`、`mcp-castor` 这类不发 `think` 的工具）接上：

```bash
node mcp/local-ollama/proxy.js          # 默认 127.0.0.1:11435 -> mac.local:11434
OLLAMA_HOST=http://127.0.0.1:11435 <第三方客户端>
```

代理会把 `/api/chat`、`/api/generate` 的 `think` 强制为 `false`，把 `/v1/chat/completions`、`/v1/completions` 的 `reasoning_effort` 覆盖为 `none`（不会产生重复键），其余路径原样透传；`PROXY_PRESERVE_THINK=1` 可关闭改写用于对照。

### 实测性能（M4 / 16 GB / Q4_K_M）

| 场景 | 耗时 |
| --- | --- |
| 冷加载（首次请求） | 约 7.5 s |
| 短输出（<20 token） | 1–2 s |
| 长输出（约 700 token） | 60–80 s，约 9–20 tok/s |
| 5 条短任务批量 | 约 6 s |
| agent_task 两步收敛 | 13–25 s |
| agent_task 撞到步数上限 | 8 步约 26 s |

结论：**短任务很划算，长文件生成偏慢**。要它写 500 行以上的东西，不如自己写。

## agent_task 的工具边界

只读，全部在 Linux 工作区执行：

- `grep` — 递归搜内容，自动跳过 `node_modules` / `.git` / `dist`
- `read_file` — 带行号读文件，支持 `start_line` / `max_lines` 分段
- `list_dir` — 列目录
- `shell` — 仅 `ls`、`wc`，以及 git 只读子命令 `status / log / diff / show / ls-files / branch / rev-parse`

硬性拦截（已实测）：路径越界、`../` 穿越、绝对路径、软链逃逸、任意命令、`git push/commit/checkout`、`git branch -d`、`git -C`、`git --output=`。

循环护栏：默认 8 步、180 s、同一工具同一参数重复调用会被拦截、工具输出截断到 2000 字符、上下文超预算时裁掉最旧结果。

它**做不到**的事会立刻声明并交回主代理，不会原地打转——这条已写进 system prompt。

切块原则：按函数或文件边界切，单块 200 行以内最稳。

## 怎么调

单条（MCP）：

```
ask_worker({ prompt: "任务 + 代码片段" })
```

单条（终端）：

```bash
node mcp/local-ollama/cli.js "给下面函数补英文 docstring" -f path/to/file.py
```

批量（**累活主力**，并发 2、单条失败不中断整批）：

```
batch_ask({ items: [{ id: "a.py:parse", prompt: "..." }, ...] })
```

```bash
node mcp/local-ollama/cli.js --batch items.json
```

`id` 用 `文件名:函数名`，方便把结果对回原位置。

只读研究（`agent_task`，让它自己找）：

```
agent_task({ task: "这些 JS 文件里错误处理都怎么写的？总结成 3 点，带 file:line" })
agent_task({ task: "...", allow_shell: false })   // 只给 grep/read/list
agent_task({ task: "...", max_steps: 12, max_seconds: 300 })
```

```bash
node mcp/local-ollama/cli.js --agent "总结这个仓库的错误处理模式"
node mcp/local-ollama/cli.js --agent --no-shell "..." --steps 12
```

返回 `{ answer, steps, elapsed_ms, converged, trace }`。`converged: false` 时不要相信 `answer`，
把任务拆小或自己接手；失败方向可以从 `trace` 里看出来。

## 拿到结果之后

它给的是**草稿**，不是成品。必须由主代理：

1. 审查逻辑与边界条件
2. 落盘
3. 编译 / 跑测试验证

失败或结果不可用时，先 `worker_status` 查连通性，再降级自己完成，不要让它反复盲改。
