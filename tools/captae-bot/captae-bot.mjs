#!/usr/bin/env node
/**
 * captae-bot —— Captae fork（fxfnfxy/Captae）的专用 BOT 命令行工具。
 *
 * 设计要点：
 *  - 只用 Node 内置模块（node:child_process / node:fs / node:path / node:os / node:process），零第三方依赖。
 *  - 所有 GitHub 操作走 `gh` CLI，所有本地仓库操作走 `git`；不内嵌、不读取、不打印任何 token，
 *    身份完全由 `gh` 的登录态（或 GH_TOKEN 环境变量）决定。
 *  - 仓库默认取 bot.config.json 里的 fork，可用 --repo owner/name 覆盖。
 *  - 每个子命令都支持 --json，给工作流和脚本调用；人看的输出默认带结论与下一步建议。
 *
 * 退出码：0 = 正常（含「无事可做」「冲突已转 issue」）；1 = 参数/环境/命令失败；2 = 需要人工介入且无法自动处理。
 */

import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import process from 'node:process';

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(__filename);
const DEFAULT_CONFIG_PATH = path.join(SCRIPT_DIR, 'bot.config.json');
const REPO_ROOT_HINT = path.resolve(SCRIPT_DIR, '..', '..');

/* ------------------------------------------------------------------ *
 * 输出与颜色
 * ------------------------------------------------------------------ */

const COLOR = process.stdout.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb';
const c = {
  bold: (s) => (COLOR ? `\u001b[1m${s}\u001b[0m` : s),
  dim: (s) => (COLOR ? `\u001b[2m${s}\u001b[0m` : s),
  red: (s) => (COLOR ? `\u001b[31m${s}\u001b[0m` : s),
  green: (s) => (COLOR ? `\u001b[32m${s}\u001b[0m` : s),
  yellow: (s) => (COLOR ? `\u001b[33m${s}\u001b[0m` : s),
  blue: (s) => (COLOR ? `\u001b[34m${s}\u001b[0m` : s),
  cyan: (s) => (COLOR ? `\u001b[36m${s}\u001b[0m` : s),
};

const OUT = [];
/** 打印一行（--json 时同时留档，不落盘，只保证人看时不抖） */
function say(line = '') {
  OUT.push(line);
  process.stdout.write(line + '\n');
}
function title(text) {
  say('');
  say(c.bold(c.cyan(`== ${text} ==`)));
}
function item(label, value) {
  say(`  ${c.dim(label.padEnd(14))} ${value}`);
}
function okLine(text) {
  say(`  ${c.green('✔')} ${text}`);
}
function warnLine(text) {
  say(`  ${c.yellow('!')} ${text}`);
}
function badLine(text) {
  say(`  ${c.red('✘')} ${text}`);
}
function hint(text) {
  say(`  ${c.dim('→ ' + text)}`);
}

/** GitHub Actions 注解（本地跑时也一样打印，无害） */
function actionNotice(text) {
  say(`::notice::${text}`);
}
function actionWarning(text) {
  say(`::warning::${text}`);
}

/* ------------------------------------------------------------------ *
 * 进程执行
 * ------------------------------------------------------------------ */

/** Windows 下把参数包成 cmd.exe 能吃的单行（仅在没有别的办法时用） */
function quoteWin(arg) {
  const s = String(arg);
  if (s === '') return '""';
  if (!/[\s"&|<>^()]/.test(s)) return s;
  return '"' + s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1') + '"';
}

/**
 * 执行一个外部命令。永不抛异常，退出码/超时/ENOENT 都通过返回值表达。
 * @returns {Promise<{code:number,stdout:string,stderr:string,error?:Error,timedOut?:boolean}>}
 */
function run(file, args, options = {}) {
  const { cwd, env, timeout = 180000, stdin } = options;
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(file, args, {
        cwd,
        env: { ...process.env, ...env },
        windowsHide: true,
        shell: false,
      });
    } catch (err) {
      resolve({ code: 1, stdout: '', stderr: String(err && err.message), error: err });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = timeout > 0
      ? setTimeout(() => {
          timedOut = true;
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        }, timeout)
      : null;

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    if (stdin !== undefined && child.stdin) {
      child.stdin.end(stdin);
    }
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      resolve({ code: err && err.code === 'ENOENT' ? 127 : 1, stdout, stderr: stderr + String(err && err.message), error: err, timedOut });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code: code === null ? 1 : code, stdout, stderr, timedOut });
    });
  });
}

/** 在 Windows 上补一层 cmd.exe 回退，保证 gh.cmd / git.exe / npm.cmd 这类都能起来 */
async function runPortable(file, args, options = {}) {
  const first = await run(file, args, options);
  if (first.code === 127 && process.platform === 'win32') {
    const line = [file, ...args.map(quoteWin)].join(' ');
    const comspec = process.env.ComSpec || 'cmd.exe';
    return run(comspec, ['/d', '/s', '/c', line], options);
  }
  return first;
}

/** git 包装：出错即抛，除非 allowFail */
async function git(args, ctx, options = {}) {
  const r = await runPortable('git', args, { cwd: ctx && ctx.gitRoot, timeout: 120000, ...options });
  if (r.code !== 0 && !options.allowFail) {
    throw new BotError(`git ${args.join(' ')} 失败（退出码 ${r.code}）`, { stderr: r.stderr.trim(), stdout: r.stdout.trim() });
  }
  return r;
}

/** gh 包装：出错即抛，除非 allowFail */
async function gh(args, options = {}) {
  const r = await runPortable('gh', args, { timeout: 120000, ...options });
  if (r.code !== 0 && !options.allowFail) {
    throw new BotError(`gh ${args.join(' ')} 失败（退出码 ${r.code}）`, { stderr: r.stderr.trim(), stdout: r.stdout.trim() });
  }
  return r;
}

/** gh + JSON 解析 */
async function ghJson(args, options = {}) {
  const r = await gh(args, options);
  const text = r.stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new BotError(`gh ${args.join(' ')} 返回的不是合法 JSON`, { stdout: text.slice(0, 500) });
  }
}

class BotError extends Error {
  constructor(message, detail = {}) {
    super(message);
    this.name = 'BotError';
    this.detail = detail;
  }
}

/* ------------------------------------------------------------------ *
 * 参数解析
 * ------------------------------------------------------------------ */

function camel(key) {
  return key.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

function parseArgv(argv) {
  const opts = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (raw === '--') {
      opts._.push(...argv.slice(i + 1));
      break;
    }
    if (raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw.startsWith('--')) {
      const eq = raw.indexOf('=');
      let key;
      let value;
      if (eq > -1) {
        key = raw.slice(2, eq);
        value = raw.slice(eq + 1);
      } else {
        key = raw.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          value = next;
          i += 1;
        } else {
          value = true;
        }
      }
      if (value === 'true') value = true;
      if (value === 'false') value = false;
      opts[camel(key)] = value;
      continue;
    }
    opts._.push(raw);
  }
  return opts;
}

/* ------------------------------------------------------------------ *
 * 配置
 * ------------------------------------------------------------------ */

function loadConfig(configPath) {
  const file = configPath ? path.resolve(configPath) : DEFAULT_CONFIG_PATH;
  if (!existsSync(file)) {
    throw new BotError(`找不到配置文件：${file}`, { hint: '用 --config 指定，或确认 tools/captae-bot/bot.config.json 存在' });
  }
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new BotError(`配置不是合法 JSON：${file}`, { stderr: String(err && err.message) });
  }
  if (!cfg.upstream || !cfg.upstream.owner || !cfg.upstream.repo) {
    throw new BotError('配置缺少 upstream.owner / upstream.repo');
  }
  if (!cfg.fork || !cfg.fork.owner || !cfg.fork.repo) {
    throw new BotError('配置缺少 fork.owner / fork.repo');
  }
  return { cfg, file };
}

