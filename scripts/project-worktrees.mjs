// Coordinator API (async). dir is the private coordinator state directory. Pass the
// original validated projectPath and identity ("dev:ino") and projects.validateFolder
// as validateFolder. A detached sibling must fit inside the authorized workspace.
//
// ensureProjectWorktree({dir, goalId, taskId, projectPath, identity, validateFolder, signal?})
//   -> worktree = {projectPath, identity, baseCommit, goalId, taskId}. Reuse for retries.
// Pass {dir, worktree, goalId} and the tree's project_path / project_identity to execute and
// check. They record task.attempts (1-based) automatically. After independent review:
// recordWorktreeReview({dir, worktree, attempt, reviewer, passed, reason}) -> receipt
// readWorktreeEvidence({dir, worktree, attempt}) -> null or receipt with
//   {goalId, taskId, attempt, projectPath, identity, baseCommit, snapshot, current,
//    diff, files, summary, artifact, usage, modelKey, checks, review}. files lists relative
//   paths. checks is null or {passed, reason, exitCode}, review is null or
//   {reviewer, passed, reason}. Recovery requires current AND a non-null artifact.
// The remaining exports are internal helpers for the project executor and checker.
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {isDeepStrictEqual, promisify} from 'node:util';
import {projectEvidenceStore, projectFingerprint} from './project-evidence.mjs';

const exec = promisify(execFile);
const hash = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const commitPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const uncertain = message => Object.assign(Error(message), {confirmation: true, status: 409});

function keys({goalId, taskId}, attempt) {
  for (const id of [goalId, taskId])
    if (typeof id !== 'string' || !/^[\w-]{1,64}$/.test(id)) throw Error('无效的目标或任务编号。');
  const task = hash(goalId, taskId);
  return {goal: hash(goalId), task, run: task + '-' + attempt};
}

async function storeFor(dir) {
  if (!path.isAbsolute(dir)) throw Error('需要办公室的私有目录。');
  const root = path.join(await fs.realpath(dir), 'worktrees');
  await fs.mkdir(root, {recursive: true, mode: 0o700});
  await directory(root);
  return projectEvidenceStore(root);
}

async function directory(file, expected) {
  const stat = await fs.lstat(file, {bigint: true}).catch(() => null);
  if (!stat?.isDirectory() || (await fs.realpath(file)) !== file)
    throw uncertain('项目或工作树目录已移动、被替换或越界。');
  const identity = stat.dev + ':' + stat.ino;
  if (expected !== undefined && expected !== identity) throw uncertain('项目或工作树目录已被替换。');
  return identity;
}

async function authorized(file, validateFolder, expected) {
  const folder = await validateFolder(file);
  if (folder?.projectPath !== file || !folder.identity || (expected !== undefined && expected !== folder.identity))
    throw uncertain('项目目录已被替换或不在已授权的工作区内。');
  return directory(file, folder.identity);
}

async function metadata(file) {
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size > 8192 || stat.nlink !== 1) throw uncertain('Git 工作树元数据无效。');
  return (await fs.readFile(file, 'utf8')).replace(/\r?\n$/, '');
}

// Resolve .git in both directions. A copied or redirected gitfile must never select
// another repository, including another task in the same repository.
async function repository(root, {validateFolder, commonDir} = {}) {
  const marker = path.join(root, '.git');
  const stat = await fs.lstat(marker).catch(() => null);
  let gitDir = marker;
  if (stat?.isFile()) {
    const match = /^gitdir: (.+)$/.exec(await metadata(marker));
    if (!match) throw uncertain('Git 工作树指向无效。');
    gitDir = path.resolve(root, match[1]);
    const common = path.dirname(path.dirname(gitDir));
    if (
      path.basename(common) !== '.git' ||
      path.dirname(gitDir) !== path.join(common, 'worktrees') ||
      (commonDir ? commonDir !== common : !validateFolder)
    )
      throw uncertain('Git 工作树元数据超出已授权的项目。');
    if (validateFolder) await authorized(path.dirname(common), validateFolder);
    await directory(gitDir);
    if (
      path.resolve(gitDir, await metadata(path.join(gitDir, 'commondir'))) !== common ||
      path.resolve(gitDir, await metadata(path.join(gitDir, 'gitdir'))) !== marker
    )
      throw uncertain('Git 工作树关联已被替换。');
    commonDir = common;
  } else if (!stat?.isDirectory() || commonDir) {
    throw uncertain('请选择有提交记录的 Git 仓库根目录，工作树关联必须有效。');
  } else {
    commonDir = marker;
  }
  const gitIdentity = await directory(gitDir);
  const commonIdentity = await directory(commonDir);
  // Reject an empty .git in a subdirectory before Git can discover its parent.
  // A second commondir redirection would also bypass the workspace check.
  await metadata(path.join(gitDir, 'HEAD'));
  if (await optionalStat(path.join(commonDir, 'commondir'))) throw uncertain('Git 仓库元数据越界。');
  await directory(path.join(commonDir, 'objects'));
  for (const file of [path.join(commonDir, 'config'), path.join(gitDir, 'config.worktree')]) {
    const stat = await optionalStat(file);
    if (stat && !stat.isFile()) throw uncertain('Git 仓库配置文件已被替换。');
  }
  const admin = path.join(commonDir, 'worktrees');
  if (await optionalStat(admin)) await directory(admin);
  return {gitDir, gitIdentity, commonDir, commonIdentity};
}

