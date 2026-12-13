// 只读工具层：所有工具都在工作区（Linux）本地执行，模型只负责决定调什么。
// 沙箱原则：路径必须落在 WORKSPACE_ROOT 内；shell 只允许白名单命令 + 白名单参数；
// 全程禁止写入、禁止 shell 解释（用 execFile + argv，不经过 shell）。

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { realpath, readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";

const execFileAsync = promisify(execFile);

export const MAX_TOOL_OUTPUT = 2500;
const COMMAND_TIMEOUT_MS = 15_000;
const MAX_FILE_SCAN = 400_000;

function workspaceRoot() {
  return path.resolve(process.env.WORKSPACE_ROOT || process.cwd());
}

export function clip(text) {
  const s = String(text ?? "");
  if (s.length <= MAX_TOOL_OUTPUT) return s;
  return `${s.slice(0, MAX_TOOL_OUTPUT)}\n... [已截断，原始 ${s.length} 字符]`;
}

/** 把用户给的路径解析到工作区内，越界直接抛错。 */
async function resolveInside(userPath) {
  const base = workspaceRoot();
  const target = path.resolve(base, userPath ?? ".");
  let real;
  try {
    real = await realpath(target);
  } catch {
    real = target; // 不存在的路径按字面判断，交由后续读取报错
  }
  const rel = path.relative(base, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`路径越界：${userPath} 不在工作区内`);
  }
  return real;
}

/* ------------------------------ read tools ------------------------------ */

async function grep({ pattern, glob }) {
  if (!pattern || typeof pattern !== "string") throw new Error("pattern 必填");
  if (pattern.length > 200) throw new Error("pattern 过长");
  const args = [
    "-rn",
    "-I",
    "--exclude-dir=node_modules",
    "--exclude-dir=.git",
    "--exclude-dir=dist",
    "--exclude-dir=build",
  ];
  if (glob) args.push(`--include=${glob}`);
  // `--` 之后 pattern 不会被当成选项，避免模型构造 `-f` 之类的注入。
  args.push("--", pattern, ".");
  try {
    const { stdout } = await execFileAsync("grep", args, {
      cwd: workspaceRoot(),
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      encoding: "utf8",
    });
    return clip(stdout.trim() || "无命中");
  } catch (error) {
    if (error.code === 1) return "无命中"; // grep 无匹配返回 1
    throw new Error(`grep 失败: ${error.message}`);
  }
}

async function readFileTool({ path: filePath, start_line, max_lines }) {
  const abs = await resolveInside(filePath);
  const info = await stat(abs);
  if (!info.isFile()) throw new Error(`${filePath} 不是普通文件`);
  if (info.size > MAX_FILE_SCAN) throw new Error(`文件过大（${info.size} 字节），请用 start_line/max_lines 分段读`);
  const raw = await readFile(abs, "utf8");
  const lines = raw.split("\n");
  const start = Math.max(1, Number(start_line) || 1);
  const limit = Math.max(1, Math.min(Number(max_lines) || 400, 800));
  const slice = lines.slice(start - 1, start - 1 + limit);
  const numbered = slice.map((line, i) => `${String(start + i).padStart(4, " ")}| ${line}`).join("\n");
  const suffix = start - 1 + limit < lines.length ? `\n... [文件共 ${lines.length} 行，已读 ${start}-${start + slice.length - 1}]` : "";
  return clip(numbered + suffix);
}

async function listDir({ path: dirPath }) {
  const abs = await resolveInside(dirPath);
  const entries = await readdir(abs, { withFileTypes: true });
  const rows = entries
    .filter((e) => !["node_modules", ".git"].includes(e.name))
    .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
    .map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  return clip(rows.join("\n") || "(空目录)");
}

/* --------------------------- whitelisted shell --------------------------- */

const LS_FLAGS = new Set(["-l", "-a", "-h", "-1", "-d", "-A", "-F", "-r", "-t", "-S", "-la", "-al", "-lh", "-alh", "-lah"]);
const WC_FLAGS = new Set(["-l", "-c", "-w", "-m"]);
const GIT_SUBCOMMANDS = new Set(["status", "log", "diff", "show", "ls-files", "branch", "rev-parse"]);
const GIT_FORBIDDEN_ARG = /^(-C|--git-dir|--work-tree|-c|--output|-o|--exec|--ext-diff|--no-index|--upload-pack)/;
const GIT_FORBIDDEN_BRANCH = /^(-d|-D|-m|-M|--delete|--move|--force|-f)$/;

function assertSafeArg(arg, command) {
  if (typeof arg !== "string") throw new Error("参数必须是字符串");
  if (arg.includes("\0") || arg.includes("\n")) throw new Error("参数含非法字符");
  if (arg.startsWith("-")) {
    if (command === "ls" && LS_FLAGS.has(arg)) return;
    if (command === "wc" && WC_FLAGS.has(arg)) return;
    throw new Error(`不允许的参数 ${arg}（${command} 只接受白名单开关）`);
  }
}

