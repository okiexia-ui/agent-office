import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {checkCoordinatorArtifact} from '../scripts/coordinator-checks.mjs';
import {createProjectTaskExecutor} from '../scripts/coordinator-executors.mjs';
import {projectOperation} from '../scripts/pi-documents.mjs';
import {openProjectSessions} from '../scripts/project-sessions.mjs';
import {ensureProjectWorktree, readWorktreeEvidence, recordWorktreeReview} from '../scripts/project-worktrees.mjs';

const exec = promisify(execFile);
async function git(cwd, ...args) {
  const env = {
    PATH: process.env.PATH,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: os.devNull,
    GIT_ALLOW_PROTOCOL: ''
  };
  const {stdout} = await exec('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    env
  });
  return stdout.trimEnd();
}

async function fixture(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-worktrees-')));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const workspaceRoot = path.join(root, '授权目录');
  const projectPath = path.join(workspaceRoot, 'search demo');
  const dir = path.join(root, 'office', 'coordinator');
  await fs.mkdir(dir, {recursive: true});
  await fs.mkdir(projectPath, {recursive: true});
  const sessions = await openProjectSessions({dir: path.join(root, 'office', 'projects'), workspaceRoot});
  t.after(() => sessions.close());
  const validateFolder = folder => sessions.validateFolder(folder);
  await git(projectPath, 'init', '-q');
  await fs.writeFile(path.join(projectPath, 'search.js'), 'export const first = results => results[0].name;\n');
  await fs.writeFile(path.join(projectPath, 'notes'), 'original\n');
  await git(projectPath, 'add', '.');
  await git(projectPath, 'commit', '-qm', 'Base');
  const baseCommit = await git(projectPath, 'rev-parse', 'HEAD');
  const options = {dir, goalId: 'goal-1', taskId: 'fix', ...(await validateFolder(projectPath)), validateFolder};
  const tree = (taskId = 'fix', extra) => ensureProjectWorktree({...options, taskId, ...extra});
  return {dir, root, workspaceRoot, projectPath, baseCommit, options, tree};
}

test('parallel tasks use detached worktrees at one commit and leave the original checkout and index alone', async t => {
  const {projectPath, baseCommit, tree} = await fixture(t);
  await fs.writeFile(path.join(projectPath, 'notes'), 'staged\n');
  await git(projectPath, 'add', 'notes');
  await fs.appendFile(path.join(projectPath, 'notes'), 'unstaged\n');
  await fs.writeFile(path.join(projectPath, 'draft'), 'private');
  const status = () => git(projectPath, 'status', '--porcelain=v1');
  const before = await status();
  const [fix, tests] = await Promise.all([tree(), tree('tests')]);
  assert.notEqual(fix.projectPath, tests.projectPath);
  assert.notEqual(fix.identity, tests.identity);
  for (const item of [fix, tests]) {
    assert.equal(item.baseCommit, baseCommit);
    assert.equal(await git(item.projectPath, 'branch', '--show-current'), '');
    assert.equal(await fs.readFile(path.join(item.projectPath, 'notes'), 'utf8'), 'original\n');
    await assert.rejects(fs.stat(path.join(item.projectPath, 'draft')), {code: 'ENOENT'});
  }
  await Promise.all([fix, tests].map(item => fs.writeFile(path.join(item.projectPath, 'notes'), item.taskId)));
  assert.equal(await fs.readFile(path.join(fix.projectPath, 'notes'), 'utf8'), 'fix');
  assert.equal(await fs.readFile(path.join(tests.projectPath, 'notes'), 'utf8'), 'tests');
  assert.equal(await status(), before);
  assert.equal(await git(projectPath, 'show', ':notes'), 'staged');
  assert.equal(await fs.readFile(path.join(projectPath, 'notes'), 'utf8'), 'staged\nunstaged\n');
  assert.equal(await fs.readFile(path.join(projectPath, 'draft'), 'utf8'), 'private');
  assert.equal(await git(projectPath, 'rev-parse', 'HEAD'), baseCommit);

  await git(projectPath, 'commit', '-qm', 'User advances project');
  assert.deepEqual(await tree(), fix);
  assert.equal(await fs.readFile(path.join(fix.projectPath, 'notes'), 'utf8'), 'fix');
  assert.equal((await tree('another')).baseCommit, baseCommit);
  const next = await tree('fix', {goalId: 'goal-2'});
  assert.notEqual(next.projectPath, fix.projectPath);
  assert.equal(next.baseCommit, await git(projectPath, 'rev-parse', 'HEAD'));
});

