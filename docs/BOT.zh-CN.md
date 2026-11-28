# Captae 的专用 BOT（中文说明）

这份文档讲清楚三件事：

1. 这套 BOT **是什么**（四个工作流 + 一个 CLI，管的是 `fxfnfxy/Captae` 这个 fork）；
2. **三层身份模型**——为什么默认就能用、什么时候才需要花钱花精力搞机器用户；
3. 上线前要开的**仓库权限**，以及从一个「够用的 BOT」升级成「更像人的 BOT」的路径和代价。

> 上游是 `sol1560/Captae`，本 fork 是 `fxfnfxy/Captae`。BOT 的坐标、标签表、关键词、阈值全部在
> `tools/captae-bot/bot.config.json` 里，工作流和 CLI 读的是同一份。

---

## 1. 这套 BOT 是什么

| 组成 | 位置 | 谁在跑 |
| --- | --- | --- |
| `bot-sync-upstream` | `.github/workflows/bot-sync-upstream.yml` | GitHub（每天 UTC 19:17 = 北京 03:17，也可手动） |
| `bot-triage` | `.github/workflows/bot-triage.yml` | GitHub（新 issue / 新 PR / PR 改标题） |
| `bot-health` | `.github/workflows/bot-health.yml` | GitHub（每天 UTC 00:23 = 北京 08:23，也可手动） |
| `bot-pr-guard` | `.github/workflows/bot-pr-guard.yml` | GitHub（PR 开/更新/重开） |
| `captae-bot` CLI | `tools/captae-bot/captae-bot.mjs` | 你的终端；工作流内部也调它 |

四件事，对应四个真问题：

- **同步**：fork 迟早落后上游。落后越久，合并冲突越难解。所以每天把上游 `main` 合进来，**只用 fast-forward，冲突就停手开 issue，绝不强推**——强推会静默丢掉 fork 上的改动，这是最贵的一类事故。
- **分流**：新 issue/PR 来了先自动打标签（`bug`、`docs`、`android`、`desktop`、`size/L`…），发一条只发一次的欢迎评论，告诉对方「怎么描述问题」「标题该用什么格式」。
- **体检**：每天一条固定标题的 issue（`[bot] 仓库健康报告`），内容覆盖落后多少、上游发了什么版本、依赖有没有已知漏洞、有哪些依赖过期。**同一条 issue 反复更新，不刷屏。**
- **守门**：PR 有冲突、混进了构建产物、改了受保护分支、描述空着 —— 一律只**评论 + 打标签**，不做 required check。人还是可以合，BOT 只负责把信息摆出来。

设计上的两条硬纪律：

1. **BOT 不阻塞人。** 除了「同步推送失败」这种真错误，其他一律 `::warning::` + 退出 0。BOT 失效不该让人合不了 PR。
2. **BOT 不覆盖人的改动。** `sync` 遇到脏工作区就停手，不 stash、不 reset；冲突就 abort。BOT 只在干净、可预测的状态下动手。

---

## 2. 三层身份模型

同一个 BOT，跑在三个地方就有三种「它是谁」。三层从零成本到有成本，逐层可选，**只上第一层就已经是一套完整可用的专用 BOT**。

### 第一层：GitHub Actions 内置身份 `github-actions[bot]`（默认，零配置）

- 用的是仓库自带的 `GITHUB_TOKEN`（工作流里写 `secrets.GITHUB_TOKEN`），**不需要任何额外 secret**。
- 身份显示为 `github-actions[bot]`，头像上有 `[bot]` 标记。
- 权限由工作流里的 `permissions:` 决定，**每个工作流都写了最小必要权限**：

  | 工作流 | `permissions` | 为什么 |
  | --- | --- | --- |
  | `bot-sync-upstream` | `contents: write`、`issues: write` | 要推 `main`；冲突时建 issue |
  | `bot-triage` | `contents: read`、`issues: write`、`pull-requests: write` | 打标签、发评论，不读代码 |
  | `bot-health` | `contents: read`、`issues: write` | 只读代码，写报告 issue |
  | `bot-pr-guard` | `contents: read`、`issues: write`、`pull-requests: write` | 打标签、发评论 |

