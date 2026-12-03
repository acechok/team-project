# 团队协作规范

本项目（BCP 取证分析套件 v5.6.3）使用 Git + GitHub 协作，支持人和 WorkBuddy（AI Agent）共同开发。

**仓库地址**：https://github.com/acechok/team-project.git

所有改动通过 Pull Request 合入 `main`，禁止直接 push。

## 0. 开始前必读

- **必须从 GitHub clone，禁止复制别人的文件夹**——复制的目录没有正确的 `.git`，冲突无法自动合并。
- `assets/engine/`（约 612MB：ONNX 模型 + vendor 运行环境）**不在仓库里**，从运行部署包 `bcp-forensics-suite-v5.6.3` 获取，不要提交。
- 不要提交 `.env`、`*.p12`、`*.key`、token、案件数据。

```bash
git clone https://github.com/acechok/team-project.git
cd team-project
git config user.name "你的名字"
git config user.email "你的邮箱"
```

## 1. 分支约定

| 分支 | 用途 | 命名示例 |
|---|---|---|
| `main` | 稳定主线，受保护，禁止直接 push | — |
| `feature/*` | 新功能 | `feature/fts-import-speed` |
| `fix/*` | 修 bug | `fix/token-expiry` |
| `chore/*` | 配置 / 依赖 / 文档 | `chore/update-ci` |

**每个任务一个分支、一个提交边界。** 给 WorkBuddy 下任务时写清「只改哪个文件/目录」，避免两边同时改同一处。

每次开工先同步主线：

```bash
git checkout main && git pull
git checkout -b feature/你的任务名
```

## 2. 提交规范

采用 Conventional Commits。

格式：`<类型>: <简短描述>`，类型包括 `feat` / `fix` / `docs` / `style` / `refactor` / `test` / `chore`。

小步提交，每次提交能独立回滚。提交前自查：

```bash
git diff                      # 人看一遍
git status                    # 确认没有误入的密钥、临时文件
```

## 3. 解决冲突

只有「同一处改动」Git 才会卡住；不同文件/不同行会自动合并。

```bash
git status                      # 定位冲突文件
git diff                        # 看 <<<<<<< / ======= / >>>>>>> 标记
git diff --ours <file>          # 当前分支版本
git diff --theirs <file>        # 对方版本
```

三种解法：

1. **手动融合**：删掉标记，保留两边正确逻辑。
2. **让 WorkBuddy 合并**（推荐）：把冲突文件 + 两边 diff 一起交给 AI，让它分析意图后合成一版。
3. **选边**：`git checkout --ours <file>` 或 `--theirs <file>`。
   ⚠️ `merge` 时 ours=当前分支；`rebase` 时含义相反，务必先 `git diff --ours` 确认。

收尾：

```bash
git add <file>
git commit                      # rebase 场景用 git rebase --continue
# 放弃本次合并：git merge --abort / git rebase --abort
```

**预防 > 解决**：按文件划分所有权，别让两个 Agent 同时改一个文件；勤 `git pull --rebase`。

## 4. 版本回溯

先问一句：**改动共享出去了吗？** 这决定用哪个命令。

```bash
git log --oneline --graph --all -20     # 找目标提交
git show <hash>                         # 确认改了什么
```

### 已推送（公开历史，不能改写）

```bash
git revert <hash>                       # 生成反向提交，最安全
git revert <hash1>..<hash2>             # 撤销一段
```

### 仅本地（可改写历史）

```bash
git reset --soft <hash>                 # 改动留在暂存区
git reset --mixed <hash>               # 改动留在工作区（默认）
git reset --hard <hash>                # 全部丢弃（危险）
```

### 只回退某个文件

```bash
git restore --source=<hash> -- <file>   # 老写法 git checkout <hash> -- <file>
```

### 后悔药

```bash
git reflog                              # 找回被 reset 掉的 commit hash
git reset --hard <hash-from-reflog>

git stash && git stash pop              # 临时存/取改动
```

**优先级：能 `revert` 就别 `reset --hard`。**

## 5. WorkBuddy 协作约定

- **同一个仓库**：每个会话是独立工作区，必须从本仓库 clone/切分支，不要复制代码副本。
- **任务边界**：一次任务只改指定文件/目录，提交信息写清「改了什么、为什么」。
- **提交前 review**：`git diff` 看一遍，或让 AI 自查 diff。
- **多 Agent 并行**：按文件分配所有权，避免并发改同一文件。
- **分支保护**：`main` 开启保护，禁止 force push；本地配 `git config pull.rebase true`。
- **推送注意**：Windows 下若 push 报 `schannel` 或 `RPC failed`，执行
  `git config http.sslBackend openssl` 后重试。
