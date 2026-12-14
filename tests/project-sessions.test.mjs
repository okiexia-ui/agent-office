import {strict as assert} from 'node:assert';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {openProjectSessions} from '../scripts/project-sessions.mjs';
import {projectOperation} from '../scripts/pi-documents.mjs';

async function temp(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-project-test-')));
  t.after(() => fs.rm(base, {recursive: true, force: true}));
  const root = path.join(base, 'project with spaces');
  await fs.mkdir(root);
  return {base, root, dir: path.join(base, 'office', 'projects')};
}
const request = (api, route, method = 'GET', value, headers = {}) =>
  api.fetch(
    new Request('http://127.0.0.1/api/studio/projects' + route, {
      method,
      headers: {'Content-Type': 'application/json', ...headers},
      ...(value !== undefined && {body: JSON.stringify(value)})
    })
  );
async function idle(api, id, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const {session} = await (await request(api, '/' + id)).json();
    if (session.status === 'idle') return session;
    await delay(20);
  }
  throw new Error('Timed out waiting for Pi.');
}

test('engine selection is explicit, idempotent and independent of local Pi availability', async t => {
  const {root, dir} = await temp(t);
  const options = {dir, workspaceRoot: root, localAvailable: () => false};
  const disabled = await openProjectSessions(options);
  assert.equal((await request(disabled, '', 'POST', {engine: 'codex'})).status, 503);
  await disabled.close();
  const api = await openProjectSessions({
    ...options,
    codexAvailable: true,
    resolveMember: id => ({id, kind: 'external', name: 'Editor', enabled: true, available: false}),
    generate: async (_prompt, {member}) => member.kind
  });
  t.after(() => api.close());
  assert.equal((await request(api, '', 'POST', {engine: '/bin/sh'})).status, 400);
  assert.equal((await request(api, '', 'POST', {autoTest: 'false'})).status, 400);
  assert.equal((await request(api, '', 'POST', {autoTest: true})).status, 400);
  const form = {engine: 'codex', requestId: 'code'};
  const {session} = await (await request(api, '', 'POST', form)).json();
  assert.equal((await request(api, '', 'POST', {...form, engine: 'member'})).status, 409);
  assert.equal((await request(api, '', 'POST', {...form, autoTest: true})).status, 409);
  assert.equal(
    (await request(api, '/' + session.id + '/messages', 'POST', {content: 'review', requestId: 'r'})).status,
    202
  );
  const done = await idle(api, session.id);
  assert.equal(done.turns[0].reply, 'codex');
  assert.equal(done.autoTest, false);
  assert.equal(done.turns[0].checks, undefined);
});

test('an opted-in coding turn stops after two unsuccessful repairs and records every test', async t => {
  const {root, dir} = await temp(t);
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({scripts: {test: 'node fail.cjs'}}));
  await fs.writeFile(path.join(root, 'fail.cjs'), "console.error('failure-sentinel'); process.exitCode = 1;");
  const prompts = [];
  const api = await openProjectSessions({
    dir,
    workspaceRoot: root,
    localAvailable: () => true,
    generate: async prompt => {
      prompts.push(prompt);
      return 'attempt ' + prompts.length;
    }
  });
  t.after(() => api.close());
  const {session} = await (await request(api, '', 'POST', {autoTest: true})).json();
  const route = '/' + session.id + '/messages';
  const message = {content: '修复检查', requestId: 'fix'};
  await request(api, route, 'POST', message);
  // This case spawns three real npm test processes and can take longer under a parallel suite.
  const turn = (await idle(api, session.id, 30000)).turns[0];
  assert.equal(turn.status, 'failed');
  assert.match(turn.error, /两次修复/);
  assert.deepEqual(
    turn.checks.map(c => c.status),
    ['failed', 'failed', 'failed']
  );
  assert.equal(prompts.length, 3);
  assert.match(prompts[1], /failure-sentinel/);
  assert.match(prompts[2], /attempt 2/);
  assert.equal((await request(api, route, 'POST', message)).status, 200);
  assert.equal(prompts.length, 3);
});

