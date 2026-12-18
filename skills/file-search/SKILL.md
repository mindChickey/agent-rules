---
name: file-search
description: >-
  Find a file by filename in the http-server directory index at
  http://127.0.0.1:8080 (HTTP_FILE_BASE). Use when the user asks to locate a
  file on that web server, in its served directory listing, or by filename
  under 127.0.0.1:8080 or http-server. Use only for that HTTP listing, and
  leave local workspace files to the editor search tools.
---

# 在 http-server 目录里按文件名查找

运行本目录的脚本，文件名原样传入：

```bash
node .cursor/skills/file-search/file-search "<filename>"
```

用户要求包含匹配、模糊匹配或不区分大小写时，加上 `--contains`。

把脚本输出的 JSON 告诉用户：`path`、`url`、`size`、`modified`。`message` 为「未命中」时直接说明没找到。
