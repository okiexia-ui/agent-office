import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openCoordinator} from '../scripts/coordinator-engine.mjs';
import {createMcpTaskExecutor, createProjectTaskExecutor} from '../scripts/coordinator-executors.mjs';
import {createCoordinatorRuntime} from '../scripts/coordinator-runtime.mjs';
import {createLocalEventBus} from '../scripts/local-events.mjs';
import {createProjectChecks} from '../scripts/project-checks.mjs';
import {openProjectSessions} from '../scripts/project-sessions.mjs';
import {generateApiProject} from '../scripts/studio-provider.mjs';
import {callTool} from '../worker/index.js';
import {MemoryBucket} from './memory-bucket.mjs';

async function makeWorkspace(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-coord-exec-')));
  t.after(() => fs.rm(base, {recursive: true, force: true}));
  const workspace = path.join(base, 'workspace');
  const project = path.join(workspace, 'demo-app');
  const officeDir = path.join(base, 'office');
  const sessionsDir = path.join(officeDir, 'projects');
  const tempDir = path.join(officeDir, 'coord-tmp');
  await fs.mkdir(project, {recursive: true});
  return {base, workspace, project, officeDir, sessionsDir, tempDir};
}

test('project-checks runDirect handles missing script, pass/fail, concurrency, abort, and close', async t => {
  const {project} = await makeWorkspace(t);
  const checks = createProjectChecks({timeout: 15000});
  t.after(() => checks.close());

  // Missing package.json / test script
  const missing = await checks.runDirect(project);
  assert.equal(missing.passed, false);
  assert.match(missing.reason, /没有可运行的 test 脚本/);

  // Passing npm test
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({scripts: {test: 'node test.cjs'}}));
  await fs.writeFile(path.join(project, 'test.cjs'), 'console.log("all ok");');
  const ok = await checks.runDirect(project);
  assert.equal(ok.passed, true);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.status, 'passed');
  assert.match(ok.output, /all ok/);
  assert.match(ok.reason, /0/);

  // Failing npm test with long noisy output -> reason bounded <= 600 chars
  await fs.writeFile(
    path.join(project, 'test.cjs'),
    'console.error("E".repeat(900) + "\\nASSERT_FAILED_LINE"); process.exitCode = 2;'
  );
  const failed = await checks.runDirect(project);
  assert.equal(failed.passed, false);
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.status, 'failed');
  assert.ok(failed.reason.length <= 600);
  assert.match(failed.reason, /退出码 2/);

  // Concurrent run blocked + abort stops subprocess cleanly and releases directory
  await fs.writeFile(path.join(project, 'test.cjs'), 'setInterval(() => {}, 1000);');
  const ac = new AbortController();
  const runningPromise = checks.runDirect(project, ac.signal);
  // Wait briefly until runDirect has started the process
  for (let i = 0; i < 40 && !checks.isRunning(project); i++) await delay(20);
  assert.equal(checks.isRunning(project), true);
  const busy = await checks.runDirect(project);
  assert.equal(busy.passed, false);
  assert.match(busy.reason, /已有测试正在运行/);
  ac.abort();
  const stopped = await runningPromise;
  assert.equal(stopped.passed, false);
  assert.equal(stopped.status, 'stopped');
  assert.equal(checks.isRunning(project), false);

  await checks.close();
  const afterClose = await checks.runDirect(project);
  assert.equal(afterClose.passed, false);
  assert.equal(afterClose.status, 'stopped');
});