test('stop cancels an in-flight automatic test without starting a repair', async t => {
  const {root, dir} = await temp(t);
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({scripts: {test: 'node wait.cjs'}}));
  await fs.writeFile(
    path.join(root, 'wait.cjs'),
    "require('fs').writeFileSync('started', '1'); setTimeout(() => {}, 30000);"
  );
  let calls = 0;
  const api = await openProjectSessions({
    dir,
    workspaceRoot: root,
    localAvailable: () => true,
    generate: async () => 'attempt ' + ++calls
  });
  t.after(() => api.close());
  const {session} = await (await request(api, '', 'POST', {autoTest: true})).json();
  const route = '/' + session.id;
  await request(api, route + '/messages', 'POST', {requestId: 'go', content: 'test'});
  for (let i = 0; i < 300 && !(await fs.stat(path.join(root, 'started')).catch(() => null)); i++) await delay(20);
  assert.equal(await fs.readFile(path.join(root, 'started'), 'utf8'), '1');
  const stopped = (await (await request(api, route + '/stop', 'POST', {})).json()).session.turns[0];
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.checks[0].status, 'stopped');
  assert.equal(calls, 1);
});

test('new and restored project sessions stay in the selected workspace', async t => {
  const {base, root, dir} = await temp(t);
  const sibling = path.join(base, 'other workspace');
  await fs.mkdir(sibling);
  const options = {dir, localAvailable: () => false};
  const previous = await openProjectSessions({...options, workspaceRoot: sibling});
  const created = await request(previous, '', 'POST', {projectPath: sibling});
  assert.equal(created.status, 201);
  const {session} = await created.json();
  await previous.close();

  const current = await openProjectSessions({...options, workspaceRoot: root});
  t.after(() => current.close());
  assert.equal((await (await request(current, '')).json()).sessions.length, 0);
  assert.equal((await request(current, '/' + session.id)).status, 404);
  assert.equal((await request(current, '', 'POST', {projectPath: sibling})).status, 403);
  await fs.symlink(sibling, path.join(root, 'linked'));
  assert.equal((await request(current, '', 'POST', {projectPath: path.join(root, 'linked')})).status, 403);
  const allowed = await request(current, '', 'POST', {});
  assert.equal(allowed.status, 201);
  assert.equal((await allowed.json()).session.projectPath, root);
});

