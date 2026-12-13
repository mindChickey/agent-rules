#!/usr/bin/env node
// 终端手用的本地工人客户端。与 MCP 工具共用 src/ollama.js 的调用逻辑。
//
//   node mcp/local-ollama/cli.js "把下面函数改成 Rust\n..."
//   node mcp/local-ollama/cli.js -f src/foo.py "给这个文件补中文注释"
//   node mcp/local-ollama/cli.js --status
//   node mcp/local-ollama/cli.js --batch items.json
//   echo "..." | node mcp/local-ollama/cli.js -m translategemma:4b "翻译成英文"

import { readFile } from "node:fs/promises";
import process from "node:process";
import { ask, batchAsk, status } from "./src/ollama.js";
import { runAgentTask } from "./src/agent.js";

const USAGE = `用法:
  cli.js <prompt> [-f FILE] [-m MODEL] [-s SYSTEM] [-T TEMP] [-n NUM_PREDICT]
  cli.js --agent "<task>" [--no-shell] [--steps N] [--seconds N]
  cli.js --status
  cli.js --batch <items.json>      # [{"id":"a","prompt":"..."}, ...]

选项:
  -f, --file          把文件内容追加到 prompt 末尾作为上下文
  -m, --model         覆盖 OLLAMA_MODEL
  -s, --system        系统提示词
  -T, --temperature   采样温度（默认 0.2）
  -n, --num-predict   最大输出 token 数
  --think             开启模型思考（默认关闭；开启会占用 num_predict 预算）
  --no-think          强制关闭思考（默认行为，显式写法）
  --agent             让模型自己用只读工具（grep/read/list + 白名单 shell）
  --no-shell          --agent 模式下关闭 shell 工具
  --steps N           --agent 模式步数上限（默认 8）
  --seconds N         --agent 模式时间上限秒数（默认 180）
  --json              输出原始 JSON（含 timings 与 trace）
`;

function parseArgs(argv) {
  const opts = { positional: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} 缺少参数值`);
      return value;
    };
    switch (arg) {
      case "-h":
      case "--help":
        opts.help = true;
        break;
      case "--status":
        opts.status = true;
        break;
      case "--agent":
        opts.agent = true;
        break;
      case "--no-shell":
        opts.noShell = true;
        break;
      case "--steps":
        opts.steps = Number(next());
        break;
      case "--seconds":
        opts.seconds = Number(next());
        break;
      case "--json":
        opts.json = true;
        break;
      case "--batch":
        opts.batch = next();
        break;
      case "-f":
      case "--file":
        opts.file = next();
        break;
      case "-m":
      case "--model":
        opts.model = next();
        break;
      case "-s":
      case "--system":
        opts.system = next();
        break;
      case "-T":
      case "--temperature":
        opts.temperature = Number(next());
        break;
      case "-n":
      case "--num-predict":
        opts.numPredict = Number(next());
        break;
      case "--think":
        opts.think = true;
        break;
      case "--no-think":
        opts.think = false;
        break;
      default:
        if (arg.startsWith("-")) throw new Error(`未知选项 ${arg}`);
        opts.positional.push(arg);
    }
  }
  return opts;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(USAGE);
    return;
  }

  if (opts.status) {
    const info = await status();
    process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
    process.exit(info.reachable && info.model_present ? 0 : 1);
  }

  if (opts.batch) {
    const raw = await readFile(opts.batch, "utf8");
    const result = await batchAsk({
      items: JSON.parse(raw),
      system: opts.system,
      temperature: opts.temperature,
      numPredict: opts.numPredict,
      think: opts.think,
      model: opts.model,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    process.exit(result.failed > 0 ? 2 : 0);
  }

  if (opts.agent) {
    const task = opts.positional.join(" ");
    if (!task) {
      process.stderr.write(USAGE);
      process.exit(1);
    }
    const result = await runAgentTask({
      task,
      allowShell: !opts.noShell,
      maxSteps: opts.steps,
      maxSeconds: opts.seconds,
      temperature: opts.temperature,
      think: opts.think,
      model: opts.model,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      process.stdout.write(`${result.answer ?? `(未收敛) ${result.note ?? ""}`}\n`);
      process.stderr.write(`--- ${result.steps} 步 / ${result.elapsed_ms} ms / 收敛=${result.converged} ---\n`);
    }
    process.exit(result.converged ? 0 : 2);
  }

  let prompt = opts.positional.join(" ");
  const stdin = await readStdin();
  if (stdin) prompt = prompt ? `${prompt}\n\n${stdin}` : stdin;
  if (opts.file) {
    const contents = await readFile(opts.file, "utf8");
    prompt = `${prompt}\n\n--- ${opts.file} ---\n${contents}`;
  }
  if (!prompt) {
    process.stderr.write(USAGE);
    process.exit(1);
  }

  const result = await ask({
    prompt,
    system: opts.system,
    temperature: opts.temperature,
    numPredict: opts.numPredict,
    think: opts.think,
    model: opts.model,
  });

  process.stdout.write(opts.json ? `${JSON.stringify(result, null, 2)}\n` : `${result.text}\n`);
}

main().catch((error) => {
  process.stderr.write(`错误: ${error.message}\n`);
  process.exit(1);
});
