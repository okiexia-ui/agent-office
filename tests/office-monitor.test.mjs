import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {startOfficeServer} from '../scripts/dev.mjs';
import {createOfficeQuota} from '../scripts/office-quota.mjs';

const stamp = new Date(2026, 3, 8, 12).getTime();
const day = '2026-04-08';
function readings(id, kind, ms = stamp) {
  if (kind === 'today') return [{daily: [{date: day, totalTokens: 1234}], account: 'private-account'}];
  return id === 'agy'
    ? {
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              {
                buckets: [
                  {id: 'gemini-4', remaining_fraction: 0.75, window: '5h'},
                  {id: 'claude', remaining_fraction: 0.01, window: '5h'}
                ]
              }
            ]
          }
        }
      }
    : [
        {
          provider: id,
          usage: {primary: {usedPercent: 45, windowMinutes: 300}, updatedAt: new Date(ms).toISOString()},
          account: 'private-account'
        }
      ];
}

test('真实 HTTP 链路合并本机看板、旧交接、Coordinator 尝试与编程轮次，两接口均仅同源只读', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-trace-test-'));
  const session = {
    id: 'code-session',
    agentId: 'harness',
    title: '补齐测试',
    turns: [
      {
        id: 'turn',
        status: 'done',
        finishedAt: stamp,
        flow: [{label: '第 1 轮 · 编程', from: ['claude'], to: 'codex', status: 'completed', at: stamp / 1000}]
      }
    ]
  };
  await fs.writeFile(
    path.join(dir, 'state.json'),
    JSON.stringify({
      tasks: [{id: 'board', requestId: 'hf_msg_old', title: '私信原文', status: 'done', agentId: 'harness'}],
      channelMessages: [
        {id: 'u', authorType: 'user'},
        {id: 'm', replyTo: 'u', authorId: 'agy', authorType: 'agent'},
        {id: 'n', replyTo: 'm', authorId: 'codex', authorType: 'agent', createdAt: stamp}
      ],
      steps: [{taskId: 'board', agentId: 'harness', title: '验收', createdAt: stamp, status: 'completed'}],
      visuals: [{id: 'visual-id', taskId: 'board', content: '成果正文'}]
    })
  );
  await fs.writeFile(
    path.join(dir, 'log.jsonl'),
    [
      JSON.stringify({
        task_id: 'mac-board',
        time: stamp - 1000,
        event: 'started',
        job: {to: 'gemini', from: 'claude', type: 'research'}
      }),
      JSON.stringify({task_id: 'mac-another-office', event: 'started', job: {to: 'codex', type: 'edit'}}),
      '{'
    ].join('\n')
  );
  await fs.mkdir(path.join(dir, 'coordinator'));
  await fs.writeFile(
    path.join(dir, 'coordinator/coordinator.json'),
    JSON.stringify({
      workflows: [
        {
          id: 'private-goal',
          goal: '撰写报告',
          tasks: [
            {
              id: 'draft',
              title: '起草',
              status: 'succeeded',
              records: [
                {at: stamp - 500, attempt: 1, agent: 'agy', artifact: '成果正文', reviewer: 'codex', passed: true}
              ]
            }
          ],
          status: 'delivered',
          updated_at: stamp
        }
      ]
    })
  );
  let reads = 0;
  const server = await startOfficeServer({
    stateDir: dir,
    env: {OFFICE_PORT: '0', OFFICE_HARNESS_DIR: dir},
    projects: {traceSessions: () => [session]},
    readQuota: async (id, kind) => {
      ++reads;
      return readings(id, kind, Date.now());
    }
  });
  t.after(async () => {
    await server.close();
    await fs.rm(dir, {recursive: true, force: true});
  });
  for (const endpoint of ['trace', 'quota']) {
    const url = server.url + '/api/local/' + endpoint;
    for (const headers of [
      {origin: 'https://example.org'},
      {'sec-fetch-site': 'cross-site'},
      {'sec-fetch-site': 'same-site'},
      {host: 'not-local.test'}
    ])
      assert.equal(
        await new Promise((resolve, reject) =>
          http
            .get(url, {headers}, res => {
              res.resume();
              resolve(res.statusCode);
            })
            .on('error', reject)
        ),
        403,
        JSON.stringify(headers)
      );
    for (const method of ['POST', 'HEAD', 'OPTIONS', 'PUT', 'DELETE']) {
      const res = await fetch(url, {method});
      assert.equal(res.status, 405);
      assert.equal(res.headers.get('Allow'), 'GET');
      assert.equal(res.headers.get('Access-Control-Allow-Origin'), null);
    }
  }
  assert.equal(reads, 0);
  const trace = await (await fetch(server.url + '/api/local/trace')).json();
  assert.deepEqual(trace.notes, []);
  assert.equal(trace.rows.length, 4);
  assert.equal(trace.rows.find(r => r.kind === 'handoff').steps[0].to, 'codex');
  const board = trace.rows.find(r => r.kind === 'task');
  assert.equal(board.title, '私聊派单');
  assert.equal(board.visualId, 'visual-id');
  assert.deepEqual(
    board.steps.map(s => s.label),
    ['整理材料', '验收']
  );
  const goal = trace.rows.find(r => r.kind === 'goal');
  assert.equal(goal.steps[1].to, 'codex');
  assert.equal(goal.deliveryId, 'private-goal');
  assert.equal(trace.rows.find(r => r.kind === 'coding').steps[0].at, stamp);
  assert.doesNotMatch(JSON.stringify(trace), /私信原文|成果正文|another-office/);
  const res = await fetch(server.url + '/api/local/quota', {headers: {origin: server.url}});
  assert.equal(res.headers.get('access-control-allow-origin'), null);
  const q = await res.json();
  assert.equal(reads, 6);
  assert.equal(q.providers[2].quota.windows[0].usedPercent, 25);
  assert.doesNotMatch(JSON.stringify(q), /private-account/);
  await fetch(server.url + '/api/local/quota');
  assert.equal(reads, 6);
});