test('project-sessions validateFolder enforces workspace boundary and runProjectTest checks busy state', async t => {
  const {base, workspace, project, sessionsDir} = await makeWorkspace(t);
  const outside = path.join(base, 'outside');
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(workspace, 'escape-link'));
  await fs.writeFile(
    path.join(project, 'package.json'),
    JSON.stringify({scripts: {test: 'node -e "process.exit(0)"'}})
  );

  const started = Promise.withResolvers();
  const sessions = await openProjectSessions({
    dir: sessionsDir,
    workspaceRoot: workspace,
    localAvailable: () => true,
    generate: async (_prompt, {signal}) => {
      started.resolve();
      await delay(10000, undefined, {signal});
      return 'done';
    }
  });
  t.after(() => sessions.close());

  const valid = await sessions.validateFolder(project);
  assert.equal(valid.projectPath, project);
  assert.match(valid.identity, /^\d+:\d+$/);

  await assert.rejects(sessions.validateFolder(outside), err => err.status === 403);
  await assert.rejects(sessions.validateFolder(path.join(workspace, 'escape-link')), err => err.status === 403);
  await assert.rejects(sessions.validateFolder('relative/path'), err => err.status === 400);

  const passed = await sessions.runProjectTest(project);
  assert.equal(passed.passed, true);
  assert.equal(passed.exitCode, 0);

  const outsideTest = await sessions.runProjectTest(outside);
  assert.equal(outsideTest.passed, false);

  // Start a live project session turn on the same project -> runProjectTest must refuse while busy
  const createRes = await sessions.fetch(
    new Request('http://127.0.0.1/api/studio/projects', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({projectPath: project})
    })
  );
  const {session} = await createRes.json();
  const sendRes = await sessions.fetch(
    new Request(`http://127.0.0.1/api/studio/projects/${session.id}/messages`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({content: 'hold project busy', requestId: 'busy-turn'})
    })
  );
  assert.equal(sendRes.status, 202);
  await started.promise;

  const blocked = await sessions.runProjectTest(project);
  assert.equal(blocked.passed, false);
  assert.match(blocked.reason, /正在运行/);

  await sessions.stopAgent('pi-local');
});