/** 解析运行上下文：配置 + 仓库坐标 + 本地 git 根目录 */
async function makeContext(opts) {
  const { cfg, file } = loadConfig(opts.config);
  let repo = opts.repo;
  if (repo && !/^[^/\s]+\/[^/\s]+$/.test(String(repo))) {
    throw new BotError(`--repo 需形如 owner/name，收到：${repo}`);
  }
  if (!repo) repo = `${cfg.fork.owner}/${cfg.fork.repo}`;
  const [owner, name] = String(repo).split('/');

  let gitRoot = opts.path ? path.resolve(opts.path) : null;
  if (!gitRoot) {
    const probe = await runPortable('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd(), timeout: 20000 });
    if (probe.code === 0 && probe.stdout.trim()) {
      gitRoot = probe.stdout.trim();
    } else if (existsSync(path.join(REPO_ROOT_HINT, 'Cargo.toml'))) {
      gitRoot = REPO_ROOT_HINT;
    }
  }

  return {
    cfg,
    configFile: file,
    repo: `${owner}/${name}`,
    owner,
    name,
    gitRoot,
    upstreamRepo: `${cfg.upstream.owner}/${cfg.upstream.repo}`,
    upstreamRef: `${cfg.upstream.remote || 'upstream'}/${cfg.upstream.branch || 'main'}`,
    dryRun: Boolean(opts.dryRun),
    json: Boolean(opts.json),
  };
}

function requireGit(ctx) {
  if (!ctx.gitRoot || !existsSync(path.join(ctx.gitRoot, '.git'))) {
    throw new BotError('找不到本地 git 仓库', {
      hint: '在仓库目录里运行，或用 --path D:\\workbuddy\\Captae 指定',
    });
  }
}

/* ------------------------------------------------------------------ *
 * 工具函数
 * ------------------------------------------------------------------ */

/** 通配/前缀/后缀匹配：* 通配任意字符（不跨 / 也行，够用） */
function matchPattern(target, pattern) {
  const t = target.replace(/\\/g, '/').toLowerCase();
  const p = String(pattern).replace(/\\/g, '/').toLowerCase();
  if (p.includes('*')) {
    const re = new RegExp('^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    if (re.test(t)) return true;
    // 也允许作为子串匹配，例如 "*.md" 要命中 "docs/foo.md"
    return re.test(t.split('/').pop());
  }
  if (p.endsWith('/')) return t.startsWith(p) || t.includes('/' + p);
  if (p.startsWith('.')) return t.endsWith(p); // 扩展名
  return t === p || t.startsWith(p) || t.includes('/' + p) || t.endsWith('/' + p);
}

function uniq(arr) {
  return [...new Set(arr.filter(Boolean))];
}

function truncate(text, max) {
  const s = String(text || '');
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function humanBytes(n) {
  const units = ['B', 'KB', 'MB', 'GB'];
  let v = Number(n) || 0;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(v >= 10 || i === 0 ? 0 : 1)}${units[i]}`;
}

/** 把一段文本拆成小写关键词命中集合（英文按词，中文按子串） */
function keywordHits(text, keywords) {
  const hay = String(text || '').toLowerCase();
  if (!hay) return [];
  const hits = [];
  for (const kw of keywords) {
    const needle = String(kw).toLowerCase();
    if (!needle) continue;
    if (needle.length <= 2 && /^[a-z]+$/.test(needle)) {
      // 太短的英文词（如 "ci"）要求词边界，避免 "special" 命中
      if (new RegExp(`(^|[^a-z])${needle}([^a-z]|$)`).test(hay)) hits.push(kw);
    } else if (hay.includes(needle)) {
      hits.push(kw);
    }
  }
  return uniq(hits);
}

/**
 * 计算关键词 → 标签。
 * 规则（宁少不多，避免长正文把标签打满）：
 *  - 标题命中：直接算，按命中数降序；
 *  - 只有正文命中：至少命中 2 个不同关键词才算，最多取前 3 个；
 *  - 关键词标签总数上限 6 个（路径/尺寸标签另算）。
 */
function classifyText(cfg, titleText, bodyText, { maxTotal = 6, maxBodyOnly = 3, minBodyHits = 2 } = {}) {
  const fromTitle = [];
  const fromBody = [];
  for (const [label, keywords] of Object.entries(cfg.keywords || {})) {
    const titleHits = keywordHits(titleText, keywords);
    const bodyHits = keywordHits(bodyText, keywords);
    if (titleHits.length > 0) {
      fromTitle.push({ label, weight: 'title', hits: uniq([...titleHits, ...bodyHits]).slice(0, 5), score: titleHits.length });
      continue;
    }
    if (bodyHits.length >= minBodyHits) {
      fromBody.push({ label, weight: 'body', hits: bodyHits.slice(0, 5), score: bodyHits.length });
    }
  }
  fromTitle.sort((a, b) => b.score - a.score);
  fromBody.sort((a, b) => b.score - a.score);
  const picked = [...fromTitle, ...fromBody.slice(0, maxBodyOnly)].slice(0, maxTotal);
  return picked.map(({ score, ...rest }) => rest);
}


/** 计算改动路径 → 标签 */
function classifyPaths(cfg, files) {
  const result = new Map();
  for (const [label, patterns] of Object.entries(cfg.pathRules || {})) {
    const matchedFiles = [];
    for (const f of files) {
      if (patterns.some((p) => matchPattern(f, p))) matchedFiles.push(f);
    }
    if (matchedFiles.length > 0) {
      result.set(label, { label, weight: 'path', files: matchedFiles.slice(0, 5), count: matchedFiles.length });
    }
  }
  return [...result.values()];
}

/* ------------------------------------------------------------------ *
 * gh 侧读取（全部只读）
 * ------------------------------------------------------------------ */

async function ghRepoPermissions(ctx) {
  const data = await ghJson(['api', `repos/${ctx.repo}`, '--jq', '{full_name: .full_name, private: .private, default_branch: .default_branch, permissions: .permissions, archived: .archived}'], { allowFail: true });
  return data;
}

async function ghUpstreamLatestRelease(ctx) {
  const r = await ghJson(['api', `repos/${ctx.upstreamRepo}/releases/latest`, '--jq', '{tag_name: .tag_name, name: .name, published_at: .published_at, html_url: .html_url}'], { allowFail: true });
  if (r && r.tag_name) return r;
  const tags = await ghJson(['api', `repos/${ctx.upstreamRepo}/tags?per_page=10`], { allowFail: true });
  if (Array.isArray(tags) && tags.length > 0) {
    return { tag_name: tags[0].name, name: null, published_at: null, html_url: null, source: 'tags' };
  }
  return null;
}

async function ghForkLatestRelease(ctx) {
  const r = await ghJson(['api', `repos/${ctx.repo}/releases/latest`, '--jq', '{tag_name: .tag_name, name: .name, published_at: .published_at, html_url: .html_url}'], { allowFail: true });
  return r && r.tag_name ? r : null;
}

/** 打开着的 [bot] issue 列表 */
async function ghOpenBotIssues(ctx, limit = 100) {
  const list = await ghJson(
    ['issue', 'list', '--repo', ctx.repo, '--state', 'open', '--search', 'in:title "[bot]"', '--limit', String(limit), '--json', 'number,title,labels,updatedAt'],
    { allowFail: true },
  );
  return Array.isArray(list) ? list : [];
}

/** 按标题子串找 issue（用于「存在则更新」） */
async function ghFindIssueByTitle(ctx, titleNeedle) {
  const list = await ghJson(
    ['issue', 'list', '--repo', ctx.repo, '--state', 'open', '--search', `in:title "${titleNeedle}"`, '--limit', '20', '--json', 'number,title,createdAt'],
    { allowFail: true },
  );
  if (!Array.isArray(list)) return null;
  const exact = list.find((i) => String(i.title).includes(titleNeedle));
  return exact || list[0] || null;
}

async function ghIssueComments(ctx, number, limit = 100) {
  const r = await gh(['api', `--paginate`, `repos/${ctx.repo}/issues/${number}/comments?per_page=${limit}`, '--jq', '.[].body'], { allowFail: true });
  if (r.code !== 0) return [];
  return r.stdout.split('\n').filter(Boolean);
}

async function ghEnsureLabels(ctx, labelNames) {
  const existing = await ghJson(['label', 'list', '--repo', ctx.repo, '--limit', '200', '--json', 'name,color,description'], { allowFail: true });
  const have = new Map((Array.isArray(existing) ? existing : []).map((l) => [String(l.name).toLowerCase(), l]));
  const created = [];
  const updated = [];
  for (const name of uniq(labelNames)) {
    const spec = (ctx.cfg.labels || []).find((l) => l.name.toLowerCase() === String(name).toLowerCase());
    const color = (spec && spec.color) || 'EDEDED';
    const desc = (spec && spec.description) || 'captae-bot 自动创建';
    const current = have.get(String(name).toLowerCase());
    if (!current) {
      if (ctx.dryRun) {
        say(`  ${c.dim('[dry-run]')} gh label create "${name}" --color ${color} --description "${desc}"`);
        created.push(name);
        continue;
      }
      const r = await gh(['label', 'create', name, '--repo', ctx.repo, '--color', color, '--description', desc], { allowFail: true });
      if (r.code === 0) created.push(name);
      else warnLine(`创建标签 ${name} 失败：${(r.stderr || r.stdout).trim()}`);
      continue;
    }
    const needColor = String(current.color || '').toLowerCase() !== color.toLowerCase();
    const needDesc = String(current.description || '') !== desc;
    if (!needColor && !needDesc) continue;
    if (ctx.dryRun) {
      say(`  ${c.dim('[dry-run]')} gh label edit "${name}" --color ${color} --description "${desc}"`);
      updated.push(name);
      continue;
    }
    const r = await gh(['label', 'edit', name, '--repo', ctx.repo, '--color', color, '--description', desc], { allowFail: true });
    if (r.code === 0) updated.push(name);
    else warnLine(`更新标签 ${name} 失败：${(r.stderr || r.stdout).trim()}`);
  }
  return { created, updated };
}

/* ------------------------------------------------------------------ *
 * 子命令实现
 * ------------------------------------------------------------------ */

/* ---- status ------------------------------------------------------- */

async function cmdStatus(ctx) {
  const result = { ok: true, repo: ctx.repo, upstream: ctx.upstreamRepo };

  // 1) 领先/落后：优先用本地 git（若配了 upstream remote），否则用 GitHub compare API
  let ahead = null;
  let behind = null;
  let source = null;
  if (ctx.gitRoot && existsSync(path.join(ctx.gitRoot, '.git'))) {
    const remotes = await git(['remote'], ctx, { allowFail: true });
    const names = remotes.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    const remoteName = ctx.cfg.upstream.remote || 'upstream';
    if (names.includes(remoteName)) {
      const fetch = await git(['fetch', '--quiet', remoteName, ctx.cfg.upstream.branch || 'main'], ctx, { allowFail: true });
      if (fetch.code === 0) {
        const c1 = await git(['rev-list', '--left-right', '--count', `${ctx.upstreamRef}...HEAD`], ctx, { allowFail: true });
        if (c1.code === 0) {
          const [left, right] = c1.stdout.trim().split(/\s+/).map((n) => Number(n));
          behind = left;
          ahead = right;
          source = `git (${remoteName}/${ctx.cfg.upstream.branch})`;
        }
      }
    }
  }
  if (ahead === null) {
    const cmp = await ghJson(['api', `repos/${ctx.upstreamRepo}/compare/${ctx.cfg.upstream.branch}...${ctx.owner}:${ctx.cfg.fork.branch}`, '--jq', '{ahead: .ahead_by, behind: .behind_by, status: .status}'], { allowFail: true });
    if (cmp && typeof cmp.ahead === 'number') {
      ahead = cmp.ahead;
      behind = cmp.behind;
      source = 'GitHub compare API';
    }
  }
  result.divergence = { ahead, behind, source };

  // 2) 上游最新 release/tag
  const upstreamRelease = await ghUpstreamLatestRelease(ctx);
  result.upstreamRelease = upstreamRelease;

  // 3) Actions 最近 5 次运行
  const runs = await ghJson(['run', 'list', '--repo', ctx.repo, '--limit', '5', '--json', 'databaseId,displayTitle,status,conclusion,workflowName,headBranch,createdAt,url'], { allowFail: true });
  result.runs = Array.isArray(runs) ? runs : [];

  // 4) 打开的 [bot] issue 数
  const botIssues = await ghOpenBotIssues(ctx);
  result.botIssues = { count: botIssues.length, items: botIssues.map((i) => ({ number: i.number, title: i.title })) };

  if (ctx.json) return result;

  title(`captae-bot status · ${ctx.repo}`);
  item('上游', ctx.upstreamRepo + ` (${ctx.cfg.upstream.branch})`);
  if (ahead === null) {
    warnLine('拿不到领先/落后数量（本地无 upstream remote，且 compare API 失败）');
  } else {
    const gap = behind > 0 ? c.yellow(`落后 ${behind}`) : c.green('落后 0');
    item('分叉情况', `领先 ${ahead} · ${gap}  ${c.dim(`[${source}]`)}`);
    if (behind > 0) hint('上游有新增提交，运行 `captae-bot sync` 或等 bot-sync-upstream 定时任务');
  }

  if (upstreamRelease) {
    item('上游最新版本', `${upstreamRelease.tag_name}${upstreamRelease.published_at ? '  ' + upstreamRelease.published_at.slice(0, 10) : ''}`);
  } else {
    warnLine('上游没有 release/tag：' + ctx.upstreamRepo);
  }

  item('打开 [bot] issue', String(result.botIssues.count));
  for (const i of result.botIssues.items.slice(0, 5)) say(`      #${i.number} ${truncate(i.title, 60)}`);

  title('Actions 最近 5 次运行');
  if (result.runs.length === 0) {
    warnLine('没有运行记录（或 Actions 未启用 / 无权限读取）');
  } else {
    for (const r of result.runs) {
      const state = r.conclusion || r.status || 'unknown';
      const paint = /success/i.test(state) ? c.green : /failure|cancelled|timed_out/i.test(state) ? c.red : c.yellow;
      say(`  ${paint(state.padEnd(10))} ${String(r.workflowName || '').padEnd(22)} ${truncate(r.displayTitle || '', 44)}  ${c.dim((r.createdAt || '').slice(0, 16))}`);
    }
  }
  return result;
}

/* ---- sync --------------------------------------------------------- */

async function cmdSync(ctx, opts) {
  requireGit(ctx);
  const branch = ctx.cfg.fork.branch || 'main';
  const remoteName = ctx.cfg.upstream.remote || 'upstream';
  const upstreamUrl = (ctx.cfg.upstream && ctx.cfg.upstream.url) || `https://github.com/${ctx.upstreamRepo}.git`;
  const result = { ok: true, status: 'unknown', repo: ctx.repo, upstream: ctx.upstreamRepo, branch, dryRun: ctx.dryRun, steps: [] };
  const log = (msg) => { result.steps.push(msg); if (!ctx.json) say(`  ${c.dim('·')} ${msg}`); };

  if (!ctx.json) title('captae-bot sync');

  // 0) 前置：工作区必须干净（否则不碰用户的改动）。dry-run 不写工作树，只提示不拦。
  const statusRes = await git(['status', '--porcelain'], ctx);
  if (statusRes.stdout.trim() && !opts.force) {
    if (!ctx.dryRun) {
      result.ok = false;
      result.status = 'dirty-worktree';
      if (!ctx.json) {
        badLine('工作区有未提交改动，已停止（不会自动 stash / reset）');
        say(statusRes.stdout.trim().split('\n').slice(0, 10).map((l) => '      ' + l).join('\n'));
        hint('先提交或 stash，再运行；确实要在脏工作区上跑加 --force');
      }
      return result;
    }
    if (!ctx.json) {
      warnLine('工作区有未提交改动（dry-run 不会碰它们，正式同步前要先提交或 stash）');
    }
    result.worktreeDirty = true;
  }

  // 1) 确保 upstream remote（本地 git 配置，幂等；dry-run 也要，否则算不出差距）
  const remotesRes = await git(['remote'], ctx);
  const remotes = remotesRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!remotes.includes(remoteName)) {
    log(`添加 remote ${remoteName} → ${upstreamUrl}`);
    const add = await git(['remote', 'add', remoteName, upstreamUrl], ctx, { allowFail: true });
    if (add.code !== 0) throw new BotError(`添加 remote ${remoteName} 失败`, { stderr: add.stderr.trim() });
  }

  // 2) fetch（只读操作：dry-run 也做，否则算不出落后多少）
  log(`fetch ${remoteName} ${ctx.cfg.upstream.branch}`);
  const f = await git(['fetch', '--prune', remoteName, ctx.cfg.upstream.branch], ctx, { allowFail: true });
  if (f.code !== 0) {
    throw new BotError(`fetch ${remoteName} 失败`, { stderr: f.stderr.trim().split('\n').slice(-4).join('\n') });
  }
  if (f.stderr.trim()) log(f.stderr.trim().split('\n').slice(-1)[0]);

  // 3) 差距
  const counts = await git(['rev-list', '--left-right', '--count', `${ctx.upstreamRef}...HEAD`], ctx);
  const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
  result.behind = behind;
  result.ahead = ahead;
  log(`落后上游 ${behind} 个提交，本地领先 ${ahead} 个提交`);

  if (behind === 0) {
    result.status = 'up-to-date';
    if (!ctx.json) {
      okLine('已是最新，无需同步');
      actionNotice(`fork 的 ${branch} 与上游一致（落后 0）`);
    }
    return result;
  }

  if (ctx.dryRun) {
    result.status = 'would-sync';
    if (!ctx.json) {
      warnLine(`[dry-run] 上游有 ${behind} 个新提交，可快进合并（未执行）`);
      const preview = await git(['log', '--oneline', `-${Math.min(behind, 10)}`, `${ctx.upstreamRef}`], ctx, { allowFail: true });
      say(preview.stdout.trim().split('\n').map((l) => '      ' + l).join('\n'));
      actionNotice(`dry-run：可快进 ${behind} 个提交，未做任何改动`);
    }
    return result;
  }

  // 4) 先试 ff-only
  let mergeOk = false;
  const ff = await git(['merge', '--ff-only', ctx.upstreamRef], ctx, { allowFail: true });
  if (ff.code === 0) {
    mergeOk = true;
    result.strategy = 'ff-only';
    log('快进合并成功（ff-only）');
  } else {
    log('ff-only 失败（fork 上已有自己的提交），改用普通 merge 检测冲突');
    const m = await git(['merge', '--no-edit', '--no-ff', ctx.upstreamRef], ctx, { allowFail: true });
    if (m.code === 0) {
      mergeOk = true;
      result.strategy = 'merge';
      log('合并成功（生成了合并提交）');
    } else {
      result.strategy = 'merge-conflict';
    }
  }

  if (!mergeOk) {
    // 5) 冲突：不要强推；收集冲突文件后 abort，转 issue
    const conflicts = await git(['diff', '--name-only', '--diff-filter=U'], ctx, { allowFail: true });
    const files = conflicts.stdout.split('\n').map((s) => s.trim()).filter(Boolean);
    await git(['merge', '--abort'], ctx, { allowFail: true });
    result.status = 'conflict';
    result.conflictFiles = files;
    log(`发现 ${files.length} 个冲突文件，已 abort 合并（没有强推）`);
    if (!ctx.json) {
      for (const f of files.slice(0, 20)) say(`      ${c.red('✘')} ${f}`);
      actionWarning(`与上游合并冲突（${files.length} 个文件），已转为 issue 通知，未强推`);
    }
    if (opts.issueOnConflict) {
      const issueInfo = await reportConflictIssue(ctx, files, behind);
      result.issue = issueInfo;
      if (!ctx.json && issueInfo) {
        okLine(`已${issueInfo.action === 'created' ? '创建' : '追加'} issue #${issueInfo.number}：${issueInfo.url}`);
      }
    } else if (!ctx.json) {
      hint('加 --issue-on-conflict 可自动建 issue / 追加评论');
    }
    return result;
  }

  // 6) push
  const pushArgs = ['push', 'origin', `HEAD:${branch}`];
  if (opts.noPush) {
    result.status = 'merged-locally';
    log('已合并到本地，按要求不推送（--no-push）');
    return result;
  }
  const p = await git(pushArgs, ctx, { allowFail: true });
  if (p.code !== 0) {
    result.ok = false;
    result.status = 'push-failed';
    result.pushError = (p.stderr || p.stdout).trim();
    if (!ctx.json) {
      badLine('推送失败：');
      say(result.pushError.split('\n').slice(0, 8).map((l) => '      ' + l).join('\n'));
      hint('常见原因：GITHUB_TOKEN 不能推送 .github/workflows 改动（需要 BOT_PAT），或分支保护禁止直推');
    }
    return result;
  }
  result.status = 'synced';
  result.pushed = true;
  log(`已推送 ${branch} → origin`);
  if (!ctx.json) {
    okLine(`同步完成：合入上游 ${behind} 个提交并推送到 origin/${branch}`);
    actionNotice(`同步完成：合入上游 ${behind} 个提交（策略 ${result.strategy}）`);
  }
  return result;
}

/** 冲突转 issue：同类未关闭 issue 已存在则追加评论，不重复开 */
async function reportConflictIssue(ctx, files, behind) {
  const cfg = ctx.cfg.sync || {};
  const issueTitle = cfg.conflictIssueTitle || '[bot] 上游同步冲突';
  const maxFiles = cfg.maxConflictFilesInIssue || 60;
  const log = await git(['log', '--oneline', `-${Math.min(behind, cfg.maxCommitsInIssue || 40)}`, `${ctx.upstreamRef}`], ctx, { allowFail: true });
  const commitLines = log.stdout.trim().split('\n').filter(Boolean);

  const body = [
    `## 上游同步冲突`,
    '',
    `- fork：\`${ctx.repo}\`（分支 \`${ctx.cfg.fork.branch}\`）`,
    `- 上游：\`${ctx.upstreamRepo}\`（分支 \`${ctx.cfg.upstream.branch}\`）`,
    `- 落后提交数：**${behind}**`,
    `- 触发时间：${new Date().toISOString()}`,
    `- 处理方式：**没有强制推送**，合并已 abort，仓库保持同步前的状态`,
    '',
    `### 冲突文件（${files.length}）`,
    '',
    ...(files.length ? files.slice(0, maxFiles).map((f) => `- \`${f}\``) : ['- （git 未报告冲突文件，可能是索引问题）']),
    ...(files.length > maxFiles ? [`- …还有 ${files.length - maxFiles} 个未列出`] : []),
    '',
    `### 上游待合入的提交（最近 ${commitLines.length} 条）`,
    '',
    '```',
    ...commitLines,
    '```',
    '',
    `### 处理建议`,
    '',
    '1. 本地 `git fetch upstream && git merge upstream/main` 复现冲突；',
    '2. 逐个文件解决冲突，优先保留上游修复，把自己 fork 的改动重放到上游实现之上；',
    '3. 若某个 fork 改动上游已实现，直接丢弃自己的那份；',
    '4. 解决后 `git push`，本 issue 可关闭（下次冲突会自动重开新的一条）；',
    '5. 紧急情况下想「先要上游」：`git reset --hard upstream/main && git push --force-with-lease`，但会丢掉 fork 改动，慎用。',
    '',
    '---',
    '_由 captae-bot 自动生成。_',
  ].join('\n');

  if (ctx.dryRun) {
    say(`  ${c.dim('[dry-run]')} 会创建/更新 issue：${issueTitle}`);
    return { action: 'dry-run', number: null, url: null };
  }

  const existing = await ghFindIssueByTitle(ctx, issueTitle);
  if (existing) {
    const comment = [
      `再次检测到同步冲突（${new Date().toISOString()}）。`,
      '',
      `- 落后提交数：**${behind}**`,
      `- 冲突文件（${files.length}）：`,
      ...(files.slice(0, maxFiles).map((f) => `  - \`${f}\``)),
      ...(files.length > maxFiles ? [`  - …还有 ${files.length - maxFiles} 个`] : []),
    ].join('\n');
    const r = await gh(['issue', 'comment', String(existing.number), '--repo', ctx.repo, '--body', comment], { allowFail: true });
    if (r.code !== 0) {
      throw new BotError(`追加 issue #${existing.number} 评论失败`, { stderr: r.stderr.trim() });
    }
    await ensureIssueLabels(ctx, existing.number, ['sync', 'conflict', 'bot']);
    return { action: 'commented', number: existing.number, url: `https://github.com/${ctx.repo}/issues/${existing.number}` };
  }

  const created = await gh(
    ['issue', 'create', '--repo', ctx.repo, '--title', issueTitle, '--body', body, '--label', 'sync', '--label', 'conflict', '--label', 'bot'],
    { allowFail: true },
  );
  if (created.code !== 0) {
    // 标签可能不存在，降级为不带标签创建
    const retry = await gh(['issue', 'create', '--repo', ctx.repo, '--title', issueTitle, '--body', body], { allowFail: true });
    if (retry.code !== 0) {
      throw new BotError('创建冲突 issue 失败', { stderr: (created.stderr + '\n' + retry.stderr).trim() });
    }
    const url = retry.stdout.trim();
    return { action: 'created', number: Number(url.split('/').pop()), url };
  }
  const url = created.stdout.trim();
  return { action: 'created', number: Number(url.split('/').pop()), url };
}

async function ensureIssueLabels(ctx, number, labels) {
  const r = await gh(['issue', 'edit', String(number), '--repo', ctx.repo, ...labels.flatMap((l) => ['--add-label', l])], { allowFail: true });
  if (r.code !== 0) warnLine(`给 issue #${number} 打标签失败：${(r.stderr || r.stdout).trim()}`);
}

/* ---- labels ------------------------------------------------------- */

async function cmdLabels(ctx) {
  const wanted = (ctx.cfg.labels || []).map((l) => l.name);
  if (wanted.length === 0) throw new BotError('bot.config.json 里没有 labels 定义');
  if (!ctx.json) title(`captae-bot labels · ${ctx.repo}`);
  const { created, updated } = await ghEnsureLabels(ctx, wanted);
  const result = { ok: true, repo: ctx.repo, total: wanted.length, created, updated, dryRun: ctx.dryRun };
  if (!ctx.json) {
    item('标签总数', String(wanted.length));
    item('新建', created.length ? created.join(', ') : '无');
    item('更新', updated.length ? updated.join(', ') : '无');
    if (created.length === 0 && updated.length === 0) okLine('全部标签已符合配置（幂等）');
    if (ctx.dryRun) hint('--dry-run：没有真的调用写接口');
  }
  return result;
}

/* ---- triage ------------------------------------------------------- */

async function cmdTriage(ctx, opts) {
  const issueNumber = opts.issue ? Number(opts.issue) : null;
  const prNumber = opts.pr ? Number(opts.pr) : null;
  if (!issueNumber && !prNumber) {
    throw new BotError('需要 --issue N 或 --pr N', { hint: '例：captae-bot triage --issue 12 / captae-bot triage --pr 34' });
  }
  const number = issueNumber || prNumber;
  const isPr = Boolean(prNumber);
  const result = { ok: true, repo: ctx.repo, number, kind: isPr ? 'pull_request' : 'issue', applied: [], dryRun: ctx.dryRun };

  let subjectTitle = '';
  let body = '';
  let files = [];
  let additions = 0;
  let deletions = 0;
  let author = '';

  if (isPr) {
    const pr = await ghJson(['pr', 'view', String(number), '--repo', ctx.repo, '--json', 'number,title,body,author,additions,deletions,changedFiles,files,baseRefName,isDraft,labels'], { allowFail: true });
    if (!pr) throw new BotError(`读不到 PR #${number}（${ctx.repo}）`);
    subjectTitle = pr.title || '';
    body = pr.body || '';
    files = Array.isArray(pr.files) ? pr.files.map((f) => f.path) : [];
    additions = pr.additions || 0;
    deletions = pr.deletions || 0;
    author = pr.author && pr.author.login ? pr.author.login : '';
    result.baseRefName = pr.baseRefName;
    result.changedFiles = pr.changedFiles;
  } else {
    const issue = await ghJson(['issue', 'view', String(number), '--repo', ctx.repo, '--json', 'number,title,body,author,labels'], { allowFail: true });
    if (!issue) throw new BotError(`读不到 issue #${number}（${ctx.repo}）`);
    subjectTitle = issue.title || '';
    body = issue.body || '';
    author = issue.author && issue.author.login ? issue.author.login : '';
  }

  result.title = subjectTitle;

  // 1) 关键词分类
  const textLabels = classifyText(ctx.cfg, subjectTitle, body);
  // 2) 路径分类（仅 PR）
  const pathLabels = isPr ? classifyPaths(ctx.cfg, files) : [];
  // 3) PR：改了 workflows → ci
  const labelsToAdd = new Set();
  const reasons = [];
  for (const t of textLabels) {
    labelsToAdd.add(t.label);
    reasons.push({ label: t.label, why: `${t.weight === 'title' ? '标题' : '正文'}命中：${t.hits.join(', ')}` });
  }
  for (const p of pathLabels) {
    labelsToAdd.add(p.label);
    reasons.push({ label: p.label, why: `路径命中 ${p.count} 个文件：${p.files.join(', ')}` });
  }
  if (isPr && files.some((f) => f.startsWith('.github/workflows/') || f.startsWith('.github/actions/'))) {
    labelsToAdd.add('ci');
    reasons.push({ label: 'ci', why: '改动了 .github/workflows' });
  }

  // 4) size 标签（仅 PR）
  if (isPr) {
    const total = additions + deletions;
    const t = ctx.cfg.sizeThresholds || { S: 50, M: 300 };
    const sizeLabel = total <= t.S ? 'size/S' : total <= t.M ? 'size/M' : 'size/L';
    labelsToAdd.add(sizeLabel);
    reasons.push({ label: sizeLabel, why: `改动 ${total} 行（+${additions}/-${deletions}）` });
    result.size = { additions, deletions, total, label: sizeLabel };
  }

  // 保证标签存在（颜色/描述按配置）
  const ensureNames = uniq([...labelsToAdd]);
  if (ensureNames.length > 0) {
    const ensured = await ghEnsureLabels(ctx, ensureNames);
    result.labelsEnsured = ensured;
  }

  // 5) 应用标签
  const labelList = [...labelsToAdd];
  result.reasons = reasons;
  if (labelList.length > 0) {
    if (ctx.dryRun) {
      say(`  ${c.dim('[dry-run]')} gh ${isPr ? 'pr' : 'issue'} edit ${number} --add-label ${labelList.join(',')}`);
      result.applied = labelList;
    } else {
      const r = await gh([isPr ? 'pr' : 'issue', 'edit', String(number), '--repo', ctx.repo, ...labelList.flatMap((l) => ['--add-label', l])], { allowFail: true });
      if (r.code === 0) {
        result.applied = labelList;
      } else {
        result.ok = false;
        result.labelError = (r.stderr || r.stdout).trim();
        if (!ctx.json) warnLine(`打标签失败：${result.labelError}`);
      }
    }
  }

  // 6) 首帖欢迎评论（marker 去重）
  const welcomeMarker = isPr ? ctx.cfg.triage.welcomePrMarker : ctx.cfg.triage.welcomeIssueMarker;
  const comments = await ghIssueComments(ctx, number);
  const hasWelcome = comments.some((b) => String(b).includes(welcomeMarker));
  result.welcome = { marker: welcomeMarker, posted: false, skipped: hasWelcome };
  if (!hasWelcome) {
    const welcomeBody = buildWelcomeBody(ctx, { isPr, author, number });
    if (ctx.dryRun) {
      say(`  ${c.dim('[dry-run]')} 会发首帖欢迎评论（marker ${welcomeMarker}）`);
      result.welcome.posted = 'dry-run';
    } else {
      const r = await gh(['issue', 'comment', String(number), '--repo', ctx.repo, '--body', welcomeBody], { allowFail: true });
      if (r.code === 0) result.welcome.posted = true;
      else warnLine(`欢迎评论失败：${(r.stderr || r.stdout).trim()}`);
    }
  }

  // 7) PR：Conventional Commits 检查（不合规只提醒，不失败）
  if (isPr) {
    const pattern = new RegExp(ctx.cfg.triage.conventionalCommitPattern || '^(feat|fix|docs|style|refactor|perf|test|build|ci|chore|revert)(\\(.+\\))?!?: .+');
    const cleanTitle = subjectTitle.replace(/^(WIP|wip|\[WIP\])\s*/, '').trim();
    const isMerge = /^Merge (branch|pull request|remote-tracking branch)/i.test(cleanTitle);
    const ccOk = isMerge || pattern.test(cleanTitle);
    result.conventionalCommits = { ok: ccOk, title: cleanTitle };
    if (!ccOk) {
      const ccMarker = ctx.cfg.triage.conventionalCommitMarker;
      const already = comments.some((b) => String(b).includes(ccMarker));
      result.conventionalCommits.commented = false;
      if (!already) {
        const ccBody = [
          ccMarker,
          `### PR 标题建议改成 Conventional Commits 格式`,
          '',
          `当前标题：\`${truncate(cleanTitle, 120)}\``,
          '',
          '仓库的提交与 PR 标题约定是 `type(scope): 描述`，例如：',
          '',
          '```',
          'feat(android): 支持在分享面板里直接发送到剪贴板',
          'fix(desktop): 修复 Windows 下托盘图标不刷新',
          'docs: 补充 Linux 打包说明',
          '```',
          '',
          '常用 type：`feat` `fix` `docs` `style` `refactor` `perf` `test` `build` `ci` `chore` `revert`。',
          '',
          '> 这只是提醒，不阻塞合并；维护者可以先合并，后续再整理提交历史。',
          '',
          '_由 captae-bot 自动生成。_',
        ].join('\n');
        if (ctx.dryRun) {
          say(`  ${c.dim('[dry-run]')} 会评论提醒 PR 标题不符合 Conventional Commits`);
          result.conventionalCommits.commented = 'dry-run';
        } else {
          const r = await gh(['issue', 'comment', String(number), '--repo', ctx.repo, '--body', ccBody], { allowFail: true });
          result.conventionalCommits.commented = r.code === 0;
          if (r.code !== 0) warnLine(`标题提醒评论失败：${(r.stderr || r.stdout).trim()}`);
        }
      }
    }
  }

  if (ctx.json) return result;

  title(`captae-bot triage · ${isPr ? 'PR' : 'issue'} #${number}`);
  item('标题', truncate(subjectTitle, 70));
  item('作者', author || '（未知）');
  if (result.applied.length) item('打了标签', result.applied.join(', '));
  else warnLine('没有匹配到任何标签规则');
  for (const r of reasons) say(`      ${c.cyan(r.label.padEnd(14))} ${c.dim(r.why)}`);
  if (result.welcome.posted === true) okLine('已发首帖欢迎评论');
  else if (result.welcome.skipped) say(`  ${c.dim('·')} 欢迎评论已存在，跳过（marker 去重）`);
  if (isPr && result.conventionalCommits) {
    if (result.conventionalCommits.ok) okLine('标题符合 Conventional Commits');
    else if (result.conventionalCommits.commented) warnLine('标题不符合 Conventional Commits，已评论提醒（不阻塞）');
    else warnLine('标题不符合 Conventional Commits（提醒评论已存在，不重复发）');
  }
  if (ctx.dryRun) hint('--dry-run：没有真的写 GitHub');
  return result;
}

function buildWelcomeBody(ctx, { isPr, author, number }) {
  const marker = isPr ? ctx.cfg.triage.welcomePrMarker : ctx.cfg.triage.welcomeIssueMarker;
  const who = author ? `@${author}` : '你好';
  if (isPr) {
    return [
      marker,
      `感谢提交 PR，${who}！`,
      '',
      '几条能加快合并的小提示：',
      '',
      '1. 标题用 `type(scope): 描述`（Conventional Commits），机器人会据此打标签；',
      '2. 跑过 `cargo check` / `npx tsc --noEmit -p .`（改了界面时）再提，CI 会重复检查一遍；',
      '3. 首次贡献需要先在 PR 里回复 CLA 那句话（见仓库的 CLA 机器人提示）；',
      '4. 大的改动建议先开 issue 讨论方向，避免写完才发现方向不对。',
      '',
      '维护者会在看到后尽快回复。',
      '',
      '_由 captae-bot 自动生成（只发一次）。_',
    ].join('\n');
  }
  return [
    marker,
    `感谢反馈，${who}！`,
    '',
    '为了让问题能被快速定位，麻烦补充这几项（有就写，没有可忽略）：',
    '',
    '- Captae 版本 / 提交号；',
    '- 系统与版本（Windows 11 / macOS 15 / Ubuntu 22.04 / Android 15 …）；',
    '- 复现步骤与期望结果；',
    '- 报错日志或截图（注意先去掉隐私内容）。',
    '',
    '机器人已按标题和正文自动打了标签，维护者会据此分流。',
    '',
    '_由 captae-bot 自动生成（只发一次）。_',
  ].join('\n');
}

/* ---- health ------------------------------------------------------- */

async function collectHealth(ctx, opts) {
  requireGit(ctx);
  const hcfg = ctx.cfg.health || {};
  const report = { ok: true, repo: ctx.repo, upstream: ctx.upstreamRepo, generatedAt: new Date().toISOString(), sections: {} };

  // (a) 与上游的差距
  const remoteName = ctx.cfg.upstream.remote || 'upstream';
  const remotes = (await git(['remote'], ctx, { allowFail: true })).stdout.split('\n').map((s) => s.trim()).filter(Boolean);
  if (!remotes.includes(remoteName)) {
    await git(['remote', 'add', remoteName, (ctx.cfg.upstream && ctx.cfg.upstream.url) || `https://github.com/${ctx.upstreamRepo}.git`], ctx, { allowFail: true });
  }
  const fetchRes = await git(['fetch', '--prune', remoteName, ctx.cfg.upstream.branch], ctx, { allowFail: true });
  const upstreamOk = fetchRes.code === 0;
  const counts = await git(['rev-list', '--left-right', '--count', `${ctx.upstreamRef}...HEAD`], ctx, { allowFail: true });
  let behind = null;
  let ahead = null;
  if (counts.code === 0) {
    const parts = counts.stdout.trim().split(/\s+/).map(Number);
    behind = parts[0];
    ahead = parts[1];
  }
  const window = hcfg.upstreamCommitWindow || 10;
  const recent = upstreamOk ? await git(['log', `-${window}`, '--pretty=%h %ad %s', '--date=short', ctx.upstreamRef], ctx, { allowFail: true }) : { stdout: '' };
  report.sections.divergence = {
    behind,
    ahead,
    fetchOk: upstreamOk,
    fetchError: upstreamOk ? null : (fetchRes.stderr || '').trim().split('\n').slice(-3).join('\n'),
    recentCommits: recent.stdout.trim().split('\n').filter(Boolean),
  };

  // (b) release / tag 对比
  const upstreamRelease = await ghUpstreamLatestRelease(ctx);
  const forkRelease = await ghForkLatestRelease(ctx);
  const localTags = (await git(['tag', '--list', '--sort=-v:refname'], ctx, { allowFail: true })).stdout.trim().split('\n').filter(Boolean).slice(0, 10);
  report.sections.releases = { upstream: upstreamRelease, fork: forkRelease, localTags };

  // (c) 依赖审计
  const audit = { npm: null, cargo: null };
  if (opts.skipAudit) {
    audit.skipped = '按要求 --skip-audit 跳过';
  } else {
    audit.npm = await runNpmAudit(ctx, hcfg.auditTimeoutMs || 300000);
    audit.cargo = await runCargoAudit(ctx, hcfg.auditTimeoutMs || 300000);
  }
  report.sections.audit = audit;

  // (d) 过期依赖
  report.sections.outdated = {
    cargo: await runCargoOutdated(ctx),
    npm: await runNpmOutdated(ctx, hcfg.auditTimeoutMs || 120000),
  };

  return report;
}

/** 找到含 package-lock.json 的目录（仓库根或 apps/*），最多找 3 层 */
function findPackageRoots(root) {
  const found = [];
  const visit = (dir, depth) => {
    if (depth > 3 || found.length >= 5) return;
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const names = new Set(entries.map((e) => e.name));
    if (names.has('package-lock.json') || names.has('package.json')) found.push(dir);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (['node_modules', 'target', '.git', 'dist', 'build', '.next'].includes(e.name)) continue;
      visit(path.join(dir, e.name), depth + 1);
    }
  };
  visit(root, 0);
  return found.slice(0, 3);
}

