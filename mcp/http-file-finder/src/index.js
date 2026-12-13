import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

const DEFAULT_BASE = "http://127.0.0.1:8080";
const MAX_PAGES = 500;
const MAX_MATCHES = 50;

const ROW_PATTERN = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
const MODIFIED_PATTERN = /<td class="last-modified">([^<]*)<\/td>/i;
const SIZE_PATTERN = /<td class="file-size"><code>([^<]*)<\/code><\/td>/i;
const NAME_PATTERN = /<td class="display-name"><a href="([^"]*)">([^<]*)<\/a><\/td>/i;

function baseUrl() {
  const raw = process.env.HTTP_FILE_BASE || DEFAULT_BASE;
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("HTTP_FILE_BASE must be http or https");
  }
  if (!url.pathname.endsWith("/")) url.pathname += "/";
  return url;
}

function decodeHtml(text) {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#39;", "'");
}

function basenameOf(label) {
  const trimmed = label.endsWith("/") ? label.slice(0, -1) : label;
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
}

function parseListing(html, pageUrl) {
  const entries = [];
  for (const match of html.matchAll(ROW_PATTERN)) {
    const row = match[1];
    const nameMatch = NAME_PATTERN.exec(row);
    if (!nameMatch) continue;
    const href = decodeHtml(nameMatch[1]);
    const label = decodeHtml(nameMatch[2]);
    const sizeMatch = SIZE_PATTERN.exec(row);
    const modifiedMatch = MODIFIED_PATTERN.exec(row);
    let resolved;
    try {
      resolved = new URL(href, pageUrl);
    } catch {
      continue;
    }
    const isDirectory = href.endsWith("/") || label.endsWith("/");
    entries.push({
      url: resolved,
      href,
      label,
      isDirectory,
      size: sizeMatch ? sizeMatch[1] : "",
      modified: modifiedMatch ? modifiedMatch[1] : "",
    });
  }
  return entries;
}

function isParentOrSelf(entry) {
  const name = basenameOf(entry.label);
  return name === "." || name === ".." || entry.href === "." || entry.href === "..";
}

function isGitDirectory(url) {
  const parts = url.pathname.split("/").filter(Boolean);
  return parts[parts.length - 1] === ".git";
}

function underBase(url, base) {
  return url.origin === base.origin && url.pathname.startsWith(base.pathname);
}

function matchesName(label, filename, exact) {
  const name = basenameOf(label);
  if (exact) return name === filename;
  return name.toLowerCase().includes(filename.toLowerCase());
}

async function findFile(filename, exact) {
  const root = baseUrl();
  const queue = [root.href];
  const seen = new Set();
  const matches = [];
  const errors = [];
  let pages = 0;

  while (queue.length > 0 && pages < MAX_PAGES && matches.length < MAX_MATCHES) {
    const pageUrl = new URL(queue.shift());
    const key = pageUrl.origin + pageUrl.pathname;
    if (seen.has(key)) continue;
    seen.add(key);
    pages += 1;

    let html;
    try {
      const response = await fetch(pageUrl, { headers: { Accept: "text/html" } });
      if (!response.ok) {
        errors.push(`${pageUrl.pathname} HTTP ${response.status}`);
        continue;
      }
      const contentType = response.headers.get("content-type") || "";
      if (!contentType.includes("text/html")) continue;
      html = await response.text();
    } catch (error) {
      errors.push(`${pageUrl.pathname} ${error.message}`);
      continue;
    }

    if (!html.includes("Index of")) continue;

    for (const entry of parseListing(html, pageUrl)) {
      if (!underBase(entry.url, root) || isParentOrSelf(entry)) continue;
      if (entry.isDirectory) {
        if (isGitDirectory(entry.url)) continue;
        const dirKey = entry.url.origin + entry.url.pathname;
        if (!seen.has(dirKey)) queue.push(entry.url.href);
        continue;
      }
      if (!matchesName(entry.label, filename, exact)) continue;
      matches.push({
        path: decodeURIComponent(entry.url.pathname),
        url: entry.url.href,
        size: entry.size,
        modified: entry.modified,
      });
      if (matches.length >= MAX_MATCHES) break;
    }
  }

  const payload = { base: root.href, filename, exact, matches };
  if (matches.length === 0) {
    payload.message = errors.length > 0 ? `未命中。读取目录时出错: ${errors[0]}` : "未命中";
  }
  if (pages >= MAX_PAGES || matches.length >= MAX_MATCHES) payload.truncated = true;
  if (errors.length > 0) payload.errors = errors.slice(0, 10);
  return payload;
}

function createServer() {
  const server = new McpServer({ name: "http-file-finder", version: "1.0.0" });

  server.registerTool(
    "find_file",
    {
      title: "Find file by name",
      description:
        "在 HTTP_FILE_BASE（默认 http://127.0.0.1:8080）的 http-server 目录索引里按文件名递归查找，返回 path、url、size、modified。",
      inputSchema: z.object({
        filename: z.string().min(1).describe("要找的文件名，例如 main.c 或 SKILL.md"),
        exact: z
          .boolean()
          .optional()
          .describe("为 true（默认）时精确匹配文件名；为 false 时按文件名做不区分大小写的子串匹配"),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ filename, exact }) => {
      try {
        const result = await findFile(filename, exact !== false);
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return { isError: true, content: [{ type: "text", text: `查找失败: ${error.message}` }] };
      }
    }
  );

  return server;
}

void serveStdio(createServer);
console.error("http-file-finder MCP server running on stdio");