test('project executor edits a real project via mock API tool-calling model, produces bounded diff artifact, rejects TOCTOU swap, and integrates with auto_project_test', async t => {
  const {workspace, project, sessionsDir, tempDir} = await makeWorkspace(t);
  await fs.writeFile(
    path.join(project, 'package.json'),
    JSON.stringify({name: 'demo-app', scripts: {test: 'node test.cjs'}})
  );
  await fs.writeFile(path.join(project, 'index.js'), 'export function add(a, b) {\n  return a - b;\n}\n');
  await fs.writeFile(
    path.join(project, 'test.cjs'),
    'const fs = require("node:fs");\nconst src = fs.readFileSync("index.js", "utf8");\nif (!src.includes("return a + b;")) { console.error("expected add"); process.exit(1); }\nconsole.log("add test passed");\n'
  );

  const sessions = await openProjectSessions({
    dir: sessionsDir,
    workspaceRoot: workspace,
    localAvailable: () => false
  });
  t.after(() => sessions.close());

  const folder = await sessions.validateFolder(project);
  const recorded = [];
  let round = 0;
  const mockSend = async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.deepEqual(
      body.tools.map(tool => tool.function.name),
      ['office_project']
    );
    round++;
    if (round === 1) {
      return Response.json({
        usage: {prompt_tokens: 120, completion_tokens: 30, total_tokens: 150},
        choices: [
          {
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call_read',
                  type: 'function',
                  function: {name: 'office_project', arguments: JSON.stringify({operation: 'read', path: 'index.js'})}
                }
              ]
            }
          }
        ]
      });
    }
    if (round === 2) {
      return Response.json({
        usage: {prompt_tokens: 200, completion_tokens: 50, total_tokens: 250},
        choices: [
          {
            message: {
              role: 'assistant',
              tool_calls: [
                {
                  id: 'call_edit',
                  type: 'function',
                  function: {
                    name: 'office_project',
                    arguments: JSON.stringify({
                      operation: 'edit',
                      path: 'index.js',
                      oldText: 'return a - b;',
                      newText: 'return a + b;'
                    })
                  }
                },
                {
                  id: 'call_write',
                  type: 'function',
                  function: {
                    name: 'office_project',
                    arguments: JSON.stringify({
                      operation: 'write',
                      path: 'NOTES.md',
                      text: 'Fixed add() implementation.\n'
                    })
                  }
                }
              ]
            }
          }
        ]
      });
    }
    return Response.json({
      usage: {prompt_tokens: 150, completion_tokens: 40, total_tokens: 190},
      choices: [
        {
          message: {
            role: 'assistant',
            content: '<think>verifying changes</think>\n已修复 index.js 中的 add 函数并新增 NOTES.md。'
          }
        }
      ]
    });
  };

  const executor = createProjectTaskExecutor({
    validateFolder: raw => sessions.validateFolder(raw),
    tempDir,
    generateProject: (prompt, {signal, project: proj, instructions, connection, onUsage}) =>
      generateApiProject(connection, prompt, {signal, project: proj, instructions, send: mockSend, onUsage})
  });

  const apiConnection = {baseUrl: 'https://model.example/v1', model: 'coder-1', apiKey: 'secret-token'};
  const runtime = createCoordinatorRuntime({
    profiles: async () => [
      {
        id: 'coder',
        name: 'Coder',
        role: 'Engineer',
        connectionId: 'api-1',
        connection: apiConnection,
        status: 'running'
      }
    ],
    localModel: () => null,
    recordUsage: (id, usage) => recorded.push({id, ...usage}),
    runProjectTest: (projectPath, signal) => sessions.runProjectTest(projectPath, signal),
    executeProject: executor.execute
  });

  const [coder] = await runtime.members();
  const task = {
    id: 'fix-add',
    title: 'Fix add()',
    mode: 'project',
    acceptance_criteria: ['Fix add() to return a + b', 'Add NOTES.md'],
    checks: [
      {type: 'file_exists', path: 'NOTES.md'},
      {type: 'file_contains', path: 'index.js', value: 'return a + b;'},
      {type: 'auto_project_test'}
    ]
  };

  const result = await runtime.execute({
    goal: 'Fix math bug in demo-app',
    task,
    member: coder,
    dependencies: [{id: 'plan', title: 'Spec', artifact: 'Use + instead of -'}],
    feedback: '',
    limit: 5000,
    project_path: folder.projectPath,
    project_identity: folder.identity
  });

  assert.equal(result.modelKey, 'coder-1');
  assert.equal(result.usage, 590);
  assert.equal(recorded.length, 3);
  assert.ok(result.value.length < 90000);
  assert.doesNotMatch(result.value, /<think>/);
  assert.match(result.value, /已修复 index\.js 中的 add 函数/);
  assert.match(result.value, /`index\.js`/);
  assert.match(result.value, /`NOTES\.md`/);
  assert.match(result.value, /- {2}return a - b;/);
  assert.match(result.value, /\+ {2}return a \+ b;/);
  assert.match(result.value, /read `index\.js`/);

  // Temp journal directory was cleaned up
  assert.deepEqual(await fs.readdir(tempDir), []);

  // Verify programmatic checks including auto_project_test pass
  const passedCheck = await runtime.check({
    task,
    artifact: result.value,
    projectPath: folder.projectPath
  });
  assert.equal(passedCheck.passed, true);
  assert.match(passedCheck.reason, /通过/);

  // Break the file and verify auto_project_test fails cleanly
  await fs.writeFile(path.join(project, 'index.js'), 'export function add(a, b) {\n  return a - b;\n}\n');
  const failedCheck = await runtime.check({
    task: {checks: [{type: 'auto_project_test'}]},
    artifact: result.value,
    projectPath: folder.projectPath
  });
  assert.equal(failedCheck.passed, false);
  assert.match(failedCheck.reason, /退出码 1/);

  // Unmetered generator (like local Pi) estimates usage conservatively within limit
  const unmeteredExecutor = createProjectTaskExecutor({
    validateFolder: raw => sessions.validateFolder(raw),
    tempDir,
    generateProject: async () => 'Checked files without edits.'
  });
  const estimated = await unmeteredExecutor.execute({
    goal: 'Inspect project',
    task: {id: 'inspect', title: 'Inspect', acceptance_criteria: ['Summarize'], checks: []},
    member: {id: 'pi', name: 'Pi', modelKey: 'local-9b'},
    limit: 500,
    project_path: folder.projectPath,
    project_identity: folder.identity
  });
  assert.ok(Number.isSafeInteger(estimated.usage) && estimated.usage >= 1 && estimated.usage <= 500);
  assert.match(estimated.value, /本轮未修改项目文件/);

  // Folder-swap TOCTOU must reject BEFORE invoking generator
  let invokedAfterSwap = false;
  const guardedExecutor = createProjectTaskExecutor({
    validateFolder: raw => sessions.validateFolder(raw),
    tempDir,
    generateProject: async () => {
      invokedAfterSwap = true;
      return 'should never run';
    }
  });
  await fs.rename(project, project + '-replaced');
  await fs.mkdir(project);
  await assert.rejects(
    guardedExecutor.execute({
      goal: 'Edit after swap',
      task,
      member: coder,
      limit: 5000,
      project_path: folder.projectPath,
      project_identity: folder.identity
    }),
    err => err.usage === 0 && /被替换|移动/.test(err.message)
  );
  assert.equal(invokedAfterSwap, false);
});