test('project tool scopes paths, preserves permissions and derives diff from the actual pre-edit working copy', async t => {
  const {base, root} = await temp(t);
  const journal = path.join(base, 'journal');
  await fs.mkdir(journal);
  await fs.writeFile(path.join(root, 'run.sh'), '#!/bin/sh\n# preexisting working copy edit\necho old\n', {
    mode: 0o755
  });
  const tool = (operation, path, extra) => projectOperation({root, journal, operation, path, ...extra});
  assert.equal((await tool('read', 'run.sh', {startLine: 2})).text, '# preexisting working copy edit\necho old\n');
  assert.deepEqual(
    (await tool('search', '', {query: 'echo'})).matches.map(m => m.path),
    ['run.sh']
  );
  await tool('edit', 'run.sh', {oldText: 'echo old', newText: 'echo new'});
  await tool('edit', 'run.sh', {oldText: 'echo new', newText: 'echo final'});
  assert.equal((await fs.stat(path.join(root, 'run.sh'))).mode & 0o777, 0o755);
  await tool('write', 'docs/x.md', {text: 'A note\n'});
  await assert.rejects(tool('write', 'docs/x.md', {text: 'clobber'}), /已存在/);
  const {changes} = await tool('changes');
  assert.deepEqual(
    changes.map(c => [c.path, c.status]),
    [
      ['docs/x.md', 'added'],
      ['run.sh', 'modified']
    ]
  );
  assert.match(changes[1].diff, /-echo old\n\+echo final/);
  assert.doesNotMatch(changes[1].diff, /^[+-]# preexisting/m);
  await fs.writeFile(path.join(base, 'outside.txt'), 'secret');
  await fs.symlink(base, path.join(root, 'linked'));
  await fs.link(path.join(base, 'outside.txt'), path.join(root, 'hard'));
  for (const p of ['../outside.txt', '.git/config', 'linked/outside.txt', 'hard']) {
    await assert.rejects(tool('read', p));
    await assert.rejects(tool('edit', p, {oldText: 'secret', newText: 'bad'}));
  }
  assert.equal(await fs.readFile(path.join(base, 'outside.txt'), 'utf8'), 'secret');
  await assert.rejects(tool('list', '', {identity: '0:0'}), /已被更换/);
  await fs.writeFile(path.join(journal, 'closed'), '');
  await assert.rejects(tool('write', 'too-late', {text: 'late'}), /已经停止/);
});

test('local sessions are resumable, idempotent, cancellable and exclusive across overlapping project roots', async t => {
  const {base, root, dir} = await temp(t);
  const started = Promise.withResolvers();
  let calls = 0,
    generated = [];
  const generate = async (prompt, {signal, project}) => {
    generated.push(prompt);
    calls++;
    await projectOperation(
      {
        root: project.projectPath,
        journal: project.journal,
        identity: project.identity,
        operation: 'write',
        path: calls + '.txt',
        text: 'new ' + calls
      },
      {signal}
    );
    if (calls === 1) {
      started.resolve();
      await delay(10000, undefined, {signal});
    }
    return 'done';
  };
  const options = {workspaceRoot: root, dir, generate, localAvailable: () => true};
  const api = await openProjectSessions(options);
  t.after(() => api.close());
  assert.equal((await request(api, '', 'POST', {projectPath: root}, {Origin: 'https://remote.test'})).status, 403);
  assert.equal((await request(api, '', 'POST', {projectPath: base + '/missing'})).status, 403);
  assert.equal((await request(api, '', 'POST', {projectPath: base})).status, 403);
  const create = {projectPath: root, requestId: 'once', title: 'code'};
  const result = await request(api, '', 'POST', create);
  assert.equal(result.status, 201);
  const {
    session: {id}
  } = await result.json();
  assert.equal((await (await request(api, '', 'POST', create)).json()).session.id, id);
  const sub = path.join(root, 'sub');
  await fs.mkdir(sub);
  const {
    session: {id: subId}
  } = await (await request(api, '', 'POST', {projectPath: sub})).json();
  const first = {content: 'edit', requestId: 'msg-1'};
  assert.equal((await request(api, '/' + id + '/messages', 'POST', first)).status, 202);
  await started.promise;
  const running = (await (await request(api, '/' + id)).json()).session;
  assert.equal(running.turns[0].activity[0].operation, 'write');
  assert.equal((await request(api, '/' + id + '/messages', 'POST', first)).status, 200);
  assert.equal((await request(api, '/' + subId + '/messages', 'POST', first)).status, 409);
  assert.equal((await request(api, '/' + id + '/checks', 'POST', {command: 'npm test'})).status, 409);
  const stopped = (await (await request(api, '/' + id + '/stop', 'POST', {})).json()).session.turns[0];
  assert.equal(stopped.status, 'stopped');
  assert.equal(stopped.changes[0].path, '1.txt');
  assert.equal(
    (await request(api, '/' + id + '/messages', 'POST', {content: 'follow up', requestId: 'msg-2'})).status,
    202
  );
  assert.equal((await idle(api, id)).turns[1].reply, 'done');
  assert.match(generated[1], /edit/);
  assert.match(generated[1], /1.txt/);
  assert.equal(calls, 2);
  await api.close();
  const reopened = await openProjectSessions(options);
  t.after(() => reopened.close());
  assert.equal((await (await request(reopened, '/' + id)).json()).session.turns.length, 2);
  assert.equal((await request(reopened, '/' + id + '/messages', 'POST', {...first, content: 'different'})).status, 409);
  await fs.rename(root, root + '-old');
  await fs.mkdir(root);
  assert.equal(
    (await request(reopened, '/' + id + '/messages', 'POST', {content: 'do not write', requestId: 'new'})).status,
    409
  );
});

test('restart seals an interrupted run, recovers its real changes and keeps the next Pi from replaying it', async t => {
  const {dir, root} = await temp(t);
  const opts = {
    workspaceRoot: root,
    dir,
    localAvailable: () => false,
    generate: () => {
      throw new Error('unexpected invocation');
    }
  };
  const api = await openProjectSessions(opts);
  const {
    session: {id}
  } = await (await request(api, '', 'POST', {projectPath: root})).json();
  await api.close();
  const file = path.join(dir, id + '.json');
  const s = JSON.parse(await fs.readFile(file, 'utf8'));
  const turn = {
    id: crypto.randomUUID(),
    requestId: 'interrupted',
    prompt: 'edit',
    status: 'running',
    reply: '',
    error: '',
    startedAt: s.updatedAt,
    finishedAt: null,
    activity: [],
    changes: []
  };
  const journal = path.join(dir, 'run-' + turn.id);
  await fs.mkdir(journal);
  s.status = 'running';
  s.turns = [turn];
  await fs.writeFile(file, JSON.stringify(s));
  await projectOperation({
    root,
    identity: s.identity,
    journal,
    operation: 'write',
    path: 'saved.txt',
    text: 'already saved\n'
  });
  const recovered = await openProjectSessions(opts);
  t.after(() => recovered.close());
  const {session} = await (await request(recovered, '/' + id)).json();
  assert.equal(session.status, 'idle');
  assert.equal(session.turns[0].status, 'stopped');
  assert.match(session.turns[0].changes[0].diff, /\+already saved/);
  const replay = await request(recovered, '/' + id + '/messages', 'POST', {requestId: 'interrupted', content: 'edit'});
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).session.turns.length, 1);
});

