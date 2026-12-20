// Round 4: share the fixtures, never the office, between Chromium and the signed Mac app.
import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline/promises';
import {json} from 'node:stream/consumers';
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';
import {officeRunnerDir} from '../scripts/office-location.mjs';

const run = promisify(execFile);
const checkout = path.resolve(import.meta.dirname, '..');
const read = file => fs.readFile(file, 'utf8');
const save = (file, data) => fs.writeFile(file, JSON.stringify(data, null, 2) + '\n');
export const tenderSource = [
  '第1页 投标截止时间：2027年3月8日 15:00。',
  '第2页 资格要求：须提供有效营业执照。投标文件须附授权委托书。',
  '第3页 补充通知：投标截止时间为2027年3月9日 15:00。',
  '第4页 现有材料：营业执照。未提供授权委托书。'
].join('\n');
export const codeGoal =
  '搜索空结果报错。分别修复 search.mjs 和 preview.mjs，各补一个空结果回归测试。并行提交两套差异供裁决，不合并。';
const models = ['r4-alpha', 'r4-beta', 'r4-gamma'];
const original = 'export function first(rows) {\n  return rows[0].title;\n}\n';
const dirty = '保留这条未提交的修改。\n';

export async function missingFeatures(runtime = checkout) {
  const load = file => import(pathToFileURL(path.join(runtime, file)));
  const {WORKFLOW_TEMPLATES} = await load('public/workflow-templates.js');
  const missing = [];
  for (const id of ['tender', 'parallel-code']) {
    if (!WORKFLOW_TEMPLATES.some(t => t.id === id)) missing.push('B/' + id);
  }
  const trees = path.join(runtime, 'scripts/project-worktrees.mjs');
  if (!(await fs.stat(trees).catch(() => null)) || !(await load('scripts/project-worktrees.mjs')).readWorktreeEvidence)
    missing.push('C/readWorktreeEvidence');
  if (!(await read(path.join(runtime, 'scripts/coordinator-engine.mjs'))).includes('template_id'))
    missing.push('D/template_id');
  return missing;
}

export async function until(label, probe, ms = 30000) {
  const deadline = Date.now() + ms;
  do {
    const value = await probe();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  throw Error('等待超时：' + label);
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

// Only our temporary office and the fixture provider. In particular the welcome
// screen's Pi discovery must never probe a running Ollama or LM Studio service.
function restrictFetch() {
  const send = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input.url || input);
    if (![process.env.R4_PROVIDER, 'http://127.0.0.1:' + process.env.OFFICE_PORT].includes(url.origin))
      throw Error('Round 4 blocked an unrelated endpoint');
    return send(input, {...init, redirect: 'error'});
  };
}

// The team-programming entry uses two CLI processes. No installed CLI or login
// is needed. Perform its write via the real per-turn office_project MCP bridge.
async function teamCli() {
  const {text} = await import('node:stream/consumers');
  const {spawnSync} = await import('node:child_process');
  const print = obj => console.log(JSON.stringify(obj));
  if (process.argv[2] === 'login') return console.log('Logged in (fixture)');
  if (process.argv[2] === 'auth') return print({loggedIn: true});
  const input = await text(process.stdin);
  if (!input.includes('R4-QUEUE')) throw Error('Only the R4-QUEUE fixture is supported');
  if (process.argv.includes('--json-schema')) {
    const {changes} = JSON.parse(input.split('\n').at(-1));
    const pass = changes.some(change => change.path === 'queue.txt' && change.diff.includes('R4-QUEUE'));
    return print({structured_output: {pass, issues: pass ? [] : ['缺少排队写入记录']}});
  }
  if (process.argv.includes('-p')) return print({result: '在队列放行后创建 queue.txt。'});
  const config = process.argv.find(v => v.startsWith('mcp_servers.office='));
  const args = JSON.parse(config.match(/args=(\[.*\]),required/)[1]);
  const messages = [
    {id: 1, method: 'initialize', params: {}},
    {
      id: 2,
      method: 'tools/call',
      params: {name: 'office_project', arguments: {operation: 'write', path: 'queue.txt', text: 'R4-QUEUE\n'}}
    }
  ];
  const result = spawnSync(process.execPath, args, {
    input: messages.map(m => JSON.stringify({jsonrpc: '2.0', ...m}) + '\n').join(''),
    encoding: 'utf8',
    timeout: 10000
  });
  const reply = JSON.parse(result.stdout.trim().split('\n').at(-1));
  if (result.status || reply.id !== 2 || !reply.result || reply.result.isError) throw Error('queue.txt 写入失败');
  print({type: 'item.completed', item: {type: 'agent_message', text: '已写入 queue.txt。'}});
  print({type: 'turn.completed', usage: {input_tokens: 12, output_tokens: 8}});
}