async function runNpmAudit(ctx, timeout) {
  const roots = findPackageRoots(ctx.gitRoot);
  if (roots.length === 0) return { status: 'skipped', reason: '仓库里没有 package.json / package-lock.json' };
  const results = [];
  for (const dir of roots) {
    const rel = (path.relative(ctx.gitRoot, dir) || '.').replace(/\\/g, '/');
    const lock = path.join(dir, 'package-lock.json');
    if (!existsSync(lock)) {
      results.push({ dir: rel, status: 'skipped', reason: '没有 package-lock.json，npm audit 无法离线工作' });
      continue;
    }
    const r = await runPortable('npm', ['audit', '--omit=dev', '--json'], { cwd: dir, timeout });
    if (r.timedOut) {
      results.push({ dir: rel, status: 'skipped', reason: `npm audit 超时（>${Math.round(timeout / 1000)}s）` });
      continue;
    }
    try {
      const data = JSON.parse(r.stdout || '{}');
      const vulns = data.metadata && data.metadata.vulnerabilities ? data.metadata.vulnerabilities : null;
      results.push({ dir: rel, status: 'ok', vulnerabilities: vulns, exitCode: r.code });
    } catch {
      results.push({ dir: rel, status: 'error', reason: (r.stderr || r.stdout || '').trim().split('\n').slice(0, 3).join(' '), exitCode: r.code });
    }
  }
  return { status: 'ok', results };
}