function attempt({dir, options}, worktree, attempt = 1) {
  const context = {dir, worktree, attempt};
  const input = {
    dir,
    worktree,
    goalId: worktree.goalId,
    project_path: worktree.projectPath,
    projectPath: worktree.projectPath,
    project_identity: worktree.identity,
    goal: '修复搜索空结果报错',
    limit: 4096,
    member: {id: 'writer', modelKey: 'test-writer'},
    task: {id: worktree.taskId, attempts: attempt, mode: 'project', checks: [{type: 'auto_project_test'}]}
  };
  async function execute(generateProject) {
    const executor = createProjectTaskExecutor({
      validateFolder: options.validateFolder,
      generateProject: (_prompt, {project}) => generateProject(project),
      tempDir: path.join(dir, 'temp')
    });
    const result = await executor.execute(input);
    input.artifact = result.value.trim();
    return result;
  }
  const check = runProjectTest => checkCoordinatorArtifact(input, undefined, undefined, {runProjectTest});
  const read = () => readWorktreeEvidence(context);
  const review = (passed, reason) => recordWorktreeReview({...context, reviewer: 'reviewer', passed, reason});
  return {input, context, execute, check, review, read};
}

const passed = {passed: true, reason: 'npm test 通过', exitCode: 0};
const failed = {passed: false, reason: '回归失败', exitCode: 7};

test('each task and attempt retains its own Git diff, test exit and independent review after restart', async t => {
  const f = await fixture(t);
  const [a, b] = await Promise.all([f.tree(), f.tree('tests')]);
  const fix = attempt(f, a);
  const tests = attempt(f, b);
  assert.equal(await fix.read(), null);
  const [result] = await Promise.all([
    fix.execute(async ({projectPath: root, journal, identity}) => {
      await projectOperation({
        root,
        journal,
        identity,
        operation: 'edit',
        path: 'search.js',
        oldText: '[0].',
        newText: '[0]?.'
      });
      return '空结果返回 undefined';
    }),
    tests.execute(async ({projectPath: root, journal, identity}) => {
      await projectOperation({
        root,
        journal,
        identity,
        operation: 'write',
        path: 'empty.test.js',
        text: 'first([]);\n'
      });
      return '增加空结果回归';
    })
  ]);
  assert.match(result.value, /\+export const first = .*results\[0\]\?\.name/);
  assert.match(tests.input.artifact, /\+first\(\[\]\);/);
  assert.equal(await git(b.projectPath, 'diff', '--cached'), '');
  assert.equal(await git(b.projectPath, 'status', '--porcelain'), '?? empty.test.js');
  fix.input.task.checks.unshift({type: 'file_contains', path: 'search.js', value: '[0]?.'});
  await Promise.all([
    fix.check(async folder => {
      assert.equal(folder, a.projectPath);
      return passed;
    }),
    tests.check(async folder => {
      assert.equal(folder, b.projectPath);
      return failed;
    })
  ]);
  const reviewed = await fix.review(true, '空结果安全');
  assert.equal(reviewed.current, true);
  assert.equal(reviewed.summary, '空结果返回 undefined');
  assert.equal(reviewed.artifact, result.value);
  assert.equal(reviewed.usage, result.usage);
  assert.equal(reviewed.modelKey, result.modelKey);
  assert.deepEqual(reviewed.files, ['search.js']);
  assert.equal(reviewed.checks.exitCode, 0);
  assert.deepEqual(reviewed.review, {reviewer: 'reviewer', passed: true, reason: '空结果安全'});
  assert.deepEqual(await fix.check(() => assert.fail('should use stored verdict')), reviewed.checks);
  await assert.rejects(fix.review(false, '覆盖旧结论'), {confirmation: true});
  const previous = await tests.read();
  assert.equal(previous.checks.exitCode, 7);
  assert.equal(previous.checks.passed, false);
  assert.equal(previous.review, null);
  assert.deepEqual(previous.files, ['empty.test.js']);
  await assert.rejects(tests.review(true, '不应通过'), {confirmation: true});

  const retry = attempt(f, await f.tree('tests'), 2);
  await retry.execute(async ({projectPath}) => {
    await fs.appendFile(path.join(projectPath, 'empty.test.js'), 'first([{}]);\n');
    return '补充字段缺失用例';
  });
  await retry.check(async () => passed);
  await retry.review(false, '需补充断言');
  const reload = async context => {
    const program =
      'import {readWorktreeEvidence} from "./scripts/project-worktrees.mjs";' +
      'console.log(JSON.stringify(await readWorktreeEvidence(JSON.parse(process.argv[1]))));';
    const {stdout} = await exec(process.execPath, ['--input-type=module', '-e', program, JSON.stringify(context)], {
      cwd: new URL('..', import.meta.url)
    });
    return JSON.parse(stdout);
  };
  assert.deepEqual(await reload(fix.context), reviewed);
  assert.deepEqual(await reload(tests.context), {...previous, current: false});
  const latest = await reload(retry.context);
  assert.equal(latest.current, true);
  assert.equal(latest.checks.exitCode, 0);
  assert.equal(latest.review.passed, false);
  assert.equal(latest.review.reason, '需补充断言');
  assert.match(latest.diff, /\+first\(\[\{\}\]\);/);
  assert.doesNotMatch(previous.diff, /\+first\(\[\{\}\]\);/);
});