test('MCP executor dispatches office tasks, wakes on completion with linked visuals, and handles failure/abort/timeout', async t => {
  const bucket = new MemoryBucket();
  const env = {BUCKET: bucket, OFFICE_LOCAL: true, PI_OFFICE: true};
  const eventBus = createLocalEventBus();
  t.after(() => eventBus.close());

  const officeCall = async (tool, args) => {
    const res = await callTool(tool, args, env);
    if (tool !== 'office_list_tasks' && tool !== 'office_get_state' && tool !== 'office_list_visuals') {
      eventBus.publish('office.changed', {path: '/mcp', at: Date.now()});
    }
    return res;
  };
  await officeCall('office_register_agent', {agent_id: 'hermes', name: 'Hermes', role: '研究员', model: 'Hermes'});

  const mcpExecutor = createMcpTaskExecutor({
    officeCall,
    subscribeWake: cb =>
      eventBus.subscribe(evt => {
        if (evt.type === 'office.changed') cb();
      }),
    pollMs: 5000,
    timeoutMs: 10000
  });
  const member = {id: 'hermes', name: 'Hermes', modelKey: 'external:hermes', kind: 'external'};

  // 1. Happy path: immediate wake via subscribeWake + linked visual appended
  const execPromise = mcpExecutor.execute({
    goal: '调研市场数据',
    task: {id: 'research', title: '竞品调研', acceptance_criteria: ['输出结构化结论']},
    member,
    dependencies: [{id: 'brief', title: '背景', artifact: '重点关注 Q4 增长'}],
    feedback: '补充数据来源',
    limit: 2000,
    project_path: '/tmp/workspace/demo',
    operationId: 'op-mcp-success-1'
  });

  // Wait for task creation then act as external MCP agent
  let claimed;
  for (let i = 0; i < 40 && !claimed; i++) {
    const res = await officeCall('office_claim_task', {agent_id: 'hermes'});
    claimed = res.task;
    if (!claimed) await delay(10);
  }
  assert.ok(claimed);
  assert.equal(claimed.title, '竞品调研');
  assert.ok(claimed.description.length <= 400);
  assert.match(claimed.description, /目录:/);
  assert.match(claimed.description, /修改:/);
  assert.match(claimed.description, /验收:/);

  await officeCall('office_publish_visual', {
    agent_id: 'hermes',
    request_id: 'vis-1',
    task_id: claimed.id,
    title: 'Q4 竞品对比表',
    summary: '涵盖 3 家核心厂商',
    kind: 'document',
    content: '# Comparison'
  });
  await officeCall('office_update_task', {
    agent_id: 'hermes',
    task_id: claimed.id,
    status: 'done',
    result: '调研完成：核心增长来自本地协作能力。'
  });

  const doneResult = await execPromise;
  assert.equal(doneResult.usage, 1);
  assert.equal(doneResult.modelKey, 'external:hermes');
  assert.match(doneResult.value, /核心增长来自本地协作能力/);
  assert.match(doneResult.value, /Q4 竞品对比表/);
  assert.match(doneResult.value, /涵盖 3 家核心厂商/);

  // 2. External failure propagates descriptive error with result
  const failPromise = mcpExecutor.execute({
    goal: 'g',
    task: {id: 'fail-node', title: '外部失败任务', acceptance_criteria: ['ok']},
    member,
    limit: 2000,
    operationId: 'op-mcp-fail-1'
  });
  let failClaim;
  for (let i = 0; i < 40 && !failClaim; i++) {
    failClaim = (await officeCall('office_claim_task', {agent_id: 'hermes'})).task;
    if (!failClaim) await delay(10);
  }
  await officeCall('office_update_task', {
    agent_id: 'hermes',
    task_id: failClaim.id,
    status: 'failed',
    result: '上游接口返回 503'
  });
  await assert.rejects(failPromise, err => err.usage === 1 && /上游接口返回 503/.test(err.message));

  // 3. Abort pauses the active external task cleanly
  const abortController = new AbortController();
  const abortPromise = mcpExecutor.execute({
    goal: 'g',
    task: {id: 'abort-node', title: '可取消任务', acceptance_criteria: ['ok']},
    member,
    limit: 2000,
    operationId: 'op-mcp-abort-1',
    signal: abortController.signal
  });
  let abortClaim;
  for (let i = 0; i < 40 && !abortClaim; i++) {
    abortClaim = (await officeCall('office_claim_task', {agent_id: 'hermes'})).task;
    if (!abortClaim) await delay(10);
  }
  assert.ok(abortClaim);
  abortController.abort();
  await assert.rejects(abortPromise, err => err.usage === 1 && /取消/.test(err.message));
  const afterAbort = (await officeCall('office_list_tasks', {agent_id: 'hermes'})).tasks.find(
    row => row.id === abortClaim.id
  );
  assert.equal(afterAbort.status, 'paused');

  // 4. Timeout pauses the queued external task cleanly without hanging timers
  const shortTimeoutExecutor = createMcpTaskExecutor({
    officeCall,
    pollMs: 25,
    timeoutMs: 60
  });
  await assert.rejects(
    shortTimeoutExecutor.execute({
      goal: 'g',
      task: {id: 'timeout-node', title: '超时任务', acceptance_criteria: ['ok']},
      member,
      limit: 2000,
      operationId: 'op-mcp-timeout-1'
    }),
    err => err.usage === 1 && /超时/.test(err.message)
  );
  const afterTimeout = (await officeCall('office_list_tasks', {agent_id: 'hermes'})).tasks.find(
    row => row.requestId === 'op-mcp-timeout-1'
  );
  assert.equal(afterTimeout.status, 'paused');

  // 5. Reviewing status with non-empty result succeeds; blocked/empty-result fail cleanly
  const revPromise = mcpExecutor.execute({
    goal: 'g',
    task: {id: 'rev-node', title: '提交验收', acceptance_criteria: ['ok']},
    member,
    limit: 2000,
    operationId: 'op-mcp-reviewing-1'
  });
  let revClaim;
  for (let i = 0; i < 40 && !revClaim; i++) {
    revClaim = (await officeCall('office_claim_task', {agent_id: 'hermes'})).task;
    if (!revClaim) await delay(10);
  }
  await officeCall('office_update_task', {
    agent_id: 'hermes',
    task_id: revClaim.id,
    status: 'reviewing',
    result: '已提交待独立验收的调研摘要。'
  });
  const revResult = await revPromise;
  assert.equal(revResult.value, '已提交待独立验收的调研摘要。');
  assert.equal(revResult.usage, 1);

  const blockedPromise = mcpExecutor.execute({
    goal: 'g',
    task: {id: 'blk-node', title: '受阻任务', acceptance_criteria: ['ok']},
    member,
    limit: 2000,
    operationId: 'op-mcp-blocked-1'
  });
  let blkClaim;
  for (let i = 0; i < 40 && !blkClaim; i++) {
    blkClaim = (await officeCall('office_claim_task', {agent_id: 'hermes'})).task;
    if (!blkClaim) await delay(10);
  }
  await officeCall('office_update_task', {
    agent_id: 'hermes',
    task_id: blkClaim.id,
    status: 'blocked',
    result: '缺少外部凭据'
  });
  await assert.rejects(blockedPromise, err => err.usage === 1 && /缺少外部凭据/.test(err.message));
});