- **能力边界（第一层够用的场景）**：标签、评论、issue、读取依赖树、推送**普通文件**。
- **两个硬限制**（就是「为什么要升级」的全部理由）：
  1. `GITHUB_TOKEN` **推不了** `.github/workflows/` 下的改动。上游一改工作流，同步就会在 push 那一步被拒：
     `refusing to allow a GitHub App to create or update workflow ... without 'workflows' permission`。
  2. `GITHUB_TOKEN` 推出来的提交**不会触发新的 workflow run**（GitHub 防递归规则）。同步推完，CI 可能不跑。

### 第二层：机器用户（machine user）+ fine-grained PAT（可选，推荐在需要碰工作流时上）

做法：注册一个独立账号（例如 `fxfnfxy-bot`），把它加成本仓库的 collaborator（`write` 就够），用它的 **fine-grained PAT** 存进 repo secret `BOT_PAT`。

工作流里统一这么写（**这是本仓库的既定写法**）：

```yaml
env:
  GH_TOKEN: ${{ secrets.BOT_PAT || secrets.GITHUB_TOKEN }}
```

`with:` 里也一样：

```yaml
      - uses: actions/checkout@v4
        with:
          token: ${{ secrets.BOT_PAT || secrets.GITHUB_TOKEN }}
```

含义：**有 `BOT_PAT` 就用机器用户身份，没有就自动退回 `github-actions[bot]`**。所以：

- 配 secret = 升级身份，**不用改任何工作流文件**；
- 删 secret = 立刻退回第一层，也不会坏。

这就是为什么四个工作流都用了这个写法而不是硬写 `BOT_PAT`：**同一套 YAML 在两种状态下都能跑**。

**注意（容易踩的坑）**：`||` 是 **GitHub Actions 表达式的回退**，不是 shell 逻辑。`secrets` 上下文里未设置的 secret 求值为空字符串，`||` 才会取右边。因此：

- ✅ 写在 `env:` / `with:` / 步骤级 `if:` 里 —— 有效；
- ❌ 写成 `run: echo ${{ secrets.BOT_PAT || secrets.GITHUB_TOKEN }}` —— 会把 token 打进日志，**绝对不要**；
- ❌ 在 `run:` 里当 shell 变量用 —— 无效（表达式在 hydration 阶段就算完了，到 shell 已经是字符串）。

另外：`secrets.BOT_PAT != ''` 这种判断是**可用**的（工作流里用它区分「有没有 PAT」来打不同的 `::notice::`），同样只在表达式位置有效。

fine-grained PAT 需要的权限（最小集）：

| 权限 | 级别 | 为什么 |
| --- | --- | --- |
| `Contents` | Read and write | 推 `main` |
| `Workflows` | Read and write | **只有它才能推 `.github/workflows/` 的改动**（第一层缺的就是这个） |
| `Issues` | Read and write | 建/更新 issue、评论 |
| `Pull requests` | Read and write | PR 打标签、评论 |
| `Metadata` | Read（自动带上） | 基础信息 |

经验值：有效期给 90 天，到期前用日历提醒换一次；或者干脆用下面第三层里说的「本地 + 定时跑」。

### 第三层：本地 CLI 用 `gh` 的登录身份

`captae-bot` 自己**不碰任何 token 文件**，身份完全由 `gh` 决定：

```bash
gh auth status          # 看当前是谁、有哪些 scope
cbot status             # 用这个身份读 fork/上游

# 临时切成机器用户，不动全局登录态：
GH_TOKEN=<机器用户 token> node tools/captae-bot/captae-bot.mjs sync
```

`doctor` 子命令会把这一层的常见问题一次报出来（未登录、scope 缺 `repo`/`workflow`、对仓库没有写权限、Actions 没开、workflow 默认权限是 `read`、四个工作流文件缺哪个），每条都带修复命令：

```bash
cbot doctor
# ✘ gh 已登录   未登录
#   → gh auth login -h github.com -p https -s repo,workflow
```

### 三层怎么选

