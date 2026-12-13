// 受限的工具循环：让本地工人自己取上下文（只读），但把步数、时间、上下文都卡死。
//
// 设计取舍：
// - 上下文只有 8192 token，所以每次工具输出都截断，并在总量超标时裁掉最旧的工具结果
// - 单步失败不中断，把错误回灌给模型让它自己改策略
// - 同一工具同一参数重复调用会被拦截（模型常见的原地打转）
// - 全部只读，模型永远不能写文件或执行任意命令

import { chatWithTools } from "./ollama.js";
import { executeTool, schemasFor, clip, MAX_TOOL_OUTPUT } from "./tools.js";

const DEFAULT_MAX_STEPS = 8;
const DEFAULT_MAX_SECONDS = 180;
const CONTEXT_CHAR_BUDGET = 14_000; // 8192 token 下给上下文留的保守预算
const TOOL_RESULT_CAP = 2_000;

const SYSTEM_PROMPT = `You are a local coding worker running on the user's repository.
You have READ-ONLY tools: grep, read_file, list_dir, and a whitelisted shell (ls, wc, git read-only).
Rules:
- Inspect with tools before answering. Never guess file names, line numbers, or values.
- You have NO write capability and you CANNOT run builds, tests, or any program.
  If the task requires modifying files or running tests/builds, reply on your FIRST turn that
  you cannot do it and what the caller should do instead. Do NOT explore looking for workarounds.
- When you have enough evidence, answer directly and concisely. Cite file:line.
- If a tool is denied or errors, adapt your approach instead of retrying the same call.`;

function totalChars(messages) {
  return messages.reduce((sum, m) => sum + String(m.content ?? "").length, 0);
}

/** 超预算时从最旧的工具结果开始裁剪，保留最近的信息。 */
function trimContext(messages, budget = CONTEXT_CHAR_BUDGET) {
  let total = totalChars(messages);
  if (total <= budget) return messages;
  for (let i = 2; i < messages.length && total > budget; i += 1) {
    const m = messages[i];
    if (m.role !== "tool") continue;
    const text = String(m.content ?? "");
    if (text.length <= 300) continue;
    messages[i] = { ...m, content: `${text.slice(0, 300)}\n... [旧结果已裁剪]` };
    total -= text.length - 300;
  }
  return messages;
}

function callKey(toolCall) {
  return `${toolCall?.function?.name}:${JSON.stringify(toolCall?.function?.arguments ?? {})}`;
}

/**
 * 跑一个有界工具循环。
 * @returns {{ answer: string|null, steps: number, elapsed_ms: number, converged: boolean, trace: Array, note?: string }}
 */
export async function runAgentTask({
  task,
  allowShell = true,
  maxSteps = DEFAULT_MAX_STEPS,
  maxSeconds = DEFAULT_MAX_SECONDS,
  temperature,
  numPredict,
  model,
  think,
} = {}) {
  if (!task || typeof task !== "string") throw new Error("task 必填");
  const startedAt = Date.now();
  const tools = schemasFor({ allowShell });
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: task },
  ];
  const trace = [];
  const seen = new Map();

  const elapsed = () => Date.now() - startedAt;

  for (let step = 1; step <= maxSteps; step += 1) {
    if (elapsed() > maxSeconds * 1000) {
      return {
        answer: null,
        steps: step - 1,
        elapsed_ms: elapsed(),
        converged: false,
        trace,
        note: `超过时间上限 ${maxSeconds}s，已中止。`,
      };
    }

    trimContext(messages);
    const { message, done_reason, thinking_chars } = await chatWithTools({
      messages,
      tools,
      temperature,
      numPredict,
      model,
      think,
    });
    const toolCalls = message.tool_calls || [];
    const text = (message.content || "").trim();

    if (toolCalls.length === 0) {
      // 空正文不能当作「已收敛」——多半是思考吃光了 num_predict。
      if (!text) {
        return {
          answer: null,
          steps: step,
          elapsed_ms: elapsed(),
          converged: false,
          trace,
          note: `模型返回空正文（done_reason=${done_reason ?? "unknown"}，thinking=${thinking_chars} 字符），未收敛。多半是 think 未关闭或 num_predict 不足。`,
        };
      }
      return { answer: text, steps: step, elapsed_ms: elapsed(), converged: true, trace };
    }

    messages.push({ role: "assistant", content: text, tool_calls: toolCalls });

    for (const toolCall of toolCalls) {
      const name = toolCall?.function?.name;
      const key = callKey(toolCall);
      let output;
      let ok = true;

      if (seen.has(key)) {
        output = `重复调用被拦截：${key} 之前已经执行过，结果见上文。请换个思路或直接作答。`;
        ok = false;
      } else {
        seen.set(key, true);
        try {
          output = clip(await executeTool(name, toolCall?.function?.arguments, { allowShell }));
        } catch (error) {
          output = `工具失败：${error.message}`;
          ok = false;
        }
      }

      trace.push({
        step,
        tool: name,
        args: toolCall?.function?.arguments ?? {},
        ok,
        preview: String(output).slice(0, 200),
      });
      messages.push({
        role: "tool",
        tool_name: name,
        content: String(output).slice(0, TOOL_RESULT_CAP),
      });
    }
  }

  return {
    answer: null,
    steps: maxSteps,
    elapsed_ms: elapsed(),
    converged: false,
    trace,
    note: `达到步数上限 ${maxSteps} 仍未收敛。可以拆小任务，或让主代理直接接手。`,
  };
}