function plan({members, project_path, goal, feedback, previous}) {
  const task = (id, index, title, checks) => ({
    id,
    title,
    agent: members.find(m => m.modelKey === models[index]).id,
    mode: project_path ? 'project' : 'text',
    depends_on: [],
    acceptance_criteria: [title],
    checks,
    max_attempts: 1,
    token_budget: 18000,
    outward: false
  });
  if (!project_path) {
    const bid = task(
      'bid-' + (Number(previous?.[0]?.id.split('-').at(-1) || 0) + 1),
      0,
      '列出出处、冲突、缺件和邮件草稿',
      [{type: 'contains', value: '授权委托书'}]
    );
    if (feedback) bid.acceptance_criteria.push(feedback);
    return {tasks: [bid]};
  }
  const tasks = ['guard', 'fallback'].map((id, index) =>
    task(id, index, '修复 ' + target(id, goal) + ' 空结果并新增 ' + id + '.test.mjs', [
      {type: 'file_contains', path: id + '.test.mjs', value: 'first([])'},
      {type: 'auto_project_test'}
    ])
  );
  return {tasks: goal.includes('R4-PROBE') ? tasks.slice(0, 1) : tasks};
}

function target(id, goal) {
  return id === 'guard' || goal.includes('R4-CONFLICT') ? 'search.mjs' : 'preview.mjs';
}

function projectTools(id, goal) {
  assert.ok(['guard', 'fallback'].includes(id), '计划包含未知项目任务 ' + id);
  const operations = [
    {
      operation: 'edit',
      path: target(id, goal),
      oldText: 'return rows[0].title;',
      newText:
        id === 'guard' ? 'if (!rows.length) return null;\n  return rows[0].title;' : 'return rows[0]?.title ?? null;'
    },
    {
      operation: 'write',
      path: id + '.test.mjs',
      text:
        "import assert from 'node:assert/strict';\nimport {first} from './" +
        target(id, goal) +
        "';\nassert.equal(first([]), null);\n"
    }
  ];
  return {
    tool_calls: operations.map((args, i) => ({
      id: id + '-' + i,
      type: 'function',
      function: {name: 'office_project', arguments: JSON.stringify(args)}
    }))
  };
}

function tenderReply({goal, acceptance_criteria}) {
  // A fixture answer must depend on the submitted source, including the missing item.
  for (const term of ['3月8日', '3月9日', '营业执照', '授权委托书']) assert.ok(goal.includes(term), '缺少原文 ' + term);
  const review = acceptance_criteria.find(line => line.includes('【招标逐项确认】'));
  const confirmed = review && JSON.parse(review.split('\n').at(-1))['投标截止时间'];
  return [
    '## 清单',
    '第1页 2027年3月8日 15:00 与第3页 2027年3月9日 15:00 截止时间冲突。',
    confirmed ? '人工确认：' + confirmed : '两处日期均保留，等待核实。',
    '资格（第2页）要求有效营业执照，第4页列为已有。缺件（第2、4页）为授权委托书。',
    '## 待确认项',
    confirmed ? '请核实授权委托书。' : '请核实截止时间和授权委托书。',
    '## 邮件草稿（未发送）',
    confirmed ? '您好，请补交授权委托书。' : '您好，请确认截止时间并补交授权委托书。'
  ].join('\n');
}