async function optionalStat(file) {
  return fs.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

// No inherited GIT_DIR, credentials, user configuration, hooks, submodule updates
// or lazy fetches. Project tests run separately through the existing sandbox.
async function git(cwd, args, {signal, index} = {}) {
  const env = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ALLOW_PROTOCOL: '',
    GIT_NO_LAZY_FETCH: '1',
    GIT_CEILING_DIRECTORIES: path.dirname(cwd),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    LC_ALL: 'C',
    ...(index && {GIT_INDEX_FILE: index})
  };
  const flags = [
    '-c',
    'core.hooksPath=' + os.devNull,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'core.sparseCheckout=false',
    '-c',
    'core.quotePath=false',
    '-c',
    'gc.auto=0'
  ];
  try {
    const {stdout} = await exec('git', [...flags, ...args], {
      cwd,
      env,
      signal,
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true
    });
    return stdout;
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'ENOENT') throw Error('无法启动 Git，请检查安装。');
    throw uncertain('无法安全完成 Git ' + args[0] + '，请检查仓库、基线提交和工作树。');
  }
}

async function safeConfig(root, signal) {
  const names = await git(root, ['config', '--no-includes', '--name-only', '--list', '-z'], {signal});
  if (names.split('\0').some(key => /^(?:filter\.|include(?:if)?\.|core\.worktree$)/i.test(key)))
    throw uncertain('仓库配置了外部过滤器、配置引入或自定义工作区，无法安全创建工作树。');
}

async function createOnce(store, id, value) {
  try {
    await store.create(id, value);
    return value;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return store.read(id);
  }
}

function treePath(source, task) {
  return path.join(path.dirname(source.projectPath), 'agent-office-' + task.slice(0, 24));
}

async function verifyTree(store, worktree) {
  const {goal, task} = keys(worktree);
  const source = await store.read(goal);
  const saved = await store.read(task);
  if (
    !source ||
    !saved ||
    !isDeepStrictEqual(saved.worktree, worktree) ||
    source.goalId !== worktree.goalId ||
    source.baseCommit !== worktree.baseCommit ||
    !commitPattern.test(worktree.baseCommit) ||
    treePath(source, task) !== worktree.projectPath
  )
    throw uncertain('找不到匹配的工作树登记记录，无法核对任务与基线。');
  await directory(path.dirname(source.projectPath), source.parentIdentity);
  await directory(source.projectPath, source.identity);
  await directory(source.repo.commonDir, source.repo.commonIdentity);
  if (source.repo.gitDir !== source.repo.commonDir) {
    const linked = await repository(source.projectPath, {commonDir: source.repo.commonDir});
    if (!isDeepStrictEqual(linked, source.repo)) throw uncertain('原项目工作树已被替换。');
  }
  await directory(worktree.projectPath, worktree.identity);
  const repo = await repository(worktree.projectPath, {commonDir: source.repo.commonDir});
  if (!isDeepStrictEqual(saved.repo, repo) || (await metadata(path.join(repo.gitDir, 'HEAD'))) !== worktree.baseCommit)
    throw uncertain('Git 工作树或基线提交已被替换。');
}