test('API project runs use the selected connection and room instructions, retain ownership, and only edit scoped files', async t => {
  const {dir, root} = await temp(t);
  const {generateApiProject} = await import('../scripts/studio-provider.mjs');
  const member = {
    id: 'api-editor',
    kind: 'api',
    name: '修订员',
    instructions: '每次只改一个文件',
    enabled: true,
    available: true,
    connection: {
      baseUrl: 'https://model.example/v1',
      model: 'project-model',
      apiKey: 'fixture-local-only',
      name: '测试连接'
    }
  };
  const calls = [];
  const send = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    assert.equal(url, 'https://model.example/v1/chat/completions');
    assert.deepEqual(
      body.tools.map(t => t.function.name),
      ['office_project']
    );
    const message =
      calls.length === 1
        ? {
            role: 'assistant',
            tool_calls: [
              {
                id: 'first',
                type: 'function',
                function: {
                  name: 'office_project',
                  arguments: JSON.stringify({operation: 'write', path: 'hello.md', text: 'Hello from API'})
                }
              }
            ]
          }
        : {role: 'assistant', content: '已写入 hello.md'};
    return Response.json({choices: [{message}]});
  };
  const options = {
    workspaceRoot: root,
    dir,
    localAvailable: () => false,
    resolveMember: id => (id === member.id ? member : null),
    generate: (prompt, {member, signal, project}) =>
      generateApiProject(member.connection, prompt, {instructions: member.instructions, signal, project, send})
  };
  const api = await openProjectSessions(options);
  t.after(() => api.close());
  const {session} = await (await request(api, '', 'POST', {projectPath: root, agentId: member.id})).json();
  const sent = await request(api, '/' + session.id + '/messages', 'POST', {
    content: '写一行文字',
    requestId: 'api-turn'
  });
  assert.equal(sent.status, 202);
  const final = await idle(api, session.id);
  assert.equal(final.agentId, 'api-editor');
  assert.equal(final.turns[0].agentName, '修订员');
  assert.equal(await fs.readFile(path.join(root, 'hello.md'), 'utf8'), 'Hello from API');
  assert.match(final.turns[0].changes[0].diff, /\+Hello from API/);
  assert.equal(calls[0].model, 'project-model');
  assert.match(calls[0].messages[0].content, /每次只改一个文件/);
  assert.equal(calls[1].messages.at(-1).tool_call_id, 'first');
  const index = await (await request(api, '?agentId=api-editor')).json();
  assert.equal(index.sessions.length, 1);
  assert.equal(index.member.modelLabel, '测试连接');
  assert.ok(!JSON.stringify(index).includes('fixture-local-only'));
  const other = await (await request(api, '?agentId=pi-local')).json();
  assert.deepEqual(other.sessions, []);
  member.enabled = false;
  assert.equal(
    (await request(api, '/' + session.id + '/messages', 'POST', {content: '再改一个文件', requestId: 'disabled'}))
      .status,
    409
  );
});