| 你的处境 | 上哪一层 |
| --- | --- |
| 只想让 fork 自动跟上游、issue 自动打标签 | **第一层就够**，什么都不用配 |
| 上游经常改 `.github/workflows/`，同步老在 push 处失败 | 上**第二层**（`BOT_PAT` 带 `Workflows: write`） |
| 希望 BOT 的提交能触发 CI | 上**第二层** |
| 想让评论/提交出现在一个独立账号名下（便于过滤、可转交） | 上**第二层** |
| 只想手动跑、不想在 GitHub 上留任何 secret | 用**第三层**（本地 CLI + 自己的 `gh`） |

---

## 3. Actions 权限怎么开（上线检查清单）

1. **仓库 → Settings → Actions → General**
   - `Actions permissions`：选 `Allow all actions and reusable workflows`（或者至少允许本仓库的 workflow）。
   - `Workflow permissions`：选 **Read and write permissions**。默认常常是 `Read repository contents`，那样 `GITHUB_TOKEN` 连标签都打不了。
   - 建议勾上 **Allow GitHub Actions to create and approve pull requests**（BOT 现在不建 PR，将来要建时就不用再回来改）。
   - 对应命令（需要 admin 权限）：

     ```bash
     gh api -X PUT repos/fxfnfxy/Captae/actions/permissions/workflow \
       -F default_workflow_permissions=write -F can_approve_pull_request_reviews=true
     gh api -X PUT repos/fxfnfxy/Captae/actions/permissions -F enabled=true
     ```

2. **Actions 开关**：`Settings → Actions → General` 顶部必须是启用状态（fork 默认是启用的，但 clone 出来的 fork 有时第一次 push 前是关的）。

3. **工作流文件先在默认分支上**：`schedule` 和 `workflow_dispatch` 只认默认分支上的定义；`pull_request_target` 也从默认分支读。所以四个 `bot-*.yml` 合进 `main` 之后它们才会开始工作。

4. **（可选，第二层）secret**：

   ```bash
   gh secret set BOT_PAT --repo fxfnfxy/Captae      # 粘贴机器用户的 fine-grained PAT
   gh secret list --repo fxfnfxy/Captae             # 确认 BOT_PAT 在列表里
   ```

5. **（可选）分支保护**：如果给 `main` 开了保护，注意 `bot-sync-upstream` 是**直接推 `main`** 的。要么允许机器人 bypass，要么把 BOT 加进 `Restrict who can push` 的例外里，否则同步会在 push 处失败（会打 `::error::`，不会静默）。

6. **跑一遍自检**：

   ```bash
   cbot doctor
   gh workflow run bot-health.yml --repo fxfnfxy/Captae      # 手动触发一次看日志
   ```

---

## 4. 机器用户升级路径（从「够用」到「更像人」）

按代价从小到大，**每一档都能独立停在原地**：

### 档 0 · 什么都不做（当前状态）

`github-actions[bot]` + `GITHUB_TOKEN`。四个工作流全部可用，唯一代价是上面说的两个硬限制。

### 档 1 · 加 `BOT_PAT`（约 10 分钟）

1. 注册 `fxfnfxy-bot`（或任意名字）GitHub 账号，开 2FA；
2. 把它加成 `fxfnfxy/Captae` 的 collaborator（`Write`）；
3. 用这个账号生成 **fine-grained PAT**，只授权 `fxfnfxy/Captae` 一个仓库，权限按上表（**务必含 `Workflows: Read and write`**），有效期 90 天；
4. `gh secret set BOT_PAT --repo fxfnfxy/Captae`；
5. 手动跑一次 `bot-sync-upstream`，日志里应该出现 `::notice::使用机器用户身份：fxfnfxy-bot`。

**这一步之后**：同步能推工作流文件了，推出来的提交会触发 CI 了，评论/提交都挂在 `fxfnfxy-bot` 名下。

### 档 2 · 把成本也管起来（约 30 分钟）

- 90 天换一次 PAT：在日历里建提醒，或在本仓库开一条 issue 用 `bot-health` 的提醒顺带记着；
- 想更省事：把 PAT 换成 **GitHub App**（下面档 3 的第一步），App 的 installation token 一小时一换，不用手工续期。