async function providerFixture(dir) {
  const pending = new Map();
  const events = [];
  let hold = false;
  function log(event, id) {
    events.push({at: Date.now(), event, id});
  }
  const server = http.createServer(async (req, res) => {
    try {
      assert.equal(req.url, '/v1/chat/completions');
      const {model, messages, tools} = await json(req);
      assert.ok(models.includes(model));
      const prompt = messages.find(m => m.role === 'user').content;
      const input = JSON.parse(tools ? prompt.split('\n').at(-1) : prompt);
      let message;
      if (input.members) {
        log('plan', model);
        message = {content: JSON.stringify(plan(input))};
      } else if (tools) {
        const id = input.task.id;
        const results = messages.filter(m => m.role === 'tool').map(m => JSON.parse(m.content));
        if (!results.length) {
          log('write-request', id);
          message = projectTools(id, input.goal);
        } else {
          assert.equal(results.length, 2);
          for (const result of results) assert.ok(!result.error, result.error);
          log('written', id);
          if (hold === true || hold === id) {
            assert.ok(!pending.has(id));
            console.log(id + ' 已写入，暂停模拟模型响应。');
            await new Promise(resolve => {
              pending.set(id, {resolve, res});
              res.once('close', resolve);
            });
            pending.delete(id);
            if (res.destroyed) return;
          }
          message = {content: '已修复 ' + target(id, input.goal) + ' 空结果访问，新增 ' + id + '.test.mjs 回归测试。'};
        }
      } else if (input.artifact !== undefined) {
        log('review', model);
        const passed =
          input.program_checks?.passed === true &&
          (input.artifact.includes('授权委托书')
            ? input.artifact.includes('邮件草稿')
            : /(?:search|preview)\.mjs/.test(input.artifact) && input.artifact.includes('first([])'));
        message = {
          content: JSON.stringify({passed, reason: passed ? '已核对本次产出及程序检查。' : '缺少可复核的差异或清单。'})
        };
      } else {
        log('execute', model);
        message = {content: tenderReply(input)};
      }
      res.writeHead(200, {'content-type': 'application/json'});
      res.end(
        JSON.stringify({
          model,
          choices: [{message: {role: 'assistant', ...message}}],
          usage: {prompt_tokens: 120, completion_tokens: 64, total_tokens: 184}
        })
      );
    } catch (error) {
      log('error', error.message);
      res.writeHead(400).end();
    }
  });
  const url = 'http://127.0.0.1:' + (await listen(server));
  return {
    url,
    events,
    pending,
    hold(which = true) {
      hold = which;
    },
    resume(drop = false) {
      hold = false;
      for (const [id, {resolve, res}] of pending) {
        log(drop ? 'disconnect' : 'release', id);
        if (drop) res.destroy();
        resolve();
      }
    },
    async close() {
      this.resume(true);
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      await save(path.join(dir, 'model-events.json'), events);
    }
  };
}

async function dedicatedAccount() {
  const user = os.userInfo();
  // No filesystem access under the account home until an isolated, non-primary
  // console login has been explicitly identified by the operator.
  assert.ok(
    process.platform === 'darwin' &&
      user.uid > 501 &&
      user.username === process.env.R4_TEST_ACCOUNT &&
      user.homedir === '/Users/' + user.username &&
      user.homedir === os.homedir() &&
      (await fs.stat('/dev/console')).uid === user.uid,
    '未就绪：需要在独立测试账号的 GUI 会话中指定 R4_TEST_ACCOUNT，禁止在主人账号运行。'
  );
  const docs = path.join(user.homedir, 'Documents');
  for (const folder of [
    user.homedir,
    docs,
    path.join(user.homedir, 'Library'),
    path.join(user.homedir, 'Library/Application Support')
  ]) {
    assert.equal(await fs.realpath(folder), folder);
    assert.equal((await fs.stat(folder)).uid, user.uid);
  }
  for (const entry of [
    '.agent-office',
    'Library/Application Support/Agent Office',
    'Library/Preferences/local.agentoffice.desktop.plist',
    'Library/WebKit/local.agentoffice.desktop',
    'Library/Mobile Documents/com~apple~CloudDocs/Documents'
  ]) {
    await assert.rejects(
      fs.lstat(path.join(user.homedir, entry)),
      {code: 'ENOENT'},
      '请使用没有旧授权、应用数据或云文稿的测试账号。'
    );
  }
  return user.homedir;
}