test('an external project can be claimed through MCP, report a real step, survive office restart, and return its own result', async t => {
  const {dir, root} = await temp(t);
  const {MemoryBucket} = await import('./memory-bucket.mjs');
  const {callTool} = await import('../worker/index.js');
  const env = {BUCKET: new MemoryBucket(), OFFICE_LOCAL: true, PI_OFFICE: true};
  const officeCall = (tool, args) => callTool(tool, args, env);
  const agentId = 'external-editor';
  await officeCall('office_register_agent', {agent_id: agentId, name: '外部编辑', role: '编辑', model: 'Codex'});
  const options = {
    workspaceRoot: root,
    dir,
    localAvailable: () => false,
    officeCall,
    resolveMember: id =>
      id === agentId ? {id: agentId, kind: 'external', enabled: true, available: true, name: '外部编辑'} : null,
    generate: () => assert.fail('must never run the external agent as Pi')
  };
  let api = await openProjectSessions(options);
  env.OFFICE_PROJECT_BRIEF = (id, member) => api.briefForTask(id, member);
  t.after(() => api.close());
  const {session} = await (await request(api, '', 'POST', {agentId, projectPath: root, title: '外部项目'})).json();
  const prompt = '请检查这个项目的 README。'.repeat(60);
  const {session: started} = await (
    await request(api, '/' + session.id + '/messages', 'POST', {content: prompt, requestId: 'external-turn'})
  ).json();
  assert.equal(started.turns[0].dispatchStatus, 'queued');
  const {task, project} = await officeCall('office_claim_task', {agent_id: agentId});
  assert.equal(project.directory, root);
  assert.equal(project.request, prompt);
  assert.equal(await api.briefForTask(task.id, 'different-agent'), null);
  await officeCall('office_report_step', {
    agent_id: agentId,
    task_id: task.id,
    request_id: 'started',
    title: '阅读 README.md',
    status: 'started'
  });
  let index = await (await request(api, '')).json();
  assert.equal(index.sessions[0].progress.path, '阅读 README.md');
  assert.equal(index.sessions[0].progress.step, 1);
  await api.close();
  api = await openProjectSessions(options);
  assert.equal((await officeCall('office_list_tasks', {agent_id: agentId})).tasks.length, 1);
  for (const status of ['blocked', 'active', 'reviewing']) {
    await officeCall('office_update_task', {agent_id: agentId, task_id: task.id, status, result: status});
    const {session: current} = await (await request(api, '/' + session.id)).json();
    assert.equal(current.status, 'running');
    assert.equal(current.turns[0].dispatchStatus, status);
    if (status !== 'active') {
      const {sessions} = await (await request(api, '')).json();
      assert.equal(sessions[0].progress.operation, status);
      assert.equal(current.turns[0].reply, status);
    }
  }
  await officeCall('office_update_task', {
    agent_id: agentId,
    task_id: task.id,
    status: 'done',
    result: '检查完成，安装命令有效。'
  });
  const {session: finished} = await (await request(api, '/' + session.id)).json();
  assert.equal(finished.status, 'idle');
  assert.equal(finished.turns[0].reply, '检查完成，安装命令有效。');
  assert.deepEqual(finished.turns[0].changes, []);
  await request(api, '/' + session.id + '/messages', 'POST', {content: '下一项', requestId: 'next'});
  const {task: second} = await officeCall('office_claim_task', {agent_id: agentId});
  await officeCall('office_update_task', {agent_id: agentId, task_id: second.id, status: 'failed', result: 'HTTP 403'});
  const {session: failed} = await (await request(api, '/' + session.id)).json();
  assert.equal(failed.status, 'idle');
  assert.equal(failed.turns.at(-1).status, 'failed');
  assert.equal(failed.turns.at(-1).error, 'HTTP 403');
  await request(api, '/' + session.id + '/messages', 'POST', {content: '暂停任务', requestId: 'stop'});
  await api.stopAgent(agentId);
  index = await (await request(api, '')).json();
  assert.equal(index.sessions[0].progress, null);
  const {tasks} = await officeCall('office_list_tasks', {agent_id: agentId});
  assert.equal(tasks.find(t => !['done', 'failed'].includes(t.status))?.status, 'paused');
});

