# captae-bot · 这个 fork 的专用 BOT

一套只管本 fork（`fxfnfxy/Captae`）的自动化：同步上游、自动分流 issue/PR、每天一份仓库健康报告、PR 自检。
两半：

| 形态 | 在哪 | 干什么 |
| --- | --- | --- |
| 四个 GitHub Actions 工作流 | `.github/workflows/bot-*.yml` | 定时/事件驱动，跑在 GitHub 上，不需要人值守 |
| 一个单文件 CLI | `tools/captae-bot/captae-bot.mjs` | 本地跑同一套逻辑；工作流内部也是调它，行为只有一份 |

配置只有一份：`tools/captae-bot/bot.config.json`（上游、fork、标签表、关键词、受保护分支、同步策略、阈值）。
身份模型（GitHub Actions 内置身份 / 机器用户 / 本地 gh 身份三层）见 [docs/BOT.zh-CN.md](../../docs/BOT.zh-CN.md)。

---

## 1. CLI 用法

零依赖，直接用 node 跑（Node ≥ 18；仓库 CI 用 20+）：

```bash
node tools/captae-bot/captae-bot.mjs --help
node tools/captae-bot/captae-bot.mjs status
node tools/captae-bot/captae-bot.mjs doctor
```

不想每次写长路径，可以做个别名：

```bash
# bash / zsh（Windows 用 Git Bash 也一样）
alias cbot='node "$(git rev-parse --show-toplevel)/tools/captae-bot/captae-bot.mjs"'
# PowerShell
function cbot { node "$(git rev-parse --show-toplevel)\tools\captae-bot\captae-bot.mjs" @args }
```

### 子命令

| 命令 | 作用 | 会写 GitHub 吗 |
| --- | --- | --- |
| `status` | fork 与上游的领先/落后（本地 git 优先，没配 upstream 就用 compare API）、上游最新 tag、Actions 最近 5 次运行、打开的 `[bot]` issue 数 | 否 |
| `sync` | `fetch upstream` → `merge --ff-only` → 失败改普通 merge 检测冲突 → 冲突则 abort 并转 issue → push | 会（push / 建 issue）；`--dry-run` 不写 |
| `labels` | 按 `bot.config.json` 的标签表幂等创建/更新标签（颜色、描述一起对齐） | 会；`--dry-run` 只打印 |
| `triage --issue N` | 对某个 issue 跑一次关键词分类、打标签、发首帖欢迎评论（marker 去重） | 会；`--dry-run` 只打印 |
| `triage --pr N` | 同上，另加改动路径分类、`size/S\|M\|L`、Conventional Commits 检查（不合规只提醒） | 会；`--dry-run` 只打印 |
| `guard --pr N` | PR 自检：合并冲突、生成物/大文件/二进制、受保护分支、描述缺失 → 评论 + 标签 | 会；`--dry-run` 只打印 |
| `health` | 上游差距、release/tag 对比、`npm audit`/`cargo audit`、过期依赖；默认只打印 | 加 `--open-issue` 才写 issue |
| `release-check` | 对比上游 release，判断要不要在 fork 上建 release，并给出 `gh release create` 命令 | 否 |
| `doctor` | 检查 gh 是否安装/登录、token scope、仓库权限、Actions 是否启用、workflow 默认权限、`BOT_PAT` 是否存在、四个工作流是否就位；每条都带修复命令 | 否 |

### 常用选项

```
--repo <owner/name>   覆盖仓库（默认取 bot.config.json 的 fork）
--config <path>       配置文件路径（默认 tools/captae-bot/bot.config.json）
--path <dir>          本地仓库路径（默认从当前目录自动探测 git 根）
--json                输出机器可读 JSON（工作流就是这么调的）
--dry-run             只打印计划，不调用任何写接口
```

专属：`sync` 支持 `--no-push`、`--issue-on-conflict`、`--force`；`health` 支持 `--open-issue`、`--skip-audit`。

### 例子

```bash
# 我现在落后多少？Actions 绿不绿？
cbot status

# 只在本地算差距、看会合入哪些提交，不动任何东西
cbot sync --dry-run

# 真同步（工作区必须干净，否则它不动手）
cbot sync

# 冲突了，让 BOT 自己开 issue（工作流就是这么用的）
cbot sync --issue-on-conflict

# 手动补一次分类（比如有人改了标题）
cbot triage --pr 34 --dry-run
cbot triage --pr 34

# 本周健康报告，先看后写
cbot health
cbot health --open-issue

# 新机器上先自检一遍
cbot doctor
```

### 退出码

| 码 | 含义 |
| --- | --- |
| `0` | 正常（包含「无事可做」「冲突已转 issue」） |
| `1` | 参数错、环境缺东西、命令失败（stderr 会写清楚是哪个命令） |
| `2` | 需要人工介入（例如工作区脏拒绝同步、打标签失败） |

### 输出约定

- 人看的输出带 `✔ / ! / ✘` 和 `→ 修复建议`；`--json` 时只输出一个 JSON 对象，日志仍留在 stderr。
- 脚本里同时写 GitHub Actions 注解（`::notice::` / `::warning::` / `::error::`），在 Actions 日志里会高亮，本地跑只是多一行字。
- 任何 token 都不会被打印；身份完全由 `gh` 的登录态决定，CLI 不读也不存凭据。