test('post-write disconnect preserves a partial diff and never authorizes replay or successful checks', async t => {
  const f = await fixture(t);
  const item = attempt(f, await f.tree());
  let calls = 0;
  const disconnect = async ({projectPath}) => {
    calls++;
    await fs.appendFile(path.join(projectPath, 'notes'), 'written once\n');
    throw Error('offline');
  };
  await assert.rejects(item.execute(disconnect), {confirmation: true});
  const receipt = await item.read();
  assert.equal(receipt.artifact, null);
  assert.match(receipt.diff, /\+written once/);
  assert.equal(receipt.checks, null);
  await assert.rejects(item.execute(disconnect), {confirmation: true});
  assert.equal(calls, 1);
  await assert.rejects(
    item.check(() => assert.fail()),
    {confirmation: true}
  );
});

test('mutations during tests invalidate evidence even with exit 0, including after restart', async t => {
  const f = await fixture(t);
  const item = attempt(f, await f.tree());
  await item.execute(async () => '检查已存在实现');
  await assert.rejects(
    item.check(async folder => {
      await fs.writeFile(path.join(folder, 'late'), 'changed during test');
      return passed;
    }),
    {confirmation: true}
  );
  const receipt = await item.read();
  assert.equal(receipt.current, false);
  assert.equal(receipt.checks.passed, false);
  assert.equal(receipt.checks.exitCode, 0);
  await assert.rejects(item.review(true, '同意'), {confirmation: true});
});

test('rejects empty, nested and non-Git folders, unapproved parents and invalid IDs without leaving trees', async t => {
  const f = await fixture(t);
  const {
    workspaceRoot,
    projectPath,
    tree,
    options: {validateFolder}
  } = f;
  const nonGit = path.join(workspaceRoot, 'plain');
  const nested = path.join(projectPath, 'sub');
  await fs.mkdir(nonGit);
  await fs.mkdir(nested);
  await assert.rejects(tree('plain', await validateFolder(nonGit)), /Git/);
  await assert.rejects(tree('nested', await validateFolder(nested)), /Git/);
  await fs.mkdir(path.join(nested, '.git'));
  await assert.rejects(tree('fake', await validateFolder(nested)), /Git/);
  assert.deepEqual((await fs.readdir(projectPath)).sort(), ['.git', 'notes', 'search.js', 'sub']);
  await git(nonGit, 'init', '-q');
  await assert.rejects(tree('empty', await validateFolder(nonGit)), /Git/);
  await assert.rejects(
    tree('root', {
      validateFolder: async folder => {
        assert.equal(folder.startsWith(projectPath), true, '授权范围之外');
        return validateFolder(folder);
      }
    }),
    /授权范围之外/
  );
  await assert.rejects(tree('../other'), /编号/);
  await assert.rejects(tree('valid', {goalId: '../other'}), /编号/);
  await assert.rejects(tree('wrong', {identity: '0:1'}), /替换/);
  assert.deepEqual((await fs.readdir(workspaceRoot)).sort(), ['plain', 'search demo']);
});