async function request(origin, route, body) {
  const response = await fetch(origin + route, {
    method: body ? 'POST' : 'GET',
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
    headers: {'Content-Type': 'application/json', 'X-Agent-Office-Control': '1', Origin: origin},
    body: body && JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok)
    throw Object.assign(Error(route + ' ' + response.status + ' ' + JSON.stringify(data)), {status: response.status});
  return data;
}

// No shell expansion, developer Git config, inherited API keys, .env or real CLI fallbacks.
export async function round4Fixture(runtime = checkout, native = false) {
  const account = native && (await dedicatedAccount());
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-r4-')));
  const home = account || dir;
  const docs = path.join(home, 'Documents');
  if (!native) await fs.mkdir(docs);
  const workspace = await fs.mkdtemp(path.join(docs, 'Round4-'));
  const project = path.join(workspace, 'search');
  const data = path.join(dir, 'data');
  const team = path.join(dir, 'team.mjs');
  const env = {
    PATH: [path.dirname(process.execPath), '/usr/bin', '/bin', '/usr/local/bin', '/opt/homebrew/bin'].join(
      path.delimiter
    ),
    HOME: home,
    TMPDIR: dir,
    LANG: 'en_US.UTF-8',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    OFFICE_HOME: path.join(dir, 'office-home'),
    OFFICE_DATA_DIR: data,
    OFFICE_BACKUP_DIR: path.join(dir, 'backups'),
    OFFICE_WORKSPACE_ROOT: workspace,
    OFFICE_OPEN: '0',
    OFFICE_CLAUDE_BIN: team,
    OFFICE_CODEX_BIN: team,
    ...Object.fromEntries(
      ['PI', 'AGY', 'LLAMA', 'CODEXBAR', 'NPM'].map(name => [
        'OFFICE_' + name + '_BIN',
        path.join(dir, 'disabled-' + name)
      ])
    ),
    NODE_OPTIONS:
      '--import=data:text/javascript;base64,' + Buffer.from('(' + restrictFetch.toString() + ')()').toString('base64')
  };
  await fs.writeFile(team, '#!/usr/bin/env node\nawait (' + teamCli.toString() + ')();\n', {mode: 0o700});
  if (!native) {
    const {dev, ino} = await fs.stat(workspace, {bigint: true});
    await fs.mkdir(path.join(home, '.agent-office'));
    await save(path.join(home, '.agent-office/workspace-location.json'), {
      workspaceRoot: workspace,
      device: String(dev),
      inode: String(ino)
    });
  }
  await fs.writeFile(path.join(workspace, '招标摘录.txt'), tenderSource);
  await fs.writeFile(path.join(workspace, '编程目标.txt'), codeGoal);
  await fs.mkdir(project);
  const git = async (...args) => (await run('git', args, {cwd: project, env})).stdout.trim();
  await git('init', '-q', '--template=', '-b', 'main');
  await save(path.join(project, 'package.json'), {private: true, scripts: {test: 'node --test'}});
  await fs.writeFile(path.join(project, 'search.mjs'), original);
  await fs.writeFile(path.join(project, 'preview.mjs'), original);
  await fs.writeFile(
    path.join(project, 'normal.test.mjs'),
    "import assert from 'node:assert/strict';\nimport {first} from './search.mjs';\nassert.equal(first([{title:'found'}]), 'found');\n"
  );
  await fs.writeFile(path.join(project, 'notes.txt'), '');
  await git('add', '.');
  await git(
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '-qm',
    'Reproduce empty search results'
  );
  const baseCommit = await git('rev-parse', 'HEAD');
  await fs.writeFile(path.join(project, 'notes.txt'), dirty);
  const provider = await providerFixture(dir);
  env.R4_PROVIDER = provider.url;

  let service, window, origin, instanceId;
  const address = path.join(officeRunnerDir(data, data), 'instance.json');
  const api = (route, body) => request(origin, route, body);
  async function replay(id) {
    const {workflows} = JSON.parse(await read(path.join(data, 'coordinator', 'coordinator.json')));
    const saved = workflows.find(g => g.id === id);
    assert.ok(
      saved?.request_id && saved.template_id === 'parallel-code' && saved.project_path === project,
      '只有本轮并行编程任务可重投。'
    );
    const {goal, token_budget, request_id, template_id, project_path} = saved;
    const reply = await api('/api/coordinator/goals', {goal, token_budget, request_id, template_id, project_path});
    assert.equal(reply.goal.id, id);
    assert.equal((await api('/api/coordinator/goals')).goals.length, workflows.length);
    return reply.goal;
  }
  const exited = child => child.exitCode !== null || child.signalCode !== null;
  const launch = (bin, args) => {
    const child = spawn(bin, args, {cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe']});
    child.log = '';
    child.on('error', error => {
      child.log += error.message;
    });
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', chunk => {
        child.log = (child.log + chunk).slice(-4000);
      });
    return child;
  };
  async function start(mode = 'browser') {
    assert.ok(native ? ['cold', 'cli'].includes(mode) : mode === 'browser');
    assert.ok(!service || exited(service));
    assert.ok(!window || exited(window), '请先退出测试窗口。');
    const socket = http.createServer();
    env.OFFICE_PORT = String(await listen(socket));
    await new Promise(resolve => socket.close(resolve));
    origin = 'http://127.0.0.1:' + env.OFFICE_PORT;
    const openWindow = () => launch(path.resolve(runtime, '../../MacOS/OfficeWindow'), []);
    if (mode === 'cold') window = openWindow();
    else {
      const args =
        mode === 'cli' ? ['bin/agent-office.mjs', '--no-open', '--workspace', workspace] : ['scripts/local.mjs'];
      service = launch(process.execPath, [path.join(runtime, args[0]), ...args.slice(1)]);
    }
    const child = mode === 'cold' ? window : service;
    const studio = await until(
      '隔离办公室启动并恢复成员',
      async () => {
        assert.ok(child.pid && !exited(child), child.log);
        const file = await read(address).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!file) return;
        const {id, port} = JSON.parse(file);
        if (id === instanceId || String(port) !== env.OFFICE_PORT) return;
        const info = await api('/api/local/instance');
        assert.equal(info.id, id);
        assert.equal(info.workspaceRoot, workspace);
        const catalog = await api('/api/studio').catch(error => {
          if (error.status !== 503) throw error;
        });
        if (!catalog || catalog.agents.some(a => a.status !== 'running')) return;
        instanceId = id;
        return catalog;
      },
      native ? 180000 : 30000
    );
    const info = await api('/api/local-mode');
    assert.equal(Boolean(info.desktopRuntime), mode === 'cold');
    assert.equal(studio.localAvailable, false);
    if (!studio.agents.length) {
      for (const [i, model] of models.entries()) {
        const name = ['甲组', '乙组', '复核组'][i];
        const {connection} = await api('/api/studio/connections', {
          name,
          baseUrl: provider.url + '/v1',
          model,
          apiKey: 'fixture-only'
        });
        await api('/api/studio/agents', {
          name,
          role: '测试成员',
          instructions: '仅处理本轮样例。',
          connectionId: connection.id
        });
      }
    }
    const {members} = await api('/api/coordinator/goals');
    for (const model of models)
      assert.ok(
        members.some(m => m.modelKey === model),
        model
      );
    if (mode === 'cli') window = openWindow();
    return origin;
  }
  async function stop() {
    // The cold-started service belongs to OfficeWindow. The window stops it on
    // quit. Wait for that exact instance to release its lock before starting CLI.
    if (native && !service && window && exited(window)) {
      await until(
        '测试窗口退出并释放办公室锁',
        async () => {
          try {
            await fs.lstat(path.dirname(address) + '.lock');
            return false;
          } catch (error) {
            if (error.code !== 'ENOENT') throw error;
            return true;
          }
        },
        15000
      );
    }
    if (service && !exited(service)) {
      const closed = once(service, 'close');
      service.kill('SIGTERM');
      const timer = setTimeout(() => service.kill('SIGKILL'), 10000).unref();
      const [code] = await closed;
      clearTimeout(timer);
      assert.equal(code, 0, service.log);
    }
  }
  async function trees() {
    return (await git('worktree', 'list', '--porcelain'))
      .split('\n')
      .filter(l => l.startsWith('worktree '))
      .map(line => line.slice(9))
      .filter(p => p !== project);
  }
  async function unchanged() {
    assert.equal(await git('rev-parse', 'HEAD'), baseCommit);
    assert.equal(await git('status', '--porcelain'), 'M notes.txt');
    assert.equal(await read(path.join(project, 'notes.txt')), dirty);
    assert.equal(await read(path.join(project, 'search.mjs')), original);
    assert.equal(await read(path.join(project, 'preview.mjs')), original);
  }
  async function receipts(goal) {
    const {readWorktreeEvidence} = await import(pathToFileURL(path.join(runtime, 'scripts/project-worktrees.mjs')));
    const result = [];
    for (const task of goal.tasks.filter(t => t.mode === 'project')) {
      if (!task.worktree) continue;
      // The public goal omits directory identity. Recover it from the existing
      // tree and let the evidence reader check it against its registration.
      const {projectPath, baseCommit} = task.worktree;
      assert.equal(path.dirname(projectPath), workspace);
      assert.equal(await fs.realpath(projectPath), projectPath);
      const {dev, ino} = await fs.stat(projectPath, {bigint: true});
      const worktree = {goalId: goal.id, taskId: task.id, projectPath, baseCommit, identity: dev + ':' + ino};
      for (let attempt = 1; attempt <= task.attempts; attempt++) {
        const receipt = await readWorktreeEvidence({dir: path.join(data, 'coordinator'), worktree, attempt});
        result.push(receipt);
      }
    }
    return result;
  }
  return {
    dir,
    workspace,
    project,
    provider,
    replay,
    baseCommit,
    api,
    start,
    stop,
    trees,
    unchanged,
    receipts,
    windowClosed: () => !window || exited(window),
    async snapshot() {
      const goals = (await api('/api/coordinator/goals')).goals;
      const projects = await api('/api/studio/projects');
      const sessions = await Promise.all(
        projects.sessions.map(async s => (await api('/api/studio/projects/' + s.id)).session)
      );
      const file = path.join(dir, 'snapshot-' + Date.now() + '.json');
      const scheduler = await api('/api/local/scheduler');
      const evidence = {};
      for (const goal of goals.filter(g => g.template_id === 'parallel-code')) evidence[goal.id] = await receipts(goal);
      await save(file, {
        origin,
        instanceId,
        desktopRuntime: (await api('/api/local-mode')).desktopRuntime || null,
        baseCommit,
        goals,
        sessions,
        scheduler,
        worktrees: await trees(),
        evidence,
        events: provider.events
      });
      console.log(
        file,
        goals.map(g => [g.id, g.status, ...g.tasks.map(task => [task.id, task.worktree?.projectPath])])
      );
      return goals;
    },
    async close() {
      try {
        await stop();
      } finally {
        await provider.close();
        if (!native) await fs.rm(dir, {recursive: true, force: true});
      }
    }
  };
}