---

## 2. 四个工作流

| 文件 | 触发 | 一句话 |
| --- | --- | --- |
| `.github/workflows/bot-sync-upstream.yml` | 每天 UTC 19:17（北京 03:17）+ 手动 | 把 fork 的 `main` 与上游 `main` 对齐；冲突不强推，转 issue |
| `.github/workflows/bot-triage.yml` | `issues.opened`、`pull_request_target(opened, edited)` | 按关键词/改动路径打标签，首帖欢迎，PR 标题不合 Conventional Commits 时提醒 |
| `.github/workflows/bot-health.yml` | 每天 UTC 00:23（北京 08:23）+ 手动 | 生成/更新一条「[bot] 仓库健康报告」issue |
| `.github/workflows/bot-pr-guard.yml` | `pull_request_target(opened, synchronize, reopened)` | 冲突/大文件/受保护分支/缺描述 → 评论 + 标签，**不阻塞合并** |

三个 `pull_request_target` 工作流都**不检出 PR 的代码**，只调 GitHub API（`checkout` 显式取 base 分支，`persist-credentials: false`），因此 PR 里塞脚本也影响不到它们。

手动触发：

```bash
gh workflow run bot-sync-upstream.yml --repo fxfnfxy/Captae
gh workflow run bot-sync-upstream.yml --repo fxfnfxy/Captae -f dry_run=true
gh workflow run bot-health.yml --repo fxfnfxy/Captae
```

---

## 3. 改行为改哪里

| 想改的东西 | 改哪 |
| --- | --- |
| 上游 owner/repo/branch、fork 分支 | `bot.config.json` → `upstream` / `fork` |
| 标签的名字/颜色/描述 | `bot.config.json` → `labels`（改完跑 `cbot labels`） |
| 自动打标签的关键词 | `bot.config.json` → `keywords` |
| 按改动路径打标签 | `bot.config.json` → `pathRules` |
| size 阈值、大文件阈值、描述最小长度 | `sizeThresholds` / `guard.largeFileThresholdBytes` / `guard.descriptionMinLength` |
| 受保护分支 | `protectedBranches` |
| 冲突 issue 标题、健康报告标题 | `sync.conflictIssueTitle` / `health.issueTitle` |
| 定时 | 工作流里的 `cron`（只有 UTC，注释里写了对应北京时间） |

改完 `bot.config.json` 不需要动工作流：工作流和 CLI 读的都是这一份。

---

## 4. 已知限制

1. **`GITHUB_TOKEN` 推不了 `.github/workflows/` 里的改动。** 上游要是改了工作流文件，用内置 token 推送会被拒：
   `refusing to allow a GitHub App to create or update workflow ... without 'workflows' permission`。
   解决办法是配 `BOT_PAT`（带 `Workflows: Read and write`），工作流会自动切到机器用户。
2. **`GITHUB_TOKEN` 推的提交不会触发新的 workflow run**（GitHub 的防递归规则）。所以 `bot-sync-upstream` 推完后 CI 可能不跑；要跑 CI 用 `BOT_PAT`。
3. **`secrets.BOT_PAT || secrets.GITHUB_TOKEN` 是表达式层面的回退**，不是 shell 逻辑：`secrets` 上下文里未设置的 secret 求值为空字符串，`||` 才取到右边。所以写在 `env:` / `with:` 里才对；写进 `run:` 里当 shell 变量用是无效的。
4. **`mergeable` 是异步算的**：PR 刚 push 时 GitHub 还返回 `UNKNOWN`。`guard` 内部会重试 3 次（每次 3 秒），仍未知就只提示「稍后重跑」。
5. **`npm audit` 需要 `package-lock.json`**：本仓库没有根 `package.json`，CLI 会去 `apps/*` 找（最多 3 层、最多 3 个目录）；找不到锁文件就是「跳过 + 原因」，不会假装通过。
6. **`cargo audit` / `cargo outdated` 可能要编译安装**：工作流里用 `continue-on-error` + `timeout` 尽力装，装不上就在报告里写明「跳过 + 修复命令」，绝不会让整个 job 失败。
7. **`triage` 只做启发式分类**：关键词命中多、正文很长的设计稿可能被打上偏多的标签（已限制：关键词标签最多 6 个，纯正文命中要求至少 2 个词）。标签只是分流提示，随时手动增减。
8. **`status` 的「Actions 最近 5 次运行」需要读 actions 权限**；fork 上还没有任何运行时会是空列表（这正常）。
9. **CLI 不做 git commit / 不 stash**：`sync` 遇到脏工作区直接停手（除非 `--force`），把决定权留给人。

---

## 5. 相关文档

- [docs/BOT.zh-CN.md](../../docs/BOT.zh-CN.md)：三层身份模型、Actions 权限怎么开、机器用户升级路径、与本仓库 CLA/CI 的关系。
- `bot.config.json`：所有阈值和词表的真实来源，注释写在 `$comment` 里。