test('coordinator project_test accepts only an observed successful run on the same current project snapshot', async t => {
  const {root, dir} = await temp(t);
  const {createCoordinatorRuntime} = await import('../scripts/coordinator-runtime.mjs');
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({scripts: {test: 'node verify.cjs'}}));
  const program = path.join(root, 'verify.cjs');
  await fs.writeFile(program, 'process.exitCode=0');
  const options = {workspaceRoot: root, dir, localAvailable: () => true, generate: async () => 'not used'};
  let api = await openProjectSessions(options);
  t.after(() => api.close());
  const {session} = await (
    await request(api, '', 'POST', {projectPath: root, requestId: 'verified-test', title: 'Fixture'})
  ).json();
  const route = '/' + session.id + '/checks';
  const runtime = createCoordinatorRuntime({
    profiles: () => [],
    localModel: () => null,
    projectTest: (id, run) => api.testEvidence(id, run)
  });
  const result = run =>
    runtime.check({
      task: {checks: [{type: 'project_test', session_id: session.id, run_id: run}]},
      artifact: 'model text claims tests passed'
    });
  async function runTest() {
    const post = await request(api, route, 'POST', {command: 'npm test'});
    assert.equal(post.status, 202);
    const {run} = await post.json();
    for (let i = 0; i < 150; i++) {
      const {run: latest} = await (await request(api, route)).json();
      if (latest.status !== 'running') return {run: run.id, ...latest};
      await delay(30);
    }
    assert.fail('npm test did not complete');
  }
  const wrong = 'f6640473-d31e-46bb-baf2-f861d76333ea';
  assert.equal((await result(wrong)).passed, false);
  const first = await runTest();
  assert.equal(first.exitCode, 0);
  assert.equal((await result(first.id)).passed, true);
  await api.close();
  api = await openProjectSessions(options);
  assert.equal((await result(first.id)).passed, true);
  await fs.writeFile(program, 'process.exitCode=1');
  assert.equal((await result(first.id)).passed, false);
  const second = await runTest();
  assert.equal(second.exitCode, 1);
  assert.equal((await result(first.id)).passed, false);
  assert.match((await result(second.id)).reason, /退出码 1/);
  assert.equal((await api.testEvidence(wrong, second.id)).passed, false);
});
