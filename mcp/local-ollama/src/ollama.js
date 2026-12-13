// 共享的 Ollama 调用层：MCP 服务与 CLI 都复用它。

const DEFAULT_BASE = "http://mac.local:11434";
const DEFAULT_MODEL = "xgemable-12b-coder:q4";
const DEFAULT_TIMEOUT_MS = 180_000;
const DEFAULT_NUM_CTX = 8192;
const DEFAULT_TEMPERATURE = 0.2;

// 16 GB 机器按 8K token 预算；中文/代码大约 2.5 字符/token，留出提示词余量。
export const MAX_INPUT_CHARS = 20_000;
export const MAX_NUM_PREDICT = 8192;

export function config() {
  const raw = process.env.OLLAMA_BASE || DEFAULT_BASE;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("OLLAMA_BASE must be http or https");
  }
  url.pathname = url.pathname.replace(/\/+$/, "");
  const timeout = Number(process.env.OLLAMA_TIMEOUT_MS || DEFAULT_TIMEOUT_MS);
  return {
    base: url.toString().replace(/\/+$/, ""),
    model: process.env.OLLAMA_MODEL || DEFAULT_MODEL,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_TIMEOUT_MS,
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function once(path, { method, body, timeoutMs, cfg }) {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await fetch(`${cfg.base}${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`${path} HTTP ${response.status}${text ? `: ${text.slice(0, 300)}` : ""}`);
  }
  return response.json();
}

async function request(path, { method = "GET", body, timeoutMs } = {}) {
  const cfg = config();
  const budget = timeoutMs || cfg.timeoutMs;
  // 首次请求会触发 7.4 GB 模型冷加载，Ollama 可能在此期间重置连接。
  // 网络级错误（fetch failed / ECONNRESET）值得重试；HTTP 错误不重试。
  const attempts = 3;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await once(path, { method, body, timeoutMs: budget, cfg });
    } catch (error) {
      const transient = error instanceof TypeError || /fetch failed|ECONNRESET|socket hang up/i.test(error.message);
      if (!transient || attempt === attempts) throw error;
      lastError = error;
      await sleep(1500 * attempt);
    }
  }
  throw lastError;
}

function nsToMs(ns) {
  return typeof ns === "number" ? Math.round(ns / 1e6) : null;
}

function timingsOf(payload) {
  return {
    total_ms: nsToMs(payload.total_duration),
    load_ms: nsToMs(payload.load_duration),
    prompt_eval_ms: nsToMs(payload.prompt_eval_duration),
    eval_ms: nsToMs(payload.eval_duration),
    prompt_tokens: payload.prompt_eval_count ?? null,
    output_tokens: payload.eval_count ?? null,
  };
}

export function assertInputSize(text) {
  if (typeof text !== "string") throw new Error("prompt 必须是字符串");
  if (text.length > MAX_INPUT_CHARS) {
    throw new Error(
      `输入 ${text.length} 字符，超过单次上限 ${MAX_INPUT_CHARS}。请先切块（按函数/文件拆分）再提交。`
    );
  }
}

/**
 * 单次问答。只发文本，模型不接触文件系统。
 */
export async function ask({ prompt, system, temperature, numPredict, model, timeoutMs } = {}) {
  assertInputSize(prompt);
  const cfg = config();
  const messages = [];
  if (system) {
    assertInputSize(system);
    messages.push({ role: "system", content: system });
  }
  messages.push({ role: "user", content: prompt });

  const payload = await request("/api/chat", {
    method: "POST",
    timeoutMs,
    body: {
      model: model || cfg.model,
      messages,
      stream: false,
      think: false, // 模型卡要求关闭 thinking，否则 Q4 会吐思考残渣
      keep_alive: "30m",
      options: {
        temperature: temperature ?? DEFAULT_TEMPERATURE,
        num_ctx: DEFAULT_NUM_CTX,
        num_predict: Math.min(numPredict ?? MAX_NUM_PREDICT, MAX_NUM_PREDICT),
      },
    },
  });

  return {
    text: payload?.message?.content ?? "",
    model: payload?.model ?? model ?? cfg.model,
    done_reason: payload?.done_reason ?? null,
    timings: timingsOf(payload || {}),
  };
}

/**
 * 带工具的单次 chat 调用，供 agent 循环使用。
 * 返回原始 message（含可能的 tool_calls）与 timings。
 */
export async function chatWithTools({ messages, tools, temperature, numPredict, model, timeoutMs, numCtx } = {}) {
  const cfg = config();
  const payload = await request("/api/chat", {
    method: "POST",
    timeoutMs,
    body: {
      model: model || cfg.model,
      messages,
      ...(tools && tools.length ? { tools } : {}),
      stream: false,
      think: false,
      keep_alive: "30m",
      options: {
        temperature: temperature ?? DEFAULT_TEMPERATURE,
        num_ctx: numCtx ?? DEFAULT_NUM_CTX,
        num_predict: Math.min(numPredict ?? MAX_NUM_PREDICT, MAX_NUM_PREDICT),
      },
    },
  });
  return {
    message: payload?.message ?? {},
    model: payload?.model ?? model ?? cfg.model,
    done_reason: payload?.done_reason ?? null,
    timings: timingsOf(payload || {}),
  };
}

/**
 * 批量问答：并发 2、逐条返回，单条失败不影响整批。
 * 这是「累活主力」——批量 docstring、注释翻译、逐文件审查。
 */
export async function batchAsk({ items, system, temperature, numPredict, model, concurrency = 2 } = {}) {
  if (!Array.isArray(items) || items.length === 0) throw new Error("items 必须是非空数组");
  const limit = Math.max(1, Math.min(Number(concurrency) || 2, 4));
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      const item = items[index] || {};
      const id = item.id ?? String(index);
      try {
        const answer = await ask({
          prompt: item.prompt ?? "",
          system: item.system ?? system,
          temperature,
          numPredict,
          model,
        });
        results[index] = { id, ok: true, text: answer.text, timings: answer.timings };
      } catch (error) {
        // 单条失败不中断整批，把错误原样带回给调用方判断。
        results[index] = { id, ok: false, error: error.message };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return {
    model: model || config().model,
    requested: items.length,
    succeeded: results.filter((r) => r.ok).length,
    failed: results.filter((r) => !r.ok).length,
    results,
  };
}

/**
 * 探活：并发探测 version / tags / ps。
 * 每次开工前先调，用来识别 Mac 休眠导致的失联。
 */
export async function status() {
  const cfg = config();
  const started = Date.now();
  const probe = async (path) => {
    const t0 = Date.now();
    try {
      const data = await request(path, { timeoutMs: 8000 });
      return { ok: true, latency_ms: Date.now() - t0, data };
    } catch (error) {
      return { ok: false, latency_ms: Date.now() - t0, error: error.message };
    }
  };

  const [version, tags, ps] = await Promise.all([
    probe("/api/version"),
    probe("/api/tags"),
    probe("/api/ps"),
  ]);

  const reachable = version.ok;
  const installed = (tags.data?.models || []).map((m) => ({
    name: m.name,
    size_gb: m.size ? Number((m.size / 1e9).toFixed(2)) : null,
  }));
  const running = (ps.data?.models || []).map((m) => ({
    name: m.name,
    size_gb: m.size ? Number((m.size / 1e9).toFixed(2)) : null,
    expires_at: m.expires_at ?? null,
  }));

  const modelPresent = installed.some((m) => m.name === cfg.model);
  const notes = [];
  if (!reachable) {
    notes.push("Ollama 不可达：Mac 可能休眠或断网。先唤醒 mac.local 再重试。");
  } else if (!modelPresent) {
    notes.push(`目标模型 ${cfg.model} 未安装。已装：${installed.map((m) => m.name).join(", ") || "无"}`);
  }
  if (running.length > 0) {
    notes.push(`当前已加载：${running.map((m) => m.name).join(", ")}`);
  }

  return {
    base: cfg.base,
    model: cfg.model,
    reachable,
    model_present: modelPresent,
    latency_ms: Date.now() - started,
    version: version.data?.version ?? null,
    installed,
    running,
    notes,
  };
}