test('replacing the project, a worktree or its Git pointer invalidates reuse and evidence', async t => {
  const f = await fixture(t);
  const {projectPath, tree} = f;
  const a = await tree('a');
  const b = await tree('b');
  const item = attempt(f, a);
  await item.execute(async () => '保留原样');
  await fs.rename(a.projectPath, a.projectPath + '-moved');
  await fs.symlink(b.projectPath, a.projectPath);
  await assert.rejects(tree('a'), /替换/);
  await assert.rejects(item.read(), /替换/);
  await fs.unlink(a.projectPath);
  await fs.mkdir(a.projectPath);
  await assert.rejects(tree('a'), /替换/);
  await fs.rmdir(a.projectPath);
  await fs.rename(a.projectPath + '-moved', a.projectPath);
  const marker = path.join(a.projectPath, '.git');
  const saved = await fs.readFile(marker);
  await fs.copyFile(path.join(b.projectPath, '.git'), marker);
  await assert.rejects(tree('a'), /替换/);
  await assert.rejects(item.read(), /替换/);
  await fs.writeFile(marker, saved);
  await fs.rename(projectPath, projectPath + '-moved');
  await fs.mkdir(projectPath);
  await assert.rejects(tree('b'), /替换/);
  await assert.rejects(item.read(), /替换/);
});

test('disallows Git administration redirected to an unauthorized folder', async t => {
  const {root, projectPath, tree} = await fixture(t);
  const outside = path.join(root, 'outside');
  await fs.mkdir(outside);
  const admin = path.join(projectPath, '.git', 'worktrees');
  await fs.symlink(outside, admin);
  await assert.rejects(tree(), /越界/);
  assert.deepEqual(await fs.readdir(outside), []);
  await fs.unlink(admin);
  await fs.rename(path.join(projectPath, '.git'), path.join(outside, '.git'));
  await fs.symlink(path.join(outside, '.git'), path.join(projectPath, '.git'));
  await assert.rejects(tree(), /Git/);
});

test('worktree checkout and diff do not run project hooks or configured filters', async t => {
  const f = await fixture(t);
  const hook = path.join(f.projectPath, '.git', 'hooks', 'post-checkout');
  await fs.writeFile(hook, '#!/bin/sh\necho unsafe > hook-ran\n', {mode: 0o700});
  const a = await f.tree();
  await assert.rejects(fs.stat(path.join(a.projectPath, 'hook-ran')), {code: 'ENOENT'});
  await git(f.projectPath, 'config', 'filter.surprise.clean', 'touch filter-ran');
  await assert.rejects(f.tree('another'), /过滤器/);
});

test('a worktree check must match its artifact, goal, directory and actual numeric exit code', async t => {
  const f = await fixture(t);
  const a = await f.tree();
  const item = attempt(f, a);
  await item.execute(async () => '未改动');
  for (const change of [
    {artifact: 'other'},
    {goalId: 'wrong'},
    {projectPath: f.projectPath},
    {project_path: f.projectPath},
    {project_identity: f.options.identity}
  ]) {
    await assert.rejects(checkCoordinatorArtifact({...item.input, ...change}), {confirmation: true});
  }
  const verdict = await item.check(async () => ({passed: true, reason: '模型声称通过'}));
  assert.equal(verdict.passed, false);
  assert.equal(verdict.exitCode, null);
  assert.equal((await item.read()).checks.passed, false);
});

test('same-length rewrites invalidate an approved attempt and swapped verdicts cannot be reused', async t => {
  const f = await fixture(t);
  const tree = await f.tree();
  const first = attempt(f, tree);
  const file = path.join(tree.projectPath, 'notes');
  await first.execute(async () => '保留现有说明');
  await first.check(async () => passed);
  await first.review(true, '已检查说明');
  const {atime, mtime} = await fs.stat(file);
  await fs.writeFile(file, 'modified\n');
  await fs.utimes(file, atime, mtime);
  const previous = await first.read();
  assert.equal(previous.review.passed, true);
  assert.equal(previous.current, false);
  await assert.rejects(
    first.check(() => assert.fail()),
    {confirmation: true}
  );
  const second = attempt(f, tree, 2);
  await second.execute(async () => '说明已更新');
  await second.check(async () => passed);
  await second.review(false, '说明仍需修改');
  const dir = path.join(f.dir, 'worktrees');
  const names = await fs.readdir(dir);
  const review = n =>
    path.join(
      dir,
      names.find(name => name.endsWith('-' + n + '-review.json'))
    );
  await fs.copyFile(review(1), review(2));
  await assert.rejects(second.read(), /不匹配/);
});