test('额度和今日 Token 独立保留上次成功时间，合并并发查询并在跨日后丢弃昨日读数', async () => {
  let now = stamp,
    reads = 0,
    fail = false;
  const load = createOfficeQuota({
    now: () => now,
    read: async (id, kind) => {
      ++reads;
      if (fail && (id === 'agy' || kind === 'today')) throw Error('额度查询失败。');
      return readings(id, kind, now);
    }
  });
  const [first] = await Promise.all([load(), load()]);
  assert.equal(reads, 6);
  assert.equal(first.providers[0].today.total, 1234);
  now += 59999;
  fail = true;
  await load();
  assert.equal(reads, 6);
  now++;
  const next = await load();
  assert.equal(reads, 12);
  const agy = next.providers[2];
  assert.equal(agy.quota.stale, true);
  assert.equal(agy.quota.asOf, stamp);
  assert.equal(agy.quota.checkedAt, now);
  assert.equal(agy.quota.windows.length, 1);
  assert.equal(agy.today.stale, true);
  assert.equal(agy.today.total, 1234);
  assert.equal(next.providers[0].quota.asOf, now);
  now += 86400000;
  assert.equal((await load()).providers[2].today.total, undefined);
});

test('额度由假 CodexBar 和 agy 命令提供，缺失的二进制返回中文原因', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'office-quota-bin-'));
  t.after(() => fs.rm(dir, {recursive: true, force: true}));
  const env = {HOME: dir, PATH: dir};
  const script =
    '#!' +
    process.execPath +
    `\nconst args=process.argv.slice(2); const id=args[args.indexOf('--provider')+1];
  if(args[0]==='cost') console.log(JSON.stringify([{daily:[]}]));
  else if(args.join(' ')==='usage --json') console.log(JSON.stringify({status:'SUCCESS',command:{data:{groups:[{buckets:[{id:'gemini-x',remaining_fraction:0.6}]}]}}}));
  else if(args.join(' ')==='usage --provider '+id+' --source '+(id==='claude'?'cli':'oauth')+' --no-credits --json --json-only') console.log(JSON.stringify([{provider:id,usage:{primary:{usedPercent:10}}}]));
  else process.exitCode=1;`;
  for (const name of ['codexbar', 'agy']) await fs.writeFile(path.join(dir, name), script, {mode: 0o700});
  const ret = await createOfficeQuota({env})();
  assert.deepEqual(
    ret.providers.map(p => p.quota.windows[0].usedPercent),
    [10, 10, 40]
  );
  const missing = path.join(dir, 'missing');
  const failed = await createOfficeQuota({env: {...env, OFFICE_CODEXBAR_BIN: missing, OFFICE_AGY_BIN: missing}})();
  assert.match(failed.providers[0].quota.note, /未找到本机 CodexBar/);
  assert.match(failed.providers[2].quota.note, /未找到本机 Antigravity/);
});
