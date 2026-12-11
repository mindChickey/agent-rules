---
name: diff-commit
description: 依次执行 git status, git difftool, git commit
disable-model-invocation: true
---

# diff-commit
  先执行 git status
  然后执行 git difftool, 当我看完时
  给出按钮，点击后执行 git commit -am
  commit message 要简短