async function runCargoAudit(ctx, timeout) {
  const hasCargo = existsSync(path.join(ctx.gitRoot, 'Cargo.toml'));
  if (!hasCargo) return { status: 'skipped', reason: '仓库里没有 Cargo.toml' };
  const probe = await runPortable('cargo', ['audit', '--version'], { cwd: ctx.gitRoot, timeout: 30000 });
  if (probe.code !== 0) {
    return {
      status: 'skipped',
      reason: 'cargo-audit 未安装',
      fix: 'cargo install cargo-audit --locked',
      note: 'CI 里由 bot-health 工作流自动尝试安装，超时或失败就跳过，不影响报告',
    };
  }
  const r = await runPortable('cargo', ['audit', '--json'], { cwd: ctx.gitRoot, timeout });
  if (r.timedOut) return { status: 'skipped', reason: `cargo audit 超时（>${Math.round(timeout / 1000)}s）` };
  try {
    const data = JSON.parse(r.stdout || '{}');
    const vulns = data.vulnerabilities || {};
    return {
      status: 'ok',
      exitCode: r.code,
      count: vulns.count,
      found: vulns.found ? (Array.isArray(vulns.found) ? vulns.found.length : vulns.found) : 0,
      warnings: data.warnings ? Object.keys(data.warnings) : [],
      tool: probe.stdout.trim().split('\n')[0],
    };
  } catch {
    return { status: 'error', exitCode: r.code, reason: (r.stderr || '').trim().split('\n').slice(0, 3).join(' ') };
  }
}

