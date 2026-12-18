---
name: task-commit
description: 把本次对话里已确定的决策要点写入 docs/design_points.md，交给用户修改，用户按下提交按钮后再 git commit 当前工作区的全部改动。在用户调用 /task-commit，或要求记录设计要点并提交时使用。
disable-model-invocation: true
---

# task-commit

先写设计要点，等用户改，按下「提交」后再 commit。按下之前不要执行 git commit。

## 1. 写入设计要点

读 `docs/design_points.md`。从本次对话提取用户已经定下来的决策，整理成短句，追加到 `# 设计要点` 下面。一条一行，用 `- `。

- 已有的要点不重复、不改写。
- 没有新决策就不要改文件，直接告诉用户。
- 代码里已经清楚的设计不要写进去。

写完后列出新增条目，告诉用户可以改 `docs/design_points.md`。

## 2. 按钮

用 AskQuestion 给出可点击选项，并接受用户回复 1 或 2：

1. 提交
2. 先不提交

选「先不提交」就停。用户之后说提交，或再选「提交」，再做第 3 步。提交时以当时工作区为准，包含用户对 `docs/design_points.md` 的修改。

## 3. 提交

只在用户选择「提交」后执行。提交当前工作区的全部改动，含未跟踪文件。

并行运行 `git status`、`git diff`（含暂存）、`git log -8 --oneline`。按近期提交风格写 1–2 句说明为什么改。用 HEREDOC 传提交说明。

- 暂存全部改动。
- 不要暂存密钥文件（`.env`、`credentials.json` 一类）。发现这类文件时告诉用户，并排除它们。
- 没有可提交的改动时不要空提交。
- 不要改 git config，不要 push，不要 `--no-verify`。
- 提交被 hook 拒绝时，修好后新建一次提交。
- 提交后再运行 `git status` 确认结果。
