// 代理层行为测试：用本地 stub 上游记录「代理实际发出去的请求体」。
// 跑法：cd mcp/local-ollama && npm test

import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROXY = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "proxy.js");

/** 假上游：记录收到的每个请求，回一个最小的 Ollama 风格 JSON。 */
async function startStub() {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({
        method: req.method,
        url: req.url,
        text: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: { content: "stub-ok" }, done_reason: "stop" }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const { port } = server.address();
  return {
    seen,
    url: `http://127.0.0.1:${port}`,
    close() {
      server.closeAllConnections?.();
      server.close();
    },
  };
}

/** 真的把 proxy.js 当子进程跑起来，从启动日志里拿实际端口（PORT=0）。 */
async function startProxy(upstreamUrl, extraEnv = {}) {
  const child = spawn(process.execPath, [PROXY], {
    env: {
      ...process.env,
      PORT: "0",
      PROXY_HOST: "127.0.0.1",
      OLLAMA_UPSTREAM: upstreamUrl,
      PROXY_QUIET: "1",
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stderr = [];
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => stderr.push(chunk));

  const url = await new Promise((resolve, reject) => {
    let buffered = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) reject(new Error(`proxy 启动超时: ${stderr.join("")}`));
    }, 5000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffered += chunk;
      const match = buffered.match(/listening on (http:\/\/[^\s]+)/);
      if (match && !settled) {
        settled = true;
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    child.on("exit", (code) => {
      if (!settled) {
        clearTimeout(timer);
        reject(new Error(`proxy 退出 code=${code}: ${stderr.join("")}`));
      }
    });
  });

  return { child, url };
}

async function withStack(extraEnv, fn) {
  const stub = await startStub();
  const proxy = await startProxy(stub.url, extraEnv);
  try {
    await fn({ stub, proxy });
  } finally {
    proxy.child.kill("SIGKILL");
    stub.close();
  }
}

function postJson(url, body) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("/api/chat 未带 think 时注入 think:false", async () => {
  await withStack({}, async ({ stub, proxy }) => {
    const res = await postJson(`${proxy.url}/api/chat`, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
    });
    assert.equal(res.status, 200);
    const sent = JSON.parse(stub.seen.at(-1).text);
    assert.equal(sent.think, false);
  });
});

test("/api/generate 同样注入 think:false", async () => {
  await withStack({}, async ({ stub, proxy }) => {
    await postJson(`${proxy.url}/api/generate`, { model: "m", prompt: "hi", stream: false });
    assert.equal(JSON.parse(stub.seen.at(-1).text).think, false);
  });
});

test("/api/chat 的 think:true 会被改成 false", async () => {
  await withStack({}, async ({ stub, proxy }) => {
    await postJson(`${proxy.url}/api/chat`, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
      think: true,
    });
    assert.equal(JSON.parse(stub.seen.at(-1).text).think, false);
  });
});

test("/v1/chat/completions 覆盖 reasoning_effort 且不产生重复键", async () => {
  await withStack({}, async ({ stub, proxy }) => {
    await postJson(`${proxy.url}/v1/chat/completions`, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      reasoning_effort: "low",
    });
    const raw = stub.seen.at(-1).text;
    const sent = JSON.parse(raw);
    assert.equal(sent.reasoning_effort, "none");
    assert.equal(raw.match(/"reasoning_effort"/g).length, 1);
  });
});

test("/v1/completions 未带 reasoning_effort 时补上 none", async () => {
  await withStack({}, async ({ stub, proxy }) => {
    await postJson(`${proxy.url}/v1/completions`, { model: "m", prompt: "hi" });
    assert.equal(JSON.parse(stub.seen.at(-1).text).reasoning_effort, "none");
  });
});

test("非 chat 路径原样透传", async () => {
  await withStack({}, async ({ stub, proxy }) => {
    const res = await fetch(`${proxy.url}/api/tags`);
    assert.equal(res.status, 200);
    const seen = stub.seen.at(-1);
    assert.equal(seen.method, "GET");
    assert.equal(seen.url, "/api/tags");
    assert.equal(seen.text, "");
  });
});

test("PROXY_PRESERVE_THINK=1 时不改写", async () => {
  await withStack({ PROXY_PRESERVE_THINK: "1" }, async ({ stub, proxy }) => {
    await postJson(`${proxy.url}/api/chat`, {
      model: "m",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
      think: true,
    });
    assert.equal(JSON.parse(stub.seen.at(-1).text).think, true);
  });
});