async function runCargoOutdated(ctx) {
  if (!existsSync(path.join(ctx.gitRoot, 'Cargo.toml'))) return { status: 'skipped', reason: '仓库里没有 Cargo.toml' };
  const probe = await runPortable('cargo', ['outdated', '--version'], { cwd: ctx.gitRoot, timeout: 30000 });
  if (probe.code !== 0) {
    return { status: 'skipped', reason: 'cargo-outdated 未安装', fix: 'cargo install cargo-outdated --locked' };
  }
  const r = await runPortable('cargo', ['outdated', '--exit-code', '0', '--root-deps-only'], { cwd: ctx.gitRoot, timeout: 180000 });
  if (r.timedOut) return { status: 'skipped', reason: 'cargo outdated 超时' };
  const lines = r.stdout.trim().split('\n').filter((l) => l.trim()).slice(0, 40);
  return { status: r.code === 0 ? 'ok' : 'error', exitCode: r.code, lines };
}

async function runNpmOutdated(ctx, timeout) {
  const roots = findPackageRoots(ctx.gitRoot);
  if (roots.length === 0) return { status: 'skipped', reason: '仓库里没有 package.json' };
  const dir = roots[0];
  if (!existsSync(path.join(dir, 'package-lock.json'))) return { status: 'skipped', reason: '没有 package-lock.json' };
  const r = await runPortable('npm', ['outdated', '--json'], { cwd: dir, timeout });
  if (r.timedOut) return { status: 'skipped', reason: 'npm outdated 超时' };
  try {
    const data = JSON.parse(r.stdout || '{}');
    const names = Object.keys(data);
    return {
      status: 'ok',
      dir: (path.relative(ctx.gitRoot, dir) || '.').replace(/\\/g, '/'),
      count: names.length,
      sample: names.slice(0, 10).map((n) => `${n}: ${data[n].current} → ${data[n].latest}`),
    };
  } catch {
    return { status: 'skipped', reason: 'npm outdated 没有返回可解析的 JSON（可能没有 node_modules 或全部是最新）' };
  }
}

