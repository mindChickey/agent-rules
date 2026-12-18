---
name: plan-build-tab-comments
description: >-
  After planning, insert only short English @tab guide comments where the
  code should go, and stop before writing a runnable implementation. Use
  when the user asks to plan-build with tab comments, write guide comments
  for Tab completion, or says 只写引导注释.
disable-model-invocation: true
---

# Plan 之后只写引导注释

按下面的方式实现当前任务。不要写出可运行的实现。只在代码里插入注释，让用户用 Tab 补全真正的代码。

## 怎么写

- 只新增或修改注释。不写函数体、语句、表达式，不补全调用。
- 注释放在代码应该出现的位置。
- 需要新符号时，可以留下空的声明签名，签名上方只用注释描述函数体，不填写函数体。
- 写完注释就停。不要替用户按出实现，也不要在注释里贴整段可直接粘贴的代码。
- 注释必须精简。
- 把 cursor rules 中相关的条目也放进去
- 引导注释写成 `/* @tab … */`
- 每个注释之后加一个空行
- 注释使用英文
