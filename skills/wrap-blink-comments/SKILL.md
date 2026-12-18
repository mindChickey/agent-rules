---
name: wrap-blink-comments
description: >-
  Wrap every automatically generated code segment in /* @blink ... */
  comments. Use whenever writing, inserting, editing, or generating code,
  including new functions, replacements, and code blocks.
disable-model-invocation: true
---

# 用 @blink 注释包裹生成的代码

用这个格式 `/* @blink ... */` 的注释，把自动生成的每段代码都包裹起来，使其不生效。

用这个格式 `/* @blink delete ... */` 的注释，把应该删除的每段代码都包裹起来，使其不生效。