function buildHealthMarkdown(ctx, report) {
  const d = report.sections.divergence;
  const r = report.sections.releases;
  const a = report.sections.audit;
  const o = report.sections.outdated;
  const L = [];
  L.push(`> 生成时间：${report.generatedAt}　·　由 \`captae-bot health\` 自动生成并更新（本 issue 会被覆盖内容，不要手动编辑正文）`);
  L.push('');
  L.push('## 1. 与上游的差距');
  L.push('');
  L.push(`- 仓库：\`${ctx.repo}\`　上游：\`${ctx.upstreamRepo}\`（\`${ctx.cfg.upstream.branch}\`）`);
  if (d.behind === null) {
    L.push(`- ⚠️ 无法计算差距：\`git fetch ${ctx.cfg.upstream.remote}\` 失败 — ${d.fetchError || '见运行日志'}`);
  } else {
    L.push(`- 落后上游：**${d.behind}** 个提交；本地领先：**${d.ahead}** 个提交`);
    L.push(`- 结论：${d.behind === 0 ? '✅ 已与上游同步' : '⏳ 建议运行 bot-sync-upstream 或 `captae-bot sync`'}`);
  }
  L.push('');
  if (d.recentCommits.length) {
    L.push(`<details><summary>上游最近 ${d.recentCommits.length} 条提交</summary>`);
    L.push('');
    L.push('```');
    L.push(...d.recentCommits);
    L.push('```');
    L.push('');
    L.push('</details>');
    L.push('');
  }

  L.push('## 2. 版本 / Release 对比');
  L.push('');
  const upTag = r.upstream ? r.upstream.tag_name : null;
  const forkTag = r.fork ? r.fork.tag_name : null;
  L.push(`- 上游最新 release：${upTag ? `\`${upTag}\`` : '（无 release）'}${r.upstream && r.upstream.published_at ? '　' + r.upstream.published_at.slice(0, 10) : ''}`);
  L.push(`- 本 fork 最新 release：${forkTag ? `\`${forkTag}\`` : '（还没有 release）'}`);
  L.push(`- 本地 tag（前 10）：${r.localTags.length ? r.localTags.map((t) => '`' + t + '`').join(', ') : '（无）'}`);
  if (upTag && upTag !== forkTag) {
    L.push(`- 结论：⚠️ 上游已有 \`${upTag}\`，fork 上没有对应 release；需要发版时在 fork 建同名 release 并说明来源。`);
  } else if (upTag && upTag === forkTag) {
    L.push('- 结论：✅ fork 的 release 与上游一致。');
  } else {
    L.push('- 结论：上游暂无 release，无需处理。');
  }
  L.push('');

  L.push('## 3. 依赖安全审计');
  L.push('');
  if (a.skipped) {
    L.push(`- 已跳过：${a.skipped}`);
  } else {
    // npm
    if (!a.npm || a.npm.status === 'skipped') {
      L.push(`- \`npm audit --omit=dev\`：跳过 — ${a.npm && a.npm.reason ? a.npm.reason : '未知原因'}`);
    } else {
      for (const r1 of a.npm.results || []) {
        if (r1.status === 'skipped') {
          L.push(`- \`npm audit\` @ \`${r1.dir}\`：跳过 — ${r1.reason}`);
        } else if (r1.status === 'ok') {
          const v = r1.vulnerabilities || {};
          const total = ['info', 'low', 'moderate', 'high', 'critical'].reduce((s, k) => s + (v[k] || 0), 0);
          L.push(`- \`npm audit --omit=dev\` @ \`${r1.dir}\`：${total === 0 ? '✅ 0 个漏洞' : `⚠️ ${total} 个（critical ${v.critical || 0} / high ${v.high || 0} / moderate ${v.moderate || 0} / low ${v.low || 0}）`}`);
        } else {
          L.push(`- \`npm audit\` @ \`${r1.dir}\`：执行异常（exit ${r1.exitCode}）— ${r1.reason || ''}`);
        }
      }
    }
    // cargo
    if (!a.cargo || a.cargo.status === 'skipped') {
      L.push(`- \`cargo audit\`：跳过 — ${a.cargo && a.cargo.reason ? a.cargo.reason : '未知原因'}${a.cargo && a.cargo.fix ? `（修复：\`${a.cargo.fix}\`；${a.cargo.note || ''}）` : ''}`);
    } else if (a.cargo.status === 'ok') {
      L.push(`- \`cargo audit\`：${a.cargo.found ? `⚠️ 发现 ${a.cargo.found} 条公告` : '✅ 未发现已知漏洞'}（exit ${a.cargo.exitCode}）`);
    } else {
      L.push(`- \`cargo audit\`：执行异常（exit ${a.cargo.exitCode}）— ${truncate(a.cargo.reason, 200)}`);
    }
  }
  L.push('');

  L.push('## 4. 过期依赖');
  L.push('');
  if (o.cargo.status === 'skipped') {
    L.push(`- \`cargo outdated\`：跳过 — ${o.cargo.reason}${o.cargo.fix ? `（修复：\`${o.cargo.fix}\`）` : ''}`);
  } else if (o.cargo.status === 'ok') {
    L.push('- `cargo outdated`：');
    L.push('');
    L.push('```');
    L.push(...(o.cargo.lines && o.cargo.lines.length ? o.cargo.lines : ['（全部依赖已是最新）']));
    L.push('```');
  } else {
    L.push(`- \`cargo outdated\`：执行异常（exit ${o.cargo.exitCode}）`);
  }
  if (o.npm.status === 'ok') {
    L.push(`- \`npm outdated\` @ \`${o.npm.dir}\`：${o.npm.count} 个依赖有新版本${o.npm.sample && o.npm.sample.length ? '，例如 ' + o.npm.sample.map((s) => '`' + s + '`').join('、') : ''}`);
  } else {
    L.push(`- \`npm outdated\`：跳过 — ${o.npm.reason || '未知原因'}`);
  }
  L.push('');
  L.push('---');
  L.push('_由 captae-bot 生成。想改检查项：编辑 `tools/captae-bot/bot.config.json` 的 `health` 段。_');
  return L.join('\n');
}

async function cmdHealth(ctx, opts) {
  const report = await collectHealth(ctx, opts);
  const markdown = buildHealthMarkdown(ctx, report);
  const result = { ...report, markdown, issue: null };

  if (opts.openIssue) {
    const issueTitle = (ctx.cfg.health && ctx.cfg.health.issueTitle) || '[bot] 仓库健康报告';
    const existing = await ghFindIssueByTitle(ctx, issueTitle);
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'captae-health-'));
    const bodyFile = path.join(tmpDir, 'health.md');
    writeFileSync(bodyFile, markdown, 'utf8');
    try {
      if (ctx.dryRun) {
        result.issue = { action: 'dry-run', number: existing ? existing.number : null };
        if (!ctx.json) say(`  ${c.dim('[dry-run]')} 会${existing ? '更新 issue #' + existing.number : '新建 issue'}：${issueTitle}`);
      } else if (existing) {
        const r = await gh(['issue', 'edit', String(existing.number), '--repo', ctx.repo, '--body-file', bodyFile], { allowFail: true });
        if (r.code !== 0) throw new BotError(`更新 issue #${existing.number} 失败`, { stderr: r.stderr.trim() });
        result.issue = { action: 'updated', number: existing.number, url: `https://github.com/${ctx.repo}/issues/${existing.number}` };
      } else {
        const r = await gh(['issue', 'create', '--repo', ctx.repo, '--title', issueTitle, '--body-file', bodyFile, '--label', (ctx.cfg.health && ctx.cfg.health.issueLabel) || 'health'], { allowFail: true });
        let url = r.code === 0 ? r.stdout.trim() : '';
        if (!url) {
          const r2 = await gh(['issue', 'create', '--repo', ctx.repo, '--title', issueTitle, '--body-file', bodyFile], { allowFail: true });
          if (r2.code !== 0) throw new BotError('创建健康报告 issue 失败', { stderr: (r.stderr + '\n' + r2.stderr).trim() });
          url = r2.stdout.trim();
        }
        result.issue = { action: 'created', number: Number(url.split('/').pop()), url };
      }
    } finally {
      try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }

  if (ctx.json) return result;

  title(`captae-bot health · ${ctx.repo}`);
  const d = report.sections.divergence;
  item('落后 / 领先', d.behind === null ? '未知（fetch 失败）' : `${d.behind} / ${d.ahead}`);
  const rel = report.sections.releases;
  item('上游 release', rel.upstream ? rel.upstream.tag_name : '无');
  item('fork release', rel.fork ? rel.fork.tag_name : '无');
  const audit = report.sections.audit;
  if (audit.skipped) item('审计', `跳过（${audit.skipped}）`);
  else {
    item('npm audit', audit.npm && audit.npm.status === 'skipped' ? '跳过：' + audit.npm.reason : '已执行');
    item('cargo audit', audit.cargo && audit.cargo.status === 'skipped' ? '跳过：' + audit.cargo.reason : '已执行');
  }
  item('cargo outdated', report.sections.outdated.cargo.status === 'skipped' ? '跳过：' + report.sections.outdated.cargo.reason : '已执行');
  if (result.issue) {
    if (result.issue.action === 'created') okLine(`已创建 issue #${result.issue.number}：${result.issue.url}`);
    else if (result.issue.action === 'updated') okLine(`已更新 issue #${result.issue.number}：${result.issue.url}`);
    else hint('--dry-run：没有写 issue');
  } else {
    hint('加 --open-issue 可把报告写入（或更新）固定 issue');
    say('');
    say(c.dim('---- 报告正文 ----'));
    say(markdown);
  }
  return result;
}

/* ---- release-check ------------------------------------------------ */

async function cmdReleaseCheck(ctx) {
  requireGit(ctx);
  const result = { ok: true, repo: ctx.repo, upstream: ctx.upstreamRepo };
  const upstream = await ghUpstreamLatestRelease(ctx);
  const fork = await ghForkLatestRelease(ctx);
  const tags = (await git(['tag', '--list', '--sort=-v:refname'], ctx, { allowFail: true })).stdout.trim().split('\n').filter(Boolean);
  const head = await git(['log', '-1', '--pretty=%h %ad %s', '--date=short'], ctx, { allowFail: true });
  result.upstream = upstream;
  result.fork = fork;
  result.localTags = tags.slice(0, 20);
  result.head = head.stdout.trim();

  const upTag = upstream ? upstream.tag_name : null;
  const forkTag = fork ? fork.tag_name : null;
  const hasLocalTag = upTag ? tags.includes(upTag) : false;

  // 代码层面是否已经对齐上游（决定「先同步」还是「直接发版」）
  const counts = await git(['rev-list', '--left-right', '--count', `${ctx.upstreamRef}...HEAD`], ctx, { allowFail: true });
  let behind = null;
  let ahead = null;
  if (counts.code === 0) {
    const parts = counts.stdout.trim().split(/\s+/).map(Number);
    behind = parts[0];
    ahead = parts[1];
  }
  result.behind = behind;
  result.ahead = ahead;

  let verdict;
  if (!upTag) verdict = 'no-upstream-release';
  else if (forkTag === upTag) verdict = 'in-sync';
  else if (hasLocalTag) verdict = 'tag-exists-no-release';
  else verdict = 'need-release';
  result.verdict = verdict;

  if (ctx.json) return result;

  title(`captae-bot release-check · ${ctx.repo}`);
  item('本地 HEAD', result.head || '（未知）');
  item('上游最新', upTag ? `${upTag}${upstream.published_at ? '  ' + upstream.published_at.slice(0, 10) : ''}` : '（无 release/tag）');
  item('fork 最新', forkTag ? forkTag : '（无 release）');
  item('本地 tag', tags.length ? tags.slice(0, 5).join(', ') : '（无）');
  item('落后 / 领先', behind === null ? '未知' : `${behind} / ${ahead}`);
  say('');
  if (verdict === 'no-upstream-release') {
    okLine('上游没有 release，无需对齐');
  } else if (verdict === 'in-sync') {
    okLine('fork 的 release 与上游一致，无需动作');
  } else if (verdict === 'tag-exists-no-release') {
    warnLine(`本地已有 tag ${upTag}，但 fork 上没有 release 页面`);
    hint(`gh release create ${upTag} --repo ${ctx.repo} --title "${upTag}" --notes "对齐上游 ${ctx.upstreamRepo} ${upTag}"`);
  } else {
    if (behind === 0) {
      warnLine(`代码已与上游 ${upTag} 对齐，但 fork 上没有对应 release`);
      hint(`gh release create ${upTag} --repo ${ctx.repo} --title "${upTag}" --notes "对齐上游 ${ctx.upstreamRepo} ${upTag}"`);
      hint('（打 release 前确认 CI 绿；本命令只提示，不会真的发版）');
    } else {
      warnLine(`上游已发布 ${upTag}，fork 落后 ${behind} 个提交，建议先同步再发 release`);
      hint('1) captae-bot sync');
      hint(`2) gh release create ${upTag} --repo ${ctx.repo} --title "${upTag}" --notes "对齐上游 ${ctx.upstreamRepo} ${upTag}"`);
    }
  }
  return result;
}