### 档 3 · GitHub App（想彻底摆脱 PAT 续期）

1. 建一个 private GitHub App，权限同上（`Contents`、`Workflows`、`Issues`、`Pull requests`）；
2. 装到 `fxfnfxy/Captae`；
3. 工作流里加一步换 installation token（`actions/create-github-app-token`），把结果当 `GH_TOKEN` 用；
4. 身份显示为 `你的app[bot]`，权限比 PAT 更细、可随时吊销、没有过期焦虑。

代价：多一个 App 要维护，私钥要进 secret（`APP_PRIVATE_KEY`），排查问题时链路更长。**除非已经在用 App，否则档 1/2 就够。**

### 档 4 · 完全本地化（不想在 GitHub 上留 secret）

四个工作流全部停用，改成在你自己的机器/服务器上定时跑 CLI：

```bash
# crontab -e（Linux/macOS）或 Windows 任务计划程序
17 3 * * * cd /path/to/Captae && GH_TOKEN=... node tools/captae-bot/captae-bot.mjs sync --issue-on-conflict
23 8 * * * cd /path/to/Captae && GH_TOKEN=... node tools/captae-bot/captae-bot.mjs health --open-issue
```

好处：secret 不出自己的机器，能跑本地才有的检查（比如真机编译）。代价：机器睡了就不跑，日志得自己收。

---

## 5. 与仓库现有自动化的关系

- **CLA（`.github/workflows/cla.yml`）**：`bot-triage` 的欢迎评论里会提醒首次贡献者去签 CLA，但不代替 CLA 机器人——签名判定仍然只由 `cla.yml` 做，两者互不干扰。
- **CI（`.github/workflows/ci.yml`）**：`bot-pr-guard` **不是** required check，也不复述 CI 的结论。CI 管「代码对不对」，BOT 管「流程信息全不全」。
- **发版（`.github/workflows/release-winlinux.yml`）**：BOT 不触发发版，只在自己 `release-check` 里提示「上游有了 vX.Y.Z，fork 要不要跟着打」。真打 release 由人执行。

---

## 6. 已知限制（照实写）

1. `GITHUB_TOKEN` 不能推 `.github/workflows/`，也不触发后续 workflow run —— 要这两条就上第二层。
2. `mergeable` 由 GitHub 异步计算，刚 push 时可能是 `UNKNOWN`；`guard` 会重试 3 次，仍未知就提示「稍后重跑」，不会误报冲突。
3. `npm audit` 依赖 lockfile：本仓库根目录没有 `package.json`，CLI 会去 `apps/*` 里找（最多 3 层、最多 3 个目录），找不到就写「跳过 + 原因」。
4. `cargo audit` / `cargo outdated` 可能要现装（编译几分钟）：工作流用 `continue-on-error` + `timeout` 尽力装，装不上就在报告里写明跳过原因和修复命令，**不会让 job 失败**。
5. `triage` 是启发式分类：很长的设计稿正文可能命中多个词（已限制关键词标签最多 6 个、纯正文命中至少 2 个词）。标签只是分流提示，人可以随时改。
6. 同步冲突时 BOT 只负责**报告**（issue + 冲突文件列表 + 处理建议），不猜怎么解。冲突是人做的活。
7. `bot-health` 每小时只会更新同一条 issue；如果那份报告 issue 被手动关掉，下一次会重新开一条新的（按标题找**打开着的**那条）。

---

## 7. 一句话总结

**第一层就够用**：`GITHUB_TOKEN` + `github-actions[bot]`，四个工作流开箱即跑；
**要碰工作流文件或想让 BOT 的提交触发 CI**，加一个 `BOT_PAT` secret，工作流不用改（`${{ secrets.BOT_PAT || secrets.GITHUB_TOKEN }}` 自己会切）；
**本地**用 `gh` 的登录身份，或用 `GH_TOKEN` 临时指定机器用户。

详细命令和选项见 [`tools/captae-bot/README.md`](../tools/captae-bot/README.md)，阈值和词表见 `tools/captae-bot/bot.config.json`。