test('a repository already checked out in an authorized linked tree can be used without sharing changes', async t => {
  const f = await fixture(t);
  const original = await f.tree();
  await fs.writeFile(path.join(original.projectPath, 'notes'), 'private draft');
  const linked = await f.tree('linked', {goalId: 'another', ...(await f.options.validateFolder(original.projectPath))});
  assert.equal(linked.baseCommit, f.baseCommit);
  assert.equal(await fs.readFile(path.join(linked.projectPath, 'notes'), 'utf8'), 'original\n');
  const item = attempt(f, linked);
  await item.execute(async () => '基线不包含未提交草稿');
  await fs.unlink(path.join(original.projectPath, '.git'));
  await assert.rejects(item.read(), /Git/);
});

test('a symlink escaping a worktree or a replacement between checks stops further use', async t => {
  const f = await fixture(t);
  const tree = await f.tree();
  const item = attempt(f, tree);
  const escape = path.join(tree.projectPath, 'unsafe');
  await fs.symlink(f.projectPath, escape);
  await assert.rejects(
    item.execute(() => assert.fail()),
    {confirmation: true}
  );
  await fs.unlink(escape);
  const url = 'https://example.org/check';
  item.input.task.checks.unshift({type: 'link', url});
  await item.execute(async () => '已检查 ' + url);
  let calls = 0;
  await assert.rejects(
    checkCoordinatorArtifact(
      item.input,
      async () => {
        await fs.rename(tree.projectPath, tree.projectPath + '-moved');
        await fs.mkdir(tree.projectPath);
      },
      undefined,
      {
        runProjectTest: () => {
          calls++;
          return passed;
        }
      }
    ),
    {confirmation: true}
  );
  assert.equal(calls, 0);
});

test('worktree receipt records the exit code from a stubbed project test runner', async t => {
  const f = await fixture(t);
  const item = attempt(f, await f.tree());
  await item.execute(async ({projectPath}) => {
    await fs.writeFile(path.join(projectPath, 'package.json'), JSON.stringify({scripts: {test: 'test-fixture'}}));
    return '增加测试入口';
  });
  let launched;
  const sessions = await openProjectSessions({
    dir: path.join(f.root, 'office', 'runner'),
    workspaceRoot: f.workspaceRoot,
    unattendedRunner: async () => ({
      sandboxed: true,
      launch({project, onExit}) {
        launched = project;
        onExit(23);
        return {signal() {}};
      }
    })
  });
  t.after(() => sessions.close());
  const result = await item.check((folder, signal) => sessions.runProjectTest(folder, signal));
  assert.equal(launched, item.input.worktree.projectPath);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, 23);
  assert.deepEqual((await item.read()).checks, result);
});

test('a single receipt includes staged, unstaged, deleted and new files without staging them', async t => {
  const f = await fixture(t);
  const tree = await f.tree();
  const item = attempt(f, tree);
  let status, staged;
  const readStatus = () => git(tree.projectPath, 'status', '--porcelain');
  const readStaged = () => git(tree.projectPath, 'diff', '--cached');
  await item.execute(async ({projectPath}) => {
    await fs.writeFile(path.join(projectPath, 'notes'), 'staged\n');
    await git(projectPath, 'add', 'notes');
    await fs.appendFile(path.join(projectPath, 'notes'), 'unstaged\n');
    await fs.unlink(path.join(projectPath, 'search.js'));
    await fs.writeFile(path.join(projectPath, '示例 文件'), 'new\n');
    status = await readStatus();
    staged = await readStaged();
    return '整理说明与示例';
  });
  const receipt = await item.read();
  assert.deepEqual(receipt.files, ['notes', 'search.js', '示例 文件']);
  assert.match(receipt.diff, /\+staged\n\+unstaged/);
  assert.match(receipt.diff, /deleted file mode/);
  assert.match(receipt.diff, /示例 文件/);
  assert.equal(await readStatus(), status);
  assert.equal(await readStaged(), staged);
});

test('ordinary project execution keeps the journal artifact and original check result shape', async t => {
  const f = await fixture(t);
  const item = attempt(f, await f.tree());
  delete item.input.worktree;
  const result = await item.execute(async ({projectPath: root, identity, journal}) => {
    await projectOperation({root, identity, journal, operation: 'write', path: 'new.txt', text: 'plain project'});
    return '普通任务';
  });
  assert.match(result.value, /已验证的文件操作/);
  assert.match(result.value, /\+plain project/);
  assert.equal(await item.read(), null);
  const verdict = await item.check(async () => ({passed: true, reason: '旧版结果'}));
  assert.deepEqual(verdict, {passed: true, reason: '1 项程序检查通过。旧版结果'});
});