/* ---- guard -------------------------------------------------------- */

function guardFindingsHash(findings) {
  const s = findings.map((f) => f.kind + ':' + (f.detail || '')).join('|');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) {
    h = (h * 31 + s.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(36);
}

async function cmdGuard(ctx, opts) {
  const number = opts.pr ? Number(opts.pr) : null;
  if (!number) throw new BotError('需要 --pr N');
  const result = { ok: true, repo: ctx.repo, number, findings: [], labels: [], dryRun: ctx.dryRun };

  // mergeable 是异步计算的，可能先是 UNKNOWN，重试几次
  let pr = null;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    pr = await ghJson(['pr', 'view', String(number), '--repo', ctx.repo, '--json', 'number,title,body,mergeable,mergeStateStatus,baseRefName,isDraft,author,files,additions,deletions,headRefName,headRepositoryOwner'], { allowFail: true });
    if (!pr) throw new BotError(`读不到 PR #${number}（${ctx.repo}）`);
    if (pr.mergeable && pr.mergeable !== 'UNKNOWN') break;
    await new Promise((r) => setTimeout(r, 3000));
  }
  result.mergeable = pr.mergeable;
  result.mergeStateStatus = pr.mergeStateStatus;
  result.baseRefName = pr.baseRefName;
  result.title = pr.title;

  const files = Array.isArray(pr.files) ? pr.files.map((f) => f.path) : [];
  const gcfg = ctx.cfg.guard || {};
  const findings = [];

  // 1) 合并冲突
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') {
    findings.push({ kind: 'conflict', label: 'conflict', detail: `与 ${pr.baseRefName} 有冲突（mergeable=${pr.mergeable}）` });
  } else if (pr.mergeable === 'UNKNOWN') {
    findings.push({ kind: 'unknown-mergeable', detail: 'GitHub 还没算完 mergeable，稍后重跑 bot-pr-guard' });
  }

  // 2) 生成物 / 大文件 / 二进制
  const genPatterns = (ctx.cfg.guardPatterns && ctx.cfg.guardPatterns.generated) || [];
  const binExts = (ctx.cfg.guardPatterns && ctx.cfg.guardPatterns.binaryExtensions) || [];
  const generated = files.filter((f) => genPatterns.some((p) => matchPattern(f, p)));
  const binaries = files.filter((f) => binExts.some((e) => String(f).toLowerCase().endsWith(e)));
  if (generated.length) {
    findings.push({ kind: 'generated', label: 'generated', detail: `疑似生成物/构建产物 ${generated.length} 个：${generated.slice(0, 6).join(', ')}` });
  }
  if (binaries.length) {
    findings.push({ kind: 'binary', label: 'generated', detail: `包含二进制/媒体文件 ${binaries.length} 个：${binaries.slice(0, 6).join(', ')}` });
  }

  // 大文件：只对前 N 个候选查大小（contents API），避免 N 次请求打爆
  const threshold = gcfg.largeFileThresholdBytes || 2097152;
  const candidates = files.slice(0, gcfg.maxFilesInspectedForSize || 120);
  // 注意：--jq 输出的是裸字符串（带引号），这里按文本取，不能当 JSON 解析
  const headShaRes = await gh(['api', `repos/${ctx.repo}/pulls/${number}`, '--jq', '.head.sha'], { allowFail: true });
  const headSha = headShaRes.code === 0 ? headShaRes.stdout.trim().replace(/^"|"$/g, '') : '';
  const bigFiles = [];
  if (headSha) {
    for (const f of candidates) {
      const info = await ghJson(['api', `repos/${ctx.repo}/contents/${encodeURI(f)}?ref=${headSha}`, '--jq', '{size: .size, type: .type}'], { allowFail: true });
      if (info && typeof info.size === 'number' && info.size > threshold) {
        bigFiles.push({ path: f, size: info.size });
      }
    }
  }
  if (bigFiles.length) {
    findings.push({
      kind: 'large-file',
      label: 'generated',
      detail: `超过 ${humanBytes(threshold)} 的文件 ${bigFiles.length} 个：` + bigFiles.slice(0, 6).map((b) => `${b.path} (${humanBytes(b.size)})`).join(', '),
    });
  }

  // 3) 受保护分支
  const protectedBranches = ctx.cfg.protectedBranches || ['main'];
  if (protectedBranches.includes(pr.baseRefName)) {
    findings.push({
      kind: 'protected-branch',
      label: 'bot',
      detail: `目标分支 \`${pr.baseRefName}\` 是受保护分支：合并前需要维护者批准，且不应直推（bot-sync-upstream 使用 fast-forward，不会强推）`,
    });
  }

  // 4) 缺少描述
  const minLen = gcfg.descriptionMinLength || 20;
  const bodyText = String(pr.body || '').replace(/<!--[\s\S]*?-->/g, '').trim();
  if (bodyText.length < minLen) {
    findings.push({ kind: 'no-description', label: 'needs-info', detail: `PR 描述过短（${bodyText.length} 字符 < ${minLen}）：请说明改动目的、影响范围和验证方式` });
  }

  result.findings = findings;
  result.labels = uniq(findings.map((f) => f.label));

  if (findings.length === 0) {
    if (!ctx.json) {
      title(`captae-bot pr-guard · PR #${number}`);
      okLine('没有发现问题（无冲突、无生成物/大文件、描述齐全）');
      if (pr.baseRefName && protectedBranches.includes(pr.baseRefName)) say(`  ${c.dim('·')} 目标分支受保护，这属于正常流程，不算问题`);
    }
    return result;
  }

  // 标签
  if (result.labels.length) {
    await ghEnsureLabels(ctx, result.labels);
    if (ctx.dryRun) {
      say(`  ${c.dim('[dry-run]')} gh pr edit ${number} --add-label ${result.labels.join(',')}`);
    } else {
      const r = await gh(['pr', 'edit', String(number), '--repo', ctx.repo, ...result.labels.flatMap((l) => ['--add-label', l])], { allowFail: true });
      if (r.code !== 0) warnLine(`打标签失败：${(r.stderr || r.stdout).trim()}`);
    }
  }

  // 评论（marker + 指纹去重：同样的发现不重复刷评论）
  const marker = gcfg.commentMarker || '<!-- captae-bot:pr-guard -->';
  const fp = guardFindingsHash(findings);
  const comments = await ghIssueComments(ctx, number);
  const already = comments.some((b) => String(b).includes(`${marker} fp=${fp}`));
  result.commentFingerprint = fp;
  result.commentSkipped = already;

  if (!already) {
    const body = [
      `${marker} fp=${fp}`,
      `### PR 自检提示（不阻塞合并）`,
      '',
      ...findings.map((f) => `- ${iconFor(f.kind)} **${f.kind}**：${f.detail}`),
      '',
      '以上只是提示，机器**不会**因此让检查失败；维护者可以直接合并。',
      '',
      '_由 captae-bot 自动生成（同样的问题只提醒一次）。_',
    ].join('\n');
    if (ctx.dryRun) {
      say(`  ${c.dim('[dry-run]')} 会发表自检评论（fp=${fp}）`);
    } else {
      const r = await gh(['issue', 'comment', String(number), '--repo', ctx.repo, '--body', body], { allowFail: true });
      if (r.code !== 0) warnLine(`评论失败：${(r.stderr || r.stdout).trim()}`);
      else result.commented = true;
    }
  }

  if (ctx.json) return result;

  title(`captae-bot pr-guard · PR #${number}`);
  item('标题', truncate(pr.title, 70));
  item('mergeable', String(pr.mergeable));
  item('目标分支', pr.baseRefName || '?');
  item('改动文件', String(files.length));
  say('');
  for (const f of findings) say(`  ${iconFor(f.kind)} ${c.bold(f.kind)}: ${f.detail}`);
  if (result.commented) okLine('已发表自检评论');
  else if (already) say(`  ${c.dim('·')} 相同发现已评论过，跳过（指纹去重）`);
  hint('这些都只是提示，不影响合并；修完后重新 push 会自动重跑');
  return result;
}

function iconFor(kind) {
  switch (kind) {
    case 'conflict': return '⛔';
    case 'large-file': case 'binary': case 'generated': return '📦';
    case 'protected-branch': return '🔒';
    case 'no-description': return '📝';
    default: return 'ℹ️';
  }
}

/* ---- doctor ------------------------------------------------------- */

