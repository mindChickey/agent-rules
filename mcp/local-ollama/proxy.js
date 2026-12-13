#!/usr/bin/env node
// 本地 Ollama 代理：给任何客户端强制关掉 thinking。
//
// 背景：think 只能作为「请求级」字段关闭；Modelfile 里的 PARAMETER think false
// 是无效指令（Ollama 的 PR 尚未合并）。第三方客户端（ollama-mcp、castor 等）不发
// 这个字段时，思考 token 会吃光 num_predict，正文变成 0 字符。
//
// 用法：把客户端的 base URL 指到本代理即可，客户端代码不用改。
//
//   node mcp/local-ollama/proxy.js
//   OLLAMA_HOST=http://127.0.0.1:11435 node some-mcp-server
//
// 环境变量：
//   PORT                     监听端口，默认 11435
//   PROXY_HOST               监听地址，默认 127.0.0.1
//   OLLAMA_UPSTREAM          上游地址，默认 http://mac.local:11434
//   PROXY_PRESERVE_THINK=1   不改写请求（调试用，恢复客户端原始行为）
//   PROXY_QUIET=1            只输出错误，不打每请求日志

import http from "node:http";
import { URL, pathToFileURL } from "node:url";

const PORT = Number(process.env.PORT ?? 11435);
const BIND = process.env.PROXY_HOST || "127.0.0.1";
const UPSTREAM = new URL(process.env.OLLAMA_UPSTREAM || "http://mac.local:11434");
const PRESERVE = process.env.PROXY_PRESERVE_THINK === "1";
const QUIET = process.env.PROXY_QUIET === "1";
const MAX_BODY = 32 * 1024 * 1024;

// Ollama 原生接口用顶层 think；OpenAI 兼容接口用 reasoning_effort。
const CHAT_PATHS = new Set(["/api/chat", "/api/generate"]);
const OPENAI_PATHS = new Set(["/v1/chat/completions", "/v1/completions"]);

function normalizePath(pathname) {
  const trimmed = String(pathname ?? "").replace(/\/+$/, "");
  return trimmed || "/";
}

/** 拼上游路径，避免把 "/" 和 "/api/chat" 拼成 "//api/chat"。 */
function joinUrlPath(base, pathname) {
  const left = String(base ?? "").replace(/\/+$/, "");
  const right = pathname.startsWith("/") ? pathname : `/${pathname}`;
  return `${left}${right}` || "/";
}

/**
 * 返回改写后的请求体；返回 null 表示原样透传。
 * 覆盖而不是追加：同名键重复会带来「谁生效取决于合并顺序」的问题。
 */