export async function ensureProjectWorktree({dir, goalId, taskId, projectPath, identity, validateFolder, signal}) {
  signal?.throwIfAborted();
  const {goal, task} = keys({goalId, taskId});
  if (typeof validateFolder !== 'function' || !identity || !path.isAbsolute(projectPath))
    throw Error('独立工作树需要已授权的项目目录和目录身份。');
  await authorized(projectPath, validateFolder, identity);
  const repo = await repository(projectPath, {validateFolder});
  // Authorize the parent before creating anything beside the project. In
  // particular, selecting the workspace root must not grant access to its parent.
  const parent = path.dirname(projectPath);
  const parentIdentity = await authorized(parent, validateFolder);
  const store = await storeFor(dir);
  const expected = {goalId, projectPath, identity, parentIdentity, repo};
  let source = await store.read(goal);
  let saved = await store.read(task);
  if (saved && !source) throw uncertain('已登记工作树缺少原始基线，请核对回执。');
  if (!saved) await safeConfig(projectPath, signal);
  if (!source) {
    const baseCommit = (await git(projectPath, ['rev-parse', '--verify', 'HEAD^{commit}'], {signal})).trim();
    if (!commitPattern.test(baseCommit)) throw Error('项目缺少可用的 Git 基线提交。');
    source = await createOnce(store, goal, {...expected, baseCommit});
  }
  const {baseCommit, ...binding} = source;
  if (!isDeepStrictEqual(binding, expected) || !commitPattern.test(baseCommit))
    throw uncertain('目标绑定的 Git 仓库或目录已被替换。');
  const target = treePath(source, task);
  if (!saved) {
    await directory(parent, parentIdentity);
    signal?.throwIfAborted();
    try {
      await fs.mkdir(target, {mode: 0o700});
    } catch (error) {
      if (error.code === 'EEXIST') throw uncertain('工作树目录已存在但没有登记记录，请核对已有文件。');
      throw error;
    }
    const treeIdentity = await authorized(target, validateFolder);
    await directory(projectPath, identity);
    if (!isDeepStrictEqual(await repository(projectPath, {validateFolder}), repo))
      throw uncertain('创建工作树期间原 Git 仓库已被替换。');
    await git(projectPath, ['worktree', 'add', '--detach', target, baseCommit], {signal});
    await authorized(target, validateFolder, treeIdentity);
    const treeRepo = await repository(target, {commonDir: repo.commonDir});
    const worktree = {projectPath: target, identity: treeIdentity, baseCommit, goalId, taskId};
    saved = {worktree, repo: treeRepo};
    await store.create(task, saved);
  }
  const {worktree} = saved;
  if (worktree.goalId !== goalId || worktree.taskId !== taskId) throw uncertain('工作树登记的任务编号不符。');
  await authorized(target, validateFolder, worktree.identity);
  await verifyTree(store, worktree);
  return worktree;
}

export function worktreeAttempt({dir, worktree, goalId, task, project_path, projectPath, project_identity}) {
  if (
    goalId !== worktree.goalId ||
    task.id !== worktree.taskId ||
    (projectPath ?? project_path) !== worktree.projectPath ||
    (project_path != null && project_path !== worktree.projectPath) ||
    project_identity !== worktree.identity
  )
    throw uncertain('执行或检查目录与本次工作树不匹配。');
  return {dir, worktree, attempt: task.attempts};
}

export async function assertWorktreeDirectory({projectPath, identity}) {
  await directory(projectPath, identity);
}

async function attemptStore({dir, worktree, attempt}) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw Error('无效的任务尝试编号。');
  const store = await storeFor(dir);
  await verifyTree(store, worktree);
  return {store, run: keys(worktree, attempt).run};
}

export async function beginWorktreeExecution(context) {
  const {store, run} = await attemptStore(context);
  const snapshot = await projectFingerprint(context.worktree.projectPath);
  if (!snapshot) throw uncertain('工作树文件越界或无法验证。');
  try {
    // A crash between a write and the final receipt is not permission to write again.
    await store.create(run + '-started', {snapshot});
  } catch (error) {
    if (error.code === 'EEXIST') throw uncertain('这次任务已开始过，请先核对工作树和回执。');
    throw error;
  }
  return snapshot;
}

async function changes({dir, worktree: {projectPath, baseCommit}}) {
  await safeConfig(projectPath);
  // A throwaway index makes untracked additions visible alongside tracked edits,
  // deletions and staged changes. Neither the user's nor the task's index is staged.
  const tmp = await fs.mkdtemp(path.join(dir, 'diff-'));
  const options = {index: path.join(tmp, 'index')};
  try {
    await git(projectPath, ['read-tree', baseCommit], options);
    await git(projectPath, ['add', '--intent-to-add', '--all'], options);
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-color', '--ignore-submodules=all'];
    const names = await git(projectPath, [...args, '--name-only', '-z', baseCommit, '--'], options);
    const diff = await git(projectPath, [...args, '--binary', baseCommit, '--'], options);
    return {files: names.split('\0').filter(Boolean), diff};
  } finally {
    await fs.rm(tmp, {force: true, recursive: true});
  }
}