// smoke.mjs and the packaged CLI deliberately use userInfo(), not HOME. Substitute
// only the Node account path in this child tree. Swift never runs in this mode.
async function smoke(app) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-r4-smoke-')));
  const hook = [
    "import os from 'node:os'; import {syncBuiltinESMExports} from 'node:module';",
    'const info=os.userInfo; os.userInfo=(...args)=>({...info(...args),homedir:process.env.R4_HOME}); syncBuiltinESMExports();',
    "for (const bin of ['PI','AGY','LLAMA','CODEXBAR','CODEX','CLAUDE']) process.env['OFFICE_'+bin+'_BIN']=process.env.R4_HOME+'/disabled';"
  ].join('\n');
  try {
    const child = spawn(process.execPath, [path.join(import.meta.dirname, 'smoke.mjs'), app], {
      env: {
        PATH: path.dirname(process.execPath) + ':/usr/bin:/bin',
        HOME: dir,
        TMPDIR: dir,
        R4_HOME: dir,
        NODE_OPTIONS: '--import=data:text/javascript;base64,' + Buffer.from(hook).toString('base64')
      },
      stdio: 'inherit'
    });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, '安装版 smoke 未通过。');
  } finally {
    await fs.rm(dir, {recursive: true, force: true});
  }
}

async function main() {
  const [arg, option, ...rest] = process.argv.slice(2);
  assert.ok(
    arg && !rest.length && [undefined, '--smoke', '--check'].includes(option),
    'node macos/round4.mjs "/临时目录/Agent Office.app" [--smoke|--check]'
  );
  const app = await fs.realpath(arg);
  const tmp = await fs.realpath(os.tmpdir());
  assert.ok(app.startsWith(tmp + '/') && app.endsWith('/Agent Office.app'), '只使用本账号 mktemp -d 下的新包。');
  await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app]);
  if (option === '--smoke') return smoke(app);
  const runtime = path.join(app, 'Contents/Resources/runtime');
  const missing = await missingFeatures(runtime);
  if (missing.length) {
    console.error('安装版未就绪，未开窗：' + missing.join('、'));
    process.exitCode = 2;
    return;
  }
  for (const file of [
    'public/workflow-templates.js',
    'public/coordinator.js',
    'public/tender.js',
    'scripts/project-worktrees.mjs',
    'scripts/coordinator-engine.mjs',
    'scripts/coordinator-runtime.mjs',
    'scripts/coordinator-executors.mjs',
    'scripts/coordinator-checks.mjs',
    'scripts/project-evidence.mjs',
    'scripts/office-scheduler.mjs',
    'scripts/local.mjs'
  ])
    assert.equal(
      (await read(path.join(runtime, file))) === (await read(path.join(checkout, file))),
      true,
      file + ' 与工作区不同，请重新打包。'
    );
  if (option === '--check') return console.log('安装包预检完成，未开窗，未验收。');
  assert.ok(process.stdin.isTTY, '需要交互终端控制模拟连接。');
  const f = await round4Fixture(runtime, true);
  console.log('临时数据和证据', f.dir, '\n仅在选择器中授权', f.workspace, '\n绑定项目', f.project);
  console.log('首次冷启动。请先验证自动测试被拒绝，再退出测试 App 并输入 cli。');
  const terminal = createInterface({input: process.stdin, output: process.stdout});
  try {
    console.log(await f.start('cold'));
    for (;;) {
      const command = (
        await terminal.question('snapshot | cli | hold | hold guard | release | drop | replay <ID> | quit > ')
      ).trim();
      if (command === 'snapshot') {
        await f.snapshot();
        await f.unchanged();
        console.log('工作树', await f.trees(), '暂停中的写入', Array.from(f.provider.pending.keys()));
      } else if (command.startsWith('replay ')) {
        const goal = await f.replay(command.slice(7).trim());
        console.log('重投返回', goal.id, goal.status);
      } else if (command === 'hold') f.provider.hold();
      else if (command === 'hold guard') f.provider.hold('guard');
      else if (command === 'release') f.provider.resume();
      else if (command === 'drop') {
        if (!f.provider.pending.size) console.log('没有已写入的挂起响应，未断线。');
        else f.provider.resume(true);
      } else if (command === 'cli' || command === 'quit') {
        if (!f.windowClosed()) {
          console.log('请先在测试窗口按 ⌘Q 退出。');
          continue;
        }
        await f.stop();
        if (command === 'quit') break;
        console.log('包内 CLI 已启动，请在复用它的窗口验证任务。', await f.start('cli'));
      }
    }
  } finally {
    terminal.close();
    await f.close();
    console.log('已保留临时样例和回执，须人工核对原生截图及交付件。');
  }
}

if (import.meta.main) await main();