export function rewrite(body, pathname) {
  if (PRESERVE || !body || typeof body !== "object" || Array.isArray(body)) return null;
  const target = normalizePath(pathname);
  if (CHAT_PATHS.has(target)) {
    if (body.think === false) return null;
    return { ...body, think: false };
  }
  if (OPENAI_PATHS.has(target)) {
    if (body.reasoning_effort === "none") return null;
    return { ...body, reasoning_effort: "none" };
  }
  return null;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        const error = new Error(`请求体超过 ${MAX_BODY} 字节`);
        error.statusCode = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, payload) {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const text = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

/** 非流式 JSON 响应里取正文/思考长度，空输出在日志里一眼可见。 */
function inspect(text) {
  try {
    const data = JSON.parse(text);
    const message = data?.message ?? data?.choices?.[0]?.message ?? {};
    const content = typeof message.content === "string" ? message.content : null;
    const thinking =
      typeof message.thinking === "string"
        ? message.thinking
        : typeof message.reasoning_content === "string"
          ? message.reasoning_content
          : "";
    return {
      chars: content === null ? null : content.length,
      thinking: thinking.length,
      done: data?.done_reason ?? data?.choices?.[0]?.finish_reason ?? null,
    };
  } catch {
    return { chars: null, thinking: null, done: null };
  }
}

function logLine({ req, pathname, bare, rewritten, status, startedAt, info }) {
  if (QUIET) return;
  const ms = Date.now() - startedAt;
  const action = !rewritten
    ? "pass"
    : CHAT_PATHS.has(bare)
      ? "think=false"
      : "reasoning_effort=none";
  const detail =
    info.chars === null || info.chars === undefined
      ? ` bytes=${info.bytes ?? 0}`
      : ` chars=${info.chars} thinking=${info.thinking} done=${info.done ?? "?"}`;
  const flags = [];
  if (info.chars === 0) flags.push("EMPTY-OUTPUT");
  if (info.chars === 0 && info.thinking > 0) flags.push("THINK-ATE-BUDGET");
  console.log(
    `${req.method} ${pathname} -> ${action} status=${status} ${ms}ms${detail}${flags.length ? ` ${flags.join(" ")}` : ""}`
  );
}

export function createServer() {
  return http.createServer(async (req, res) => {
    const startedAt = Date.now();
    const parsed = new URL(req.url || "/", "http://localhost");
    const pathname = parsed.pathname;
    const bare = normalizePath(pathname);

    let raw = Buffer.alloc(0);
    let body = null;
    try {
      raw = await readBody(req);
      if (raw.length) body = JSON.parse(raw.toString("utf8"));
    } catch (error) {
      sendJson(res, error.statusCode || 400, { error: `proxy: ${error.message}` });
      return;
    }

    const rewritten = rewrite(body, pathname);
    const outgoing = rewritten ? Buffer.from(JSON.stringify(rewritten)) : raw;

    const headers = { ...req.headers };
    delete headers["content-length"];
    // 让上游回明文：压缩后的响应没法在日志里判断正文是否为空。
    delete headers["accept-encoding"];
    if (req.method !== "GET" && req.method !== "HEAD" && outgoing.length) {
      headers["content-length"] = String(outgoing.length);
    }

    const upstream = http.request({
      protocol: UPSTREAM.protocol,
      hostname: UPSTREAM.hostname,
      port: UPSTREAM.port || (UPSTREAM.protocol === "https:" ? 443 : 80),
      method: req.method,
      path: `${joinUrlPath(UPSTREAM.pathname, pathname)}${parsed.search}`,
      headers,
    });

    req.on("aborted", () => upstream.destroy());
    res.on("close", () => {
      if (!res.writableEnded) upstream.destroy();
    });

    upstream.on("error", (error) => {
      sendJson(res, 502, { error: `proxy: 上游不可达 ${UPSTREAM.origin}: ${error.message}` });
    });

    upstream.on("response", (up) => {
      const status = up.statusCode || 502;
      const contentType = String(up.headers["content-type"] || "");
      const isJson = contentType.includes("application/json") && req.method !== "HEAD";

      if (!isJson) {
        // 流式响应（ndjson / event-stream）：边收边转，不缓存。
        res.writeHead(status, up.headers);
        let bytes = 0;
        up.on("data", (chunk) => {
          bytes += chunk.length;
        });
        up.on("end", () =>
          logLine({ req, pathname, bare, rewritten, status, startedAt, info: { bytes } })
        );
        up.pipe(res);
        return;
      }

      const chunks = [];
      let size = 0;
      let overflow = false;
      up.on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) {
          overflow = true;
          up.destroy();
          return;
        }
        chunks.push(chunk);
      });
      up.on("error", () => {
        if (overflow) {
          sendJson(res, 502, { error: "proxy: 上游响应过大" });
        } else {
          sendJson(res, 502, { error: "proxy: 读取上游响应失败" });
        }
      });
      up.on("end", () => {
        if (overflow) return;
        const buffer = Buffer.concat(chunks);
        const info = inspect(buffer.toString("utf8"));
        const outHeaders = { ...up.headers, "content-length": String(buffer.length) };
        delete outHeaders["transfer-encoding"];
        res.writeHead(status, outHeaders);
        res.end(buffer);
        logLine({ req, pathname, bare, rewritten, status, startedAt, info });
      });
    });

    upstream.end(outgoing);
  });
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const server = createServer();
  // 长生成不能被超时截断。
  server.timeout = 0;
  server.requestTimeout = 0;
  server.headersTimeout = 0;
  server.on("clientError", (_error, socket) => {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  server.listen(PORT, BIND, () => {
    const address = server.address();
    const shown = address && typeof address === "object" ? address.port : PORT;
    console.log(`local-ollama proxy listening on http://${BIND}:${shown} -> ${UPSTREAM.origin}`);
    if (PRESERVE) console.log("PROXY_PRESERVE_THINK=1：不改写请求（调试模式）");
  });
  const shutdown = () => server.close(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