export async function recordWorktreeExecution(context, {summary, usage, modelKey, interrupted = false}) {
  const {worktree, attempt} = context;
  const {store, run} = await attemptStore(context);
  const snapshot = await projectFingerprint(worktree.projectPath);
  if (!snapshot) throw uncertain('无法验证工作树文件，已保留改动。');
  const {diff, files} = await changes(context);
  await verifyTree(store, worktree);
  if (snapshot !== (await projectFingerprint(worktree.projectPath)))
    throw uncertain('生成差异期间文件已变化，请核对工作树。');
  const header = [
    '## 执行总结',
    summary,
    '',
    '## Git 工作树',
    worktree.projectPath,
    '基线提交 ' + worktree.baseCommit,
    '',
    '## 文件差异（Diff）',
    ''
  ].join('\n');
  // The coordinator trims submitted text. Preserve the raw patch in diff, and
  // store exactly the same artifact that will come back to the checker.
  const full = (header + (diff || '相对基线没有改动。')).trim();
  const artifact = interrupted
    ? null
    : full.length <= 85000
      ? full
      : full.slice(0, 84950).replace(/[\uD800-\uDBFF]$/, '') + '\n… 差异显示已截断，完整内容保存在本次任务回执中。';
  const execution = {...worktree, attempt, snapshot, diff, files, summary, artifact, usage, modelKey};
  await store.create(run, execution);
  return artifact;
}

export async function readWorktreeEvidence(context) {
  const {worktree, attempt} = context;
  const {store, run} = await attemptStore(context);
  const execution = await store.read(run);
  if (!execution) return null;
  if (execution.attempt !== attempt || Object.keys(worktree).some(k => execution[k] !== worktree[k]))
    throw uncertain('工作树与执行回执不匹配。');
  const binding = {...worktree, attempt, snapshot: execution.snapshot};
  async function decision(stage) {
    const saved = await store.read(run + '-' + stage);
    if (!saved) return null;
    if (saved.stage !== stage || !isDeepStrictEqual(saved.binding, binding))
      throw uncertain('验收回执与本次任务或文件快照不匹配。');
    return saved.result;
  }
  const checks = await decision('checks');
  const review = await decision('review');
  if (review && !checks?.passed) throw uncertain('评审回执缺少对应的程序检查记录。');
  const snapshot = await projectFingerprint(worktree.projectPath);
  const current = !!snapshot && snapshot === execution.snapshot;
  return {...execution, current, checks, review};
}

async function verdict(context, snapshot, stage, result) {
  if (typeof result.passed !== 'boolean' || typeof result.reason !== 'string' || !result.reason.trim())
    throw Error('工作树验收需要明确结果和理由。');
  const {store, run} = await attemptStore(context);
  const record = {stage, binding: {...context.worktree, attempt: context.attempt, snapshot}, result};
  const saved = await createOnce(store, run + '-' + stage, record);
  if (!isDeepStrictEqual(saved, record)) throw uncertain('这次任务已有不同的验收记录，请核对回执。');
}

export async function recordWorktreeChecks(context, result) {
  const receipt = await readWorktreeEvidence(context);
  if (!receipt?.artifact) throw uncertain('缺少工作树执行回执。');
  const checks = receipt.current ? result : {...result, passed: false, reason: '检查期间工作树已变化，请重新核对。'};
  await verdict(context, receipt.snapshot, 'checks', checks);
  if (!receipt.current) throw uncertain(checks.reason);
  return checks;
}

export async function recordWorktreeReview({dir, worktree, attempt, reviewer, passed, reason}) {
  const context = {dir, worktree, attempt};
  const receipt = await readWorktreeEvidence(context);
  if (!receipt?.current || !receipt.checks?.passed || receipt.checks.exitCode !== 0)
    throw uncertain('工作树已变化或缺少通过的检查回执。');
  if (typeof reviewer !== 'string' || !reviewer.trim()) throw Error('工作树验收缺少审核成员。');
  const review = {reviewer, passed, reason};
  await verdict(context, receipt.snapshot, 'review', review);
  return {...receipt, review};
}