async function runLs(args) {
  const checked = [];
  for (const arg of args.length ? args : ["."]) {
    assertSafeArg(arg, "ls");
    if (!arg.startsWith("-")) await resolveInside(arg);
    checked.push(arg);
  }
  const { stdout } = await execFileAsync("ls", checked, { cwd: workspaceRoot(), timeout: COMMAND_TIMEOUT_MS, encoding: "utf8" });
  return clip(stdout.trim() || "(无输出)");
}

async function runWc(args) {
  const checked = [];
  for (const arg of args) {
    assertSafeArg(arg, "wc");
    if (!arg.startsWith("-")) await resolveInside(arg);
    checked.push(arg);
  }
  if (!checked.some((a) => !a.startsWith("-"))) throw new Error("wc 需要至少一个文件路径");
  const { stdout } = await execFileAsync("wc", checked, { cwd: workspaceRoot(), timeout: COMMAND_TIMEOUT_MS, encoding: "utf8" });
  return clip(stdout.trim());
}

async function runGit(args) {
  const [sub, ...rest] = args;
  if (!sub || !GIT_SUBCOMMANDS.has(sub)) {
    throw new Error(`git 子命令 ${sub ?? "(空)"} 不在白名单：${[...GIT_SUBCOMMANDS].join(", ")}`);
  }
  for (const arg of rest) {
    if (GIT_FORBIDDEN_ARG.test(arg)) throw new Error(`git 参数 ${arg} 被禁止`);
    if (sub === "branch" && GIT_FORBIDDEN_BRANCH.test(arg)) throw new Error("git branch 只允许查看，不允许增删改");
  }
  const { stdout } = await execFileAsync("git", ["--no-pager", sub, ...rest], {
    cwd: workspaceRoot(),
    timeout: COMMAND_TIMEOUT_MS,
    maxBuffer: 4 * 1024 * 1024,
    encoding: "utf8",
    env: { ...process.env, GIT_PAGER: "cat", GIT_OPTIONAL_LOCKS: "0", GIT_EXTERNAL_DIFF: "", GIT_TERMINAL_PROMPT: "0" },
  });
  return clip(stdout.trim() || "(无输出)");
}

async function shell({ command, args }) {
  if (!command) throw new Error("command 必填");
  const list = Array.isArray(args) ? args : [];
  switch (command) {
    case "ls":
      return runLs(list);
    case "wc":
      return runWc(list);
    case "git":
      return runGit(list);
    default:
      throw new Error(`命令 ${command} 不在白名单（只允许 ls / wc / git 只读子命令）`);
  }
}

/* ----------------------------- tool registry ----------------------------- */

export const TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: "grep",
      description: "在工作区内递归搜索文件内容，返回 文件:行号:内容。自动跳过 node_modules/.git/dist。",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "要搜索的正则或字面量" },
          glob: { type: "string", description: "可选的文件名过滤，例如 *.js" },
        },
        required: ["pattern"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description: "读取工作区内某个文件，返回带行号的内容。大文件请用 start_line / max_lines 分段。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "相对工作区根的路径" },
          start_line: { type: "number", description: "起始行，默认 1" },
          max_lines: { type: "number", description: "最多读多少行，默认 400，上限 800" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "列出工作区内某个目录的内容，目录以 / 结尾。",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "相对工作区根的目录，默认 ." } },
      },
    },
  },
  {
    type: "function",
    function: {
      name: "shell",
      description:
        "执行白名单只读命令。command 只能是 ls、wc，或 git 的只读子命令（status/log/diff/show/ls-files/branch/rev-parse）。不允许写入、删除或任何修改操作。",
      parameters: {
        type: "object",
        properties: {
          command: { type: "string", description: "ls | wc | git" },
          args: { type: "array", items: { type: "string" }, description: "参数数组，例如 [\"status\", \"--short\"]" },
        },
        required: ["command"],
      },
    },
  },
];

export function schemasFor({ allowShell }) {
  return allowShell ? TOOL_SCHEMAS : TOOL_SCHEMAS.filter((t) => t.function.name !== "shell");
}

export async function executeTool(name, rawArgs, { allowShell = true } = {}) {
  let args = rawArgs;
  if (typeof args === "string") {
    try {
      args = JSON.parse(args);
    } catch {
      throw new Error("工具参数不是合法 JSON");
    }
  }
  args = args || {};
  switch (name) {
    case "grep":
      return grep(args);
    case "read_file":
      return readFileTool(args);
    case "list_dir":
      return listDir(args);
    case "shell":
      if (!allowShell) throw new Error("本会话未开启 shell 工具");
      return shell(args);
    default:
      throw new Error(`未知工具 ${name}`);
  }
}