async function cmdDoctor(ctx, opts) {
  const checks = [];
  const push = (name, status, detail, fix) => checks.push({ name, status, detail, fix });

  // gh 是否存在
  const ghVersion = await runPortable('gh', ['--version'], { timeout: 20000 });
  if (ghVersion.code !== 0) {
    push('gh 已安装', 'fail', '找不到 gh 命令', '安装 GitHub CLI：winget install --id GitHub.cli -e');
  } else {
    push('gh 已安装', 'ok', ghVersion.stdout.trim().split('\n')[0]);
  }

  // 登录态
  const auth = await runPortable('gh', ['auth', 'status'], { timeout: 30000 });
  const authText = (auth.stdout + '\n' + auth.stderr).trim();
  if (auth.code === 0) {
    const login = (authText.match(/account\s+(\S+)/) || [])[1] || '?';
    const scopes = (authText.match(/Token scopes:\s*(.+)/) || [])[1] || '';
    push('gh 已登录', 'ok', `账号 ${login}`);
    const needed = ['repo', 'workflow'];
    const missing = needed.filter((s) => scopes && !scopes.includes(`'${s}'`));
    if (scopes && missing.length) {
      push('token scope', 'warn', `缺少 ${missing.join(', ')}（当前：${scopes.trim()}）`, `gh auth refresh -h github.com -s ${missing.join(',')}`);
    } else {
      push('token scope', 'ok', scopes ? scopes.trim() : '（未报告）');
    }
  } else {
    push('gh 已登录', 'fail', '未登录', 'gh auth login -h github.com -p https -s repo,workflow');
  }

  // 当前身份
  const me = await ghJson(['api', 'user', '--jq', '{login: .login, type: .type}'], { allowFail: true });
  if (me && me.login) push('当前身份', 'ok', `${me.login} (${me.type})`);
  else push('当前身份', 'warn', '读不到 /user（token 可能失效）', 'gh auth login');

  // 仓库可访问性与权限
  const perms = await ghRepoPermissions(ctx);
  if (perms) {
    const p = perms.permissions || {};
    const roles = Object.entries(p).filter(([, v]) => v).map(([k]) => k);
    push('可访问仓库', 'ok', `${perms.full_name}${perms.private ? '（私有）' : '（公开）'} 权限：${roles.join(', ') || '（无）'}`);
    if (!p.push && !p.admin && !p.maintain) {
      push('推送权限', 'warn', '当前身份对仓库没有写权限', '确认用 fork 的 owner 账号登录，或换有写权限的 PAT（export GH_TOKEN=...）');
    } else {
      push('推送权限', 'ok', roles.join(', '));
    }
  } else {
    push('可访问仓库', 'fail', `读不到 ${ctx.repo}`, `gh repo view ${ctx.repo}`);
  }

  // Actions 是否启用
  const actions = await ghJson(['api', `repos/${ctx.repo}/actions/permissions`, '--jq', '{enabled: .enabled, allowed_actions: .allowed_actions}'], { allowFail: true });
  if (actions) {
    push('Actions 已启用', actions.enabled ? 'ok' : 'fail', JSON.stringify(actions), actions.enabled ? null : `gh api -X PUT repos/${ctx.repo}/actions/permissions -f enabled=true`);
  } else {
    push('Actions 已启用', 'warn', '读不到 actions 权限设置（可能无 admin 权限）', `gh api repos/${ctx.repo}/actions/permissions`);
  }

  // 默认 workflow token 权限（必须 read-write 才能推标签/评论）
  const wfPerm = await ghJson(['api', `repos/${ctx.repo}/actions/permissions/workflow`, '--jq', '{default_workflow_permissions: .default_workflow_permissions, can_approve_pull_request_reviews: .can_approve_pull_request_reviews}'], { allowFail: true });
  if (wfPerm) {
    const rw = wfPerm.default_workflow_permissions === 'write';
    push(
      'workflow 默认权限',
      rw ? 'ok' : 'warn',
      `${wfPerm.default_workflow_permissions}（can_approve_pull_request_reviews=${wfPerm.can_approve_pull_request_reviews}）`,
      rw ? null : `gh api -X PUT repos/${ctx.repo}/actions/permissions/workflow -F default_workflow_permissions=write`,
    );
  } else {
    push('workflow 默认权限', 'warn', '读不到（需要 admin:repo 或仓库 admin 权限）', `gh api repos/${ctx.repo}/actions/permissions/workflow`);
  }

  // BOT_PAT 是否存在
  const secrets = await ghJson(['secret', 'list', '--repo', ctx.repo, '--json', 'name'], { allowFail: true });
  const names = Array.isArray(secrets) ? secrets.map((s) => s.name) : null;
  if (names === null) {
    push('BOT_PAT', 'warn', '读不到 secrets 列表（无 admin 权限）', `gh secret list --repo ${ctx.repo}`);
  } else if (names.includes('BOT_PAT')) {
    push('BOT_PAT', 'ok', '已配置：工作流会以机器用户身份运行');
  } else {
    push('BOT_PAT', 'ok', '未配置：工作流自动退回 github-actions[bot]（第一层身份，正好可用）', '想要机器用户身份时：gh secret set BOT_PAT --repo ' + ctx.repo);
  }

  // 本地 git remote / upstream
  if (ctx.gitRoot && existsSync(path.join(ctx.gitRoot, '.git'))) {
    const remotes = (await git(['remote', '-v'], ctx, { allowFail: true })).stdout.split('\n').filter(Boolean);
    const hasUpstream = remotes.some((l) => l.startsWith((ctx.cfg.upstream.remote || 'upstream') + '\t'));
    push('本地 upstream remote', hasUpstream ? 'ok' : 'warn', hasUpstream ? '已配置' : '未配置（sync/health 会自动加）', `git remote add upstream ${(ctx.cfg.upstream && ctx.cfg.upstream.url) || `https://github.com/${ctx.upstreamRepo}.git`}`);
    const dirty = (await git(['status', '--porcelain'], ctx, { allowFail: true })).stdout.trim();
    push('工作区', dirty ? 'warn' : 'ok', dirty ? `有 ${dirty.split('\n').length} 处未提交改动` : '干净');
  } else {
    push('本地仓库', 'warn', '当前目录不是 git 仓库', '在仓库目录里运行，或用 --path 指定');
  }

  // 工作流文件是否就位
  const expected = ['bot-sync-upstream.yml', 'bot-triage.yml', 'bot-health.yml', 'bot-pr-guard.yml'];
  if (ctx.gitRoot) {
    const wfDir = path.join(ctx.gitRoot, '.github', 'workflows');
    const missing = expected.filter((f) => !existsSync(path.join(wfDir, f)));
    push('四个 bot 工作流', missing.length ? 'warn' : 'ok', missing.length ? `缺少：${missing.join(', ')}` : '都在', missing.length ? '补齐 .github/workflows/bot-*.yml' : null);
  }

  const result = { ok: checks.every((x) => x.status !== 'fail'), checks };
  if (ctx.json) return result;

  title(`captae-bot doctor · ${ctx.repo}`);
  for (const ch of checks) {
    const paint = ch.status === 'ok' ? c.green('✔') : ch.status === 'warn' ? c.yellow('!') : c.red('✘');
    say(`  ${paint} ${ch.name.padEnd(20)} ${ch.detail}`);
    if (ch.fix && ch.status !== 'ok') hint(ch.fix);
  }
  say('');
  if (result.ok) okLine('结论：BOT 的运行条件齐了');
  else badLine('结论：有阻塞项，按上面的 → 修复');
  return result;
}

/* ------------------------------------------------------------------ *
 * --help
 * ------------------------------------------------------------------ */

const HELP = `captae-bot —— Captae fork 的专用 BOT 命令行（零第三方依赖，基于 gh + git）

用法：
  captae-bot <子命令> [选项]

子命令：
  status                  fork 与上游的领先/落后、上游最新 tag、Actions 最近 5 次运行、打开的 [bot] issue 数
  sync                    本地同步上游（fetch → ff-only → 失败转 merge → 冲突转 issue → push）
  labels                  按 bot.config.json 幂等创建/更新标签
  triage --issue N       对某个 issue 跑一次分类打标（关键词 → 标签、首帖欢迎评论）
  triage --pr N          对某个 PR 跑一次分类打标（关键词 + 改动路径 + size + Conventional Commits 提醒）
  guard --pr N           PR 自检（冲突 / 生成物 / 大文件 / 受保护分支 / 缺描述），只提示不阻塞
  health                 本地跑一次健康检查（上游差距、release 对比、依赖审计、过期依赖）
  release-check          对比上游 release，提示是否需要发版
  doctor                 检查 gh 登录、token scope、Actions、workflow 权限、BOT_PAT、工作流文件

通用选项：
  --repo <owner/name>    覆盖仓库（默认取 bot.config.json 的 fork）
  --config <path>        配置文件路径（默认 tools/captae-bot/bot.config.json）
  --path <dir>           本地仓库路径（默认自动探测）
  --json                 输出机器可读 JSON（工作流用这个）
  --dry-run              只打印计划，不调用任何写接口（labels/triage/guard/health/sync）
  -h, --help             显示本帮助

子命令专属选项：
  sync:    --dry-run  --no-push  --issue-on-conflict  --force
  health:  --open-issue  --skip-audit
  triage:  --issue N | --pr N
  guard:   --pr N

身份（三层，详见 docs/BOT.zh-CN.md）：
  1) 仓库自带的 GITHUB_TOKEN → github-actions[bot]，零配置
  2) repo secret BOT_PAT（机器用户的 fine-grained PAT）→ 有就用，没有自动退回第 1 层
  3) 本地 CLI 用 gh 的登录身份，或用 GH_TOKEN 环境变量指定机器用户 token

示例：
  node tools/captae-bot/captae-bot.mjs status
  node tools/captae-bot/captae-bot.mjs status --json
  node tools/captae-bot/captae-bot.mjs sync --dry-run
  node tools/captae-bot/captae-bot.mjs triage --pr 34 --dry-run
  node tools/captae-bot/captae-bot.mjs health --open-issue
  node tools/captae-bot/captae-bot.mjs doctor
`;

/* ------------------------------------------------------------------ *
 * main
 * ------------------------------------------------------------------ */

async function main() {
  const argv = process.argv.slice(2);
  const opts = parseArgv(argv);
  const command = opts._[0];

  if (!command || opts.help && !command) {
    process.stdout.write(HELP);
    return 0;
  }
  if (opts.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const known = ['status', 'sync', 'labels', 'triage', 'guard', 'health', 'release-check', 'doctor', 'help'];
  if (!known.includes(command)) {
    process.stderr.write(`未知子命令：${command}\n\n` + HELP);
    return 1;
  }
  if (command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  const ctx = await makeContext(opts);

  let result;
  switch (command) {
    case 'status': result = await cmdStatus(ctx); break;
    case 'sync': result = await cmdSync(ctx, opts); break;
    case 'labels': result = await cmdLabels(ctx); break;
    case 'triage': result = await cmdTriage(ctx, opts); break;
    case 'guard': result = await cmdGuard(ctx, opts); break;
    case 'health': result = await cmdHealth(ctx, opts); break;
    case 'release-check': result = await cmdReleaseCheck(ctx); break;
    case 'doctor': result = await cmdDoctor(ctx, opts); break;
    default: throw new BotError(`未实现的子命令：${command}`);
  }

  if (ctx.json && result !== undefined) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  }
  return result && result.ok === false ? 2 : 0;
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    const isBot = err instanceof BotError;
    process.stderr.write(`\n${c.red('✘')} ${isBot ? err.message : (err && err.stack) || String(err)}\n`);
    if (isBot && err.detail) {
      for (const [k, v] of Object.entries(err.detail)) {
        if (v) process.stderr.write(`  ${c.dim(k)}: ${String(v).split('\n').slice(0, 6).join('\n      ')}\n`);
      }
    }
    process.exitCode = 1;
  });
