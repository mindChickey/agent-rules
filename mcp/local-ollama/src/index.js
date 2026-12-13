import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import { ask, batchAsk, status, MAX_INPUT_CHARS, MAX_NUM_PREDICT } from "./ollama.js";
import { runAgentTask } from "./agent.js";
import { MAX_TOOL_OUTPUT } from "./tools.js";

const json = (value) => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

function fail(message) {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function createServer() {
  const server = new McpServer({ name: "local-ollama", version: "1.0.0" });

  server.registerTool(
    "worker_status",
    {
      title: "Check local worker health",
      description:
        "探活 mac.local 上的 Ollama：返回可达性、已装模型、当前已加载模型、往返延迟。每次开工前先调用，用来识别 Mac 休眠导致的失联。",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async () => {
      try {
        return json(await status());
      } catch (error) {
        return fail(`探活失败: ${error.message}`);
      }
    }
  );

  server.registerTool(
    "ask_worker",
    {
      title: "Ask the local text worker once",
      description:
        "把一段边界清晰的任务（含必要的代码上下文）发给本地 xGemable-12B，返回纯文本结果。模型看不到文件系统，只能基于你给出的内容推理，适合函数级代码生成、改写、翻译、摘要、单段 diff 审查。",
      inputSchema: z.object({
        prompt: z.string().min(1).describe("任务描述 + 必要的代码/文本上下文"),
        system: z.string().optional().describe("可选的系统提示词，用于固定角色和输出格式"),
        temperature: z.number().min(0).max(2).optional().describe("采样温度，默认 0.2；写代码建议保持低值"),
        think: z
          .boolean()
          .optional()
          .describe("是否开启模型思考，默认 false；开启后思考 token 会占用 num_predict 预算，容易导致空正文"),
        num_predict: z
          .number()
          .int()
          .min(1)
          .max(MAX_NUM_PREDICT)
          .optional()
          .describe(`最大输出 token 数，上限 ${MAX_NUM_PREDICT}`),
        model: z.string().optional().describe("覆盖默认模型名，用于临时切换已安装的其它模型"),
        images: z
          .array(z.string())
          .optional()
          .describe("该模型不支持图片输入；传入会直接报错"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ prompt, system, temperature, think, num_predict, model, images }) => {
      if (images && images.length > 0) {
        return fail(
          "当前默认模型 xGemable-12B-coder-v2 不支持图片输入（无 vision 能力）。看图请改用带 vision 的模型，例如 translategemma:4b。"
        );
      }
      try {
        return json(await ask({ prompt, system, temperature, think, numPredict: num_predict, model }));
      } catch (error) {
        return fail(`调用失败: ${error.message}`);
      }
    }
  );

  server.registerTool(
    "batch_ask",
    {
      title: "Ask the local text worker in batch",
      description:
        "批量把多条独立任务发给本地 xGemable-12B，并发 2，逐条返回结果。单条失败不中断整批。适合批量补 docstring、批量翻译注释、逐文件审查这类重复累活。",
      inputSchema: z.object({
        items: z
          .array(
            z.object({
              id: z.string().describe("调用方自定的标识，便于对回原始文件或位置"),
              prompt: z.string().min(1).describe("该条任务描述 + 对应的代码/文本片段"),
              system: z.string().optional().describe("可选的单条系统提示词，覆盖顶层 system"),
            })
          )
          .min(1)
          .describe("任务数组，建议单批不超过 20 条"),
        system: z.string().optional().describe("整批共用的系统提示词"),
        temperature: z.number().min(0).max(2).optional().describe("采样温度，默认 0.2"),
        think: z.boolean().optional().describe("是否开启模型思考，默认 false；开启后思考 token 会占用 num_predict 预算"),
        num_predict: z
          .number()
          .int()
          .min(1)
          .max(MAX_NUM_PREDICT)
          .optional()
          .describe(`单条最大输出 token 数，上限 ${MAX_NUM_PREDICT}`),
        model: z.string().optional().describe("覆盖默认模型名"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ items, system, temperature, think, num_predict, model }) => {
      try {
        return json(await batchAsk({ items, system, temperature, think, numPredict: num_predict, model }));
      } catch (error) {
        return fail(`批量调用失败: ${error.message}`);
      }
    }
  );

  // 把上限暴露给调用方，避免主代理凭猜测切块。
  server.registerTool(
    "agent_task",
    {
      title: "Give the local worker read-only tools",
      description:
        "让本地 xGemable-12B 自己用只读工具取上下文并回答：grep / read_file / list_dir，外加白名单 shell（ls、wc、git 只读子命令）。适合「读很多文件、产出很短结论」的任务，能省下主代理的上下文。全程只读，不能写文件、不能执行任意命令。",
      inputSchema: z.object({
        task: z.string().min(1).describe("要它完成的任务，写清目标和验收标准"),
        allow_shell: z
          .boolean()
          .optional()
          .describe("是否开放白名单 shell（ls/wc/git 只读），默认 true；设为 false 则只有 grep/read/list"),
        max_steps: z.number().int().min(1).max(16).optional().describe("工具循环步数上限，默认 8"),
        max_seconds: z.number().int().min(10).max(600).optional().describe("墙上时间上限（秒），默认 180"),
        temperature: z.number().min(0).max(2).optional().describe("采样温度，默认 0.2"),
        think: z.boolean().optional().describe("是否开启模型思考，默认 false；开启会显著增加每步耗时"),
        model: z.string().optional().describe("覆盖默认模型名"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ task, allow_shell, max_steps, max_seconds, temperature, think, model }) => {
      try {
        const result = await runAgentTask({
          task,
          allowShell: allow_shell !== false,
          maxSteps: max_steps,
          maxSeconds: max_seconds,
          temperature,
          think,
          model,
        });
        return json(result);
      } catch (error) {
        return fail(`agent 任务失败: ${error.message}`);
      }
    }
  );

  server.registerTool(
    "worker_limits",
    {
      title: "Show worker limits",
      description: "返回本地工人的硬性限制（单条输入字符上限、输出 token 上限、工具边界、默认参数），供调用方在切块或派活前参考。",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () =>
      json({
        max_input_chars: MAX_INPUT_CHARS,
        max_num_predict: MAX_NUM_PREDICT,
        max_tool_output_chars: MAX_TOOL_OUTPUT,
        default_temperature: 0.2,
        think_default: false,
        think_note: "think 只能在请求级关闭；Modelfile 的 PARAMETER think false 是无效指令（官方 PR 未合并）",
        empty_output_policy: "正文为空时先把 num_predict 翻倍重试一次，仍为空则显式报错，不再静默返回空串",
        third_party_clients:
          "让第三方客户端指向本地代理（node proxy.js，默认 127.0.0.1:11435），由代理注入 think:false 或 reasoning_effort:none",
        num_ctx: 8192,
        read_only_tools: ["grep", "read_file", "list_dir"],
        shell_whitelist: {
          ls: "白名单开关",
          wc: ["-l", "-c", "-w", "-m"],
          git: ["status", "log", "diff", "show", "ls-files", "branch", "rev-parse"],
        },
        forbidden: "任何写入、删除、任意 shell、网络访问、路径越界",
        note: "16 GB 机器按 8K token 预算切块；该模型无 vision。",
      })
  );

  return server;
}

void serveStdio(createServer);
console.error("local-ollama MCP server running on stdio");