test('full coordinator engine + runtime + project executor + auto_project_test delivery loop', async t => {
  const {workspace, project, officeDir, sessionsDir, tempDir} = await makeWorkspace(t);
  await fs.writeFile(
    path.join(project, 'package.json'),
    JSON.stringify({name: 'e2e-app', scripts: {test: 'node check.cjs'}})
  );
  await fs.writeFile(path.join(project, 'greet.js'), 'export const greeting = "old";\n');
  await fs.writeFile(
    path.join(project, 'check.cjs'),
    'const fs = require("node:fs"); if (!fs.readFileSync("greet.js", "utf8").includes("hello coordinator")) process.exit(1); console.log("ok");\n'
  );

  const sessions = await openProjectSessions({dir: sessionsDir, workspaceRoot: workspace, localAvailable: () => false});
  t.after(() => sessions.close());

  const coderConn = {baseUrl: 'https://coder.example/v1', model: 'gpt-coder', apiKey: 'k1'};
  const reviewerConn = {baseUrl: 'https://reviewer.example/v1', model: 'claude-reviewer', apiKey: 'k2'};
  let coderToolStep = 0;
  const mockApiSend = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.tools) {
      coderToolStep++;
      if (coderToolStep === 1) {
        return Response.json({
          usage: {prompt_tokens: 100, completion_tokens: 30, total_tokens: 130},
          choices: [
            {
              message: {
                role: 'assistant',
                tool_calls: [
                  {
                    id: 'tc_1',
                    type: 'function',
                    function: {
                      name: 'office_project',
                      arguments: JSON.stringify({
                        operation: 'edit',
                        path: 'greet.js',
                        oldText: '"old"',
                        newText: '"hello coordinator"'
                      })
                    }
                  }
                ]
              }
            }
          ]
        });
      }
      return Response.json({
        usage: {prompt_tokens: 110, completion_tokens: 25, total_tokens: 135},
        choices: [{message: {role: 'assistant', content: '已更新 greet.js 中的问候语。'}}]
      });
    }
    const sys = body.messages[0].content;
    if (sys.includes('in-house Coordinator')) {
      return Response.json({
        model: body.model,
        usage: {prompt_tokens: 100, completion_tokens: 80, total_tokens: 180},
        choices: [
          {
            message: {
              content: JSON.stringify({
                tasks: [
                  {
                    id: 'update-greet',
                    title: '更新问候语',
                    agent: 'coder',
                    mode: 'project',
                    depends_on: [],
                    acceptance_criteria: ['将 greet.js 中的 old 替换为 hello coordinator'],
                    max_attempts: 2,
                    token_budget: 8000,
                    checks: [
                      {type: 'file_exists', path: 'greet.js'},
                      {type: 'file_contains', path: 'greet.js', value: 'hello coordinator'},
                      {type: 'auto_project_test'}
                    ]
                  }
                ]
              })
            }
          }
        ]
      });
    }
    return Response.json({
      model: body.model,
      usage: {prompt_tokens: 90, completion_tokens: 30, total_tokens: 120},
      choices: [{message: {content: JSON.stringify({passed: true, reason: 'Diff 与 npm test 均验证通过。'})}}]
    });
  };

  const projectExecutor = createProjectTaskExecutor({
    validateFolder: raw => sessions.validateFolder(raw),
    tempDir,
    generateProject: (prompt, {signal, project: proj, instructions, connection, onUsage}) =>
      generateApiProject(connection, prompt, {signal, project: proj, instructions, send: mockApiSend, onUsage})
  });

  const runtime = createCoordinatorRuntime({
    profiles: async () => [
      {id: 'coder', name: 'Coder', role: 'Dev', connectionId: 'c1', connection: coderConn, status: 'running'},
      {id: 'reviewer', name: 'Reviewer', role: 'QA', connectionId: 'c2', connection: reviewerConn, status: 'running'}
    ],
    localModel: () => null,
    executeProject: projectExecutor.execute,
    runProjectTest: (projectPath, signal) => sessions.runProjectTest(projectPath, signal),
    send: mockApiSend
  });

  const engine = await openCoordinator({
    dir: path.join(officeDir, 'coordinator'),
    ...runtime,
    validateProjectPath: raw => sessions.validateFolder(raw)
  });
  t.after(() => engine.close());

  const created = await engine.create({
    goal: '更新 greet.js 并通过测试',
    token_budget: 20000,
    request_id: 'req-e2e-proj',
    project_path: project
  });
  assert.equal(created.project_path, project);

  await engine.tick();
  let [goal] = await engine.list();
  assert.equal(goal.status, 'awaiting_approval');
  assert.equal(goal.tasks[0].mode, 'project');

  await engine.act(goal.id, {action: 'approve', plan_version: goal.plan_version, revision: goal.revision});
  await engine.tick();

  [goal] = await engine.list();
  assert.equal(goal.status, 'awaiting_acceptance');
  assert.equal(goal.tasks[0].status, 'succeeded');
  assert.equal(goal.tasks[0].check_result.passed, true);
  assert.match(goal.tasks[0].artifact, /已更新 greet\.js/);
  assert.match(goal.tasks[0].artifact, /\+export const greeting = "hello coordinator";/);
  assert.equal(
    await fs.readFile(path.join(project, 'greet.js'), 'utf8'),
    'export const greeting = "hello coordinator";\n'
  );
});
