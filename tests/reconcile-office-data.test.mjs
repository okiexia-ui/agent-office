import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {formatReport, reconcileOfficeDirs} from '../scripts/reconcile-office-data.mjs';

const exec = promisify(execFile);
const scriptPath = path.resolve(import.meta.dirname, '..', 'scripts', 'reconcile-office-data.mjs');
const SESSION_ID = '11111111-2222-4333-8444-555555555555';
const SCHEMA_VERSION = 2; // 32-member format from worker/schema-version.js on the migration branch.

async function makeTempDir(t, prefix = 'reconcile-office-test-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    // Restore write permissions in case a test marked directories read-only.
    await restorePerms(dir).catch(() => {});
    await fs.rm(dir, {recursive: true, force: true});
  });
  return dir;
}

async function restorePerms(dir) {
  await fs.chmod(dir, 0o700).catch(() => {});
  const entries = await fs.readdir(dir, {withFileTypes: true}).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await restorePerms(full);
    else await fs.chmod(full, 0o600).catch(() => {});
  }
}

async function writeJson(filePath, data) {
  await fs.mkdir(path.dirname(filePath), {recursive: true});
  await fs.writeFile(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function createSqliteDb(dbPath, {memories = [], archive = []} = {}) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      tags TEXT NOT NULL,
      source TEXT NOT NULL,
      pinned INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS archive (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      scope TEXT NOT NULL,
      author_name TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  const insertMem = db.prepare(
    'INSERT INTO memories (id, title, content, tags, source, pinned, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (const m of memories) {
    insertMem.run(
      m.id,
      m.title,
      m.content,
      JSON.stringify(m.tags || []),
      m.source || 'manual',
      m.pinned ? 1 : 0,
      m.createdAt || 1000,
      m.updatedAt || 1000
    );
  }
  const insertArc = db.prepare(
    'INSERT INTO archive (id, kind, scope, author_name, title, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  );
  for (const a of archive) {
    insertArc.run(
      a.id,
      a.kind,
      a.scope || 'group',
      a.authorName || '',
      a.title || '',
      a.content || '',
      a.createdAt || 1000
    );
  }
  db.close();
}

async function seedV3Office(dir) {
  await fs.mkdir(dir, {recursive: true});
  await writeJson(path.join(dir, 'state.json'), {
    version: 1,
    schemaVersion: SCHEMA_VERSION,
    revision: 12,
    mode: 'live',
    updatedAt: 1700000005000,
    agents: [
      {
        id: 'pi-local',
        name: 'Pi（本机）',
        model: 'Pi',
        role: '本机助手',
        status: 'resting',
        completed: 2,
        lastSeen: 1700000000000,
        seatId: 'desk-1'
      },
      {
        id: 'agent-analyst',
        name: '分析员',
        model: 'API',
        role: '数据整理',
        status: 'working',
        completed: 1,
        lastSeen: 1700000001000,
        seatId: 'desk-2',
        appearance: {glasses: 'round'}
      }
    ],
    tasks: [
      {
        id: 'task-1',
        agentId: 'agent-analyst',
        title: '整理月报',
        description: '按部门汇总指标',
        status: 'done',
        priority: 'high',
        progress: 100,
        result: '已完成月报初稿',
        created: 1700000000100,
        completedAt: 1700000000900
      }
    ],
    briefings: [
      {
        date: '2026-12-01',
        deadline: 1796112000000,
        status: 'delivered',
        roles: {researcher: 'agent-analyst', writer: 'pi-local', reviewer: 'agent-analyst', dispatcher: 'pi-local'},
        taskId: 'brief_2026-12-01_2',
        sources: [{title: '来源 A', url: 'https://example.org/a'}],
        drafts: [{version: 1, authorId: 'pi-local', content: '晨报正文', at: 1700000002000}],
        reviews: [{version: 1, reviewerId: 'agent-analyst', decision: 'approved', note: '通过'}],
        attempts: [
          {
            stage: 'research',
            taskId: 'brief_2026-12-01_1',
            agentId: 'agent-analyst',
            status: 'done',
            archivedTask: {
              id: 'brief_2026-12-01_1',
              agentId: 'agent-analyst',
              title: '2026-12-01 晨报 · 选题与来源',
              status: 'done',
              progress: 100,
              briefingDate: '2026-12-01',
              briefingStage: 'research'
            }
          }
        ],
        approvedVersion: 1,
        deliveryKey: 'briefing-2026-12-01',
        deliveredAt: 1700000003000,
        receipt: 'ok-123'
      }
    ],
    messages: [
      {id: 'msg-1', agentId: 'pi-local', role: 'user', content: '你好 Pi', createdAt: 1700000000200, replyId: 'msg-2'},
      {id: 'msg-2', agentId: 'pi-local', role: 'assistant', content: '你好！', createdAt: 1700000000250}
    ],
    channelMessages: [
      {
        id: 'chan-1',
        sequence: 1,
        authorType: 'user',
        authorId: null,
        authorName: '你',
        content: '大家看下本周目标',
        mentions: ['agent-analyst'],
        replyTo: null,
        taskId: 'task-1',
        createdAt: 1700000000300
      }
    ],
    visuals: [
      {
        id: 'vis-1',
        agentId: 'agent-analyst',
        agentName: '分析员',
        title: '月度总结',
        kind: 'document',
        summary: '12 月指标汇总',
        taskId: 'task-1',
        messageId: null,
        createdAt: 1700000000800
      }
    ],
    steps: [
      {
        id: 'step-1',
        sequence: 1,
        agentId: 'agent-analyst',
        agentName: '分析员',
        title: '生成图表',
        status: 'completed',
        detail: '写入 3 行数据',
        toolName: 'office_publish_visual',
        taskId: 'task-1',
        messageId: null,
        createdAt: 1700000000750
      }
    ],
    activities: []
  });

  await writeJson(path.join(dir, 'objects', encodeURIComponent('office/visuals/vis-1.json')), {
    id: 'vis-1',
    content: '# 月度总结\n\n全部指标达成。'
  });

  await writeJson(path.join(dir, 'studio', 'profiles.json'), {
    version: 1,
    builtin: {name: 'Pi（本机）', role: '本机助手', instructions: '简洁回复'},
    connections: [
      {
        id: 'conn-1',
        name: 'Synthetic API',
        baseUrl: 'https://api.example.invalid/v1',
        model: 'demo-model',
        apiKey: 'sk-synthetic-secret-value-999'
      }
    ],
    agents: [
      {
        id: 'agent-analyst',
        name: '分析员',
        role: '数据整理',
        instructions: '输出表格优先',
        enabled: true,
        connectionId: 'conn-1',
        mcpTools: ['docs:search'],
        appearance: {glasses: 'round'}
      }
    ]
  });
  await writeJson(path.join(dir, 'studio', 'usage.json'), {
    'agent-analyst': {input: 1200, output: 450, calls: 3, since: 1700000000000}
  });
  await writeJson(path.join(dir, 'studio', 'pi-model.json'), {
    url: 'http://127.0.0.1:11434/v1',
    model: 'qwen-local'
  });
  await writeJson(path.join(dir, 'studio', 'mcp-servers.json'), {
    version: 1,
    servers: [
      {
        id: 'docs',
        name: 'Docs MCP',
        transport: 'http',
        url: 'https://mcp.example.invalid',
        enabled: true,
        headers: {Authorization: 'Bearer mcp-top-secret-token'},
        tools: [{name: 'search', description: 'Search docs'}]
      }
    ]
  });

  await writeJson(path.join(dir, 'projects', `${SESSION_ID}.json`), {
    id: SESSION_ID,
    agentId: 'pi-local',
    title: '示例项目',
    engine: 'member',
    autoTest: true,
    projectPath: '/workspace/demo-app',
    status: 'idle',
    updatedAt: '2026-12-01T10:00:00.000Z',
    turns: [
      {id: 'turn-1', prompt: '加一个单测', reply: '已添加', status: 'done', changes: [{path: 'a.test.mjs'}]},
      {id: 'turn-2', prompt: '修一下格式', reply: '已格式化', status: 'done', changes: []}
    ]
  });
  await writeJson(path.join(dir, 'projects', 'test-evidence', `${SESSION_ID}.json`), {
    id: 'run-1',
    sessionId: SESSION_ID,
    status: 'passed',
    exitCode: 0,
    revision: '2026-12-01T10:00:00.000Z',
    snapshot: 'sha256:abc123',
    startedAt: '2026-12-01T10:00:01.000Z',
    finishedAt: '2026-12-01T10:00:02.000Z'
  });

  await writeJson(path.join(dir, 'coordinator', 'coordinator.json'), {
    version: 1,
    workflows: [
      {
        id: 'wf-1',
        goal: '产出发布说明',
        status: 'delivered',
        token_budget: 20000,
        tokens_used: 3200,
        project_path: null,
        plan_version: 1,
        tasks: [
          {
            id: 't1',
            title: '草拟发布说明',
            agent: 'agent-analyst',
            mode: 'text',
            status: 'succeeded',
            depends_on: [],
            acceptance_criteria: ['列出主要改动'],
            max_attempts: 2,
            attempts: 1,
            token_budget: 10000,
            tokens_used: 3200,
            reviewer: 'pi-local',
            artifact: '# Release Notes\n- Feature A'
          }
        ]
      }
    ]
  });

  await fs.mkdir(path.join(dir, 'files', 'pi-local', 'notes'), {recursive: true});
  await fs.writeFile(path.join(dir, 'files', 'pi-local', 'notes', 'todo.txt'), '检查升级备份\n', 'utf8');

  createSqliteDb(path.join(dir, 'office.sqlite'), {
    memories: [
      {
        id: 'mem-1',
        title: '发布纪律',
        content: '升级前必须先复制数据目录。',
        tags: ['ops', 'upgrade'],
        source: 'manual',
        pinned: true,
        createdAt: 1700000004000,
        updatedAt: 1700000004000
      }
    ],
    archive: [
      // Duplicate of live state.json message -> deduplicated under chat:msg-1
      {
        id: 'chat:msg-1',
        kind: 'chat',
        scope: 'pi-local',
        authorName: '你',
        content: '你好 Pi',
        createdAt: 1700000000200
      },
      // Older message no longer in state.json -> preserved under chat:msg-old
      {
        id: 'chat:msg-old',
        kind: 'chat',
        scope: 'pi-local',
        authorName: '你',
        content: '早期历史消息',
        createdAt: 1699999990000
      }
    ]
  });
}

test('identical v3.0 snapshots reconcile cleanly, work on chmod 500 dirs, and redact secrets', async t => {
  const root = await makeTempDir(t);
  const beforeDir = path.join(root, 'before');
  const afterDir = path.join(root, 'after');
  await seedV3Office(beforeDir);
  await fs.cp(beforeDir, afterDir, {recursive: true});

  // Mark both directories read-only to guarantee zero writes to input data (even WAL SQLite).
  await fs.chmod(beforeDir, 0o500);
  await fs.chmod(afterDir, 0o500);

  const report = await reconcileOfficeDirs(beforeDir, afterDir, {strict: true});
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.hasLoss, false);
  assert.equal(report.before.layout, 'v3.0-office');
  assert.equal(report.after.layout, 'v3.0-office');
  assert.equal(report.before.schemaVersion, SCHEMA_VERSION);
  assert.equal(report.after.schemaVersion, SCHEMA_VERSION);

  // Verify real counts across all 4 categories
  assert.equal(report.categories.members.counts.before, 5); // 2 members + 1 connection + 1 pi-model + 1 mcp-server
  assert.equal(report.categories.tasks.counts.before, 5); // 1 live task + 1 archived briefing task + 1 briefing + 1 goal + 1 goal-task
  assert.equal(report.categories.sessions.counts.before, 6); // 1 project-session + 2 live chats + 1 archived-only chat + 1 channel + 1 memory
  assert.equal(report.categories.artifacts.counts.before, 5); // 1 visual + 1 step + 1 test-evidence + 1 coordinator-artifact + 1 member file

  for (const cat of Object.values(report.categories)) {
    assert.deepEqual(cat.missingInAfter, []);
    assert.deepEqual(cat.missingInBefore, []);
    assert.deepEqual(cat.changed, []);
    assert.deepEqual(cat.losses, []);
  }

  // Ensure secrets never leak into serialized JSON or text output
  const jsonDump = JSON.stringify(report);
  const textDump = formatReport(report);
  for (const secret of ['sk-synthetic-secret-value-999', 'mcp-top-secret-token']) {
    assert.ok(!jsonDump.includes(secret), 'JSON report must not leak secret');
    assert.ok(!textDump.includes(secret), 'Text report must not leak secret');
  }
});

test('v2.16 (+ Harness sidecar) -> v3.0 upgrade handles legacy defaults, inline visual migration, and SQLite archive without false losses', async t => {
  const root = await makeTempDir(t);
  const beforeDir = path.join(root, 'v216-copy');
  const afterDir = path.join(root, 'v300-copy');

  // Build v2.16 office + Harness outputs/log.jsonl
  await writeJson(path.join(beforeDir, 'state.json'), {
    version: 1,
    revision: 5,
    mode: 'live',
    agents: [
      {
        id: 'harness',
        name: 'Claude',
        model: 'Claude',
        role: '项目负责人',
        status: 'resting',
        completed: 1,
        lastSeen: 100
      },
      {
        id: 'harness-gemini',
        name: 'Gemini · CLI',
        model: 'Gemini',
        role: 'Harness 分工 · 撰写与返工',
        status: 'resting',
        completed: 0,
        lastSeen: 100
      },
      {id: 'agent-writer', name: '文案', model: 'API', role: '起草稿件', status: 'resting', completed: 0, lastSeen: 100}
    ],
    tasks: [
      {
        id: 't-harness-1',
        agentId: 'harness',
        requestId: 'hf_msg_abcd1234',
        title: '写一段科普说明',
        status: 'done',
        progress: 100,
        result: '已完成'
      }
    ],
    messages: [
      {id: 'm1', agentId: 'harness', role: 'user', content: '帮我写一段说明', createdAt: 1000, replyId: 'm2'},
      {id: 'm2', agentId: 'harness', role: 'assistant', content: '已交付', createdAt: 2000}
    ],
    visuals: [
      {
        id: 'vis-inline',
        agentId: 'harness',
        agentName: 'Claude',
        title: '科普初稿',
        kind: 'document',
        summary: 'outputs/mac-t-harness-1/final.md',
        content: '# 光合作用\n绿色植物利用光能。',
        createdAt: 1900
      }
    ],
    activities: []
  });
  // Legacy v1 studio profile omitting `enabled` and `mcpTools`
  await writeJson(path.join(beforeDir, 'studio', 'profiles.json'), {
    version: 1,
    connections: [{id: 'c1', name: 'API', baseUrl: 'https://api.example.invalid/v1', model: 'm1', apiKey: 'k1'}],
    agents: [{id: 'agent-writer', name: '文案', role: '起草稿件', instructions: '清晰简洁', connectionId: 'c1'}]
  });
  // Legacy v2.16 project session omitting `agentId`, `engine`, `autoTest`
  await writeJson(path.join(beforeDir, 'projects', `${SESSION_ID}.json`), {
    id: SESSION_ID,
    title: '旧会话',
    projectPath: '/workspace/legacy',
    status: 'idle',
    updatedAt: '2026-11-01T00:00:00.000Z',
    turns: [{id: 't1', prompt: '你好', reply: '收到', status: 'done', changes: []}]
  });
  // Harness 2.16 outputs/ + log.jsonl
  await fs.mkdir(path.join(beforeDir, 'outputs', 'mac-t-harness-1'), {recursive: true});
  await fs.writeFile(
    path.join(beforeDir, 'outputs', 'mac-t-harness-1', 'final.md'),
    '# 光合作用\n绿色植物利用光能。\n',
    'utf8'
  );
  await fs.writeFile(
    path.join(beforeDir, 'log.jsonl'),
    [
      JSON.stringify({time: '2026-11-01T00:00:00Z', task_id: 'mac-t-harness-1', event: 'opened', mode: 'managed'}),
      JSON.stringify({
        time: '2026-11-01T00:05:00Z',
        task_id: 'mac-t-harness-1',
        event: 'finished',
        output: 'outputs/mac-t-harness-1/final.md'
      })
    ].join('\n') + '\n',
    'utf8'
  );

  // Build upgraded v3.0 office copy
  await fs.cp(beforeDir, afterDir, {recursive: true});
  // 1) Migrate inline visual body out of state.json into objects/
  const afterState = JSON.parse(await fs.readFile(path.join(afterDir, 'state.json'), 'utf8'));
  afterState.schemaVersion = SCHEMA_VERSION;
  const inlineContent = afterState.visuals[0].content;
  delete afterState.visuals[0].content;
  await writeJson(path.join(afterDir, 'objects', encodeURIComponent('office/visuals/vis-inline.json')), {
    id: 'vis-inline',
    content: inlineContent
  });
  // 2) Trim m1 from state.json#messages (rolling cap), while preserving it in office.sqlite#archive
  afterState.messages = afterState.messages.filter(m => m.id !== 'm1');
  // 3) Update role on agent-writer (legitimate edit) + volatile heartbeat change on harness
  afterState.agents.find(a => a.id === 'agent-writer').role = '起草与校对';
  afterState.agents.find(a => a.id === 'harness').lastSeen = 999999;
  afterState.agents.find(a => a.id === 'harness').status = 'working';
  await writeJson(path.join(afterDir, 'state.json'), afterState);
  // 4) Backfill v3.0 defaults in studio/profiles.json and projects/<uuid>.json
  await writeJson(path.join(afterDir, 'studio', 'profiles.json'), {
    version: 1,
    connections: [{id: 'c1', name: 'API', baseUrl: 'https://api.example.invalid/v1', model: 'm1', apiKey: 'k1'}],
    agents: [
      {
        id: 'agent-writer',
        name: '文案',
        role: '起草与校对',
        instructions: '清晰简洁',
        enabled: true,
        mcpTools: [],
        connectionId: 'c1'
      }
    ]
  });
  await writeJson(path.join(afterDir, 'projects', `${SESSION_ID}.json`), {
    id: SESSION_ID,
    agentId: 'pi-local',
    title: '旧会话',
    engine: 'member',
    autoTest: false,
    projectPath: '/workspace/legacy',
    status: 'idle',
    updatedAt: '2026-11-01T00:00:00.000Z',
    turns: [{id: 't1', prompt: '你好', reply: '收到', status: 'done', changes: []}]
  });
  // 5) Add v3.0 SQLite memory + archive (preserving trimmed m1 + mirroring m2) and MCP server
  createSqliteDb(path.join(afterDir, 'office.sqlite'), {
    memories: [{id: 'mem-upgrade', title: '升级备注', content: '已升级到 3.0', tags: ['v3'], pinned: true}],
    archive: [
      {id: 'chat:m1', kind: 'chat', scope: 'harness', authorName: '你', content: '帮我写一段说明', createdAt: 1000},
      {id: 'chat:m2', kind: 'chat', scope: 'harness', authorName: 'Claude', content: '已交付', createdAt: 2000}
    ]
  });
  await writeJson(path.join(afterDir, 'studio', 'mcp-servers.json'), {
    version: 1,
    servers: [
      {id: 'local-tool', name: 'Local', transport: 'stdio', command: 'echo', args: ['ok'], enabled: true, tools: []}
    ]
  });

  const report = await reconcileOfficeDirs(beforeDir, afterDir);
  assert.equal(report.before.layout, 'v2.16-office+harness');
  assert.equal(report.after.layout, 'v3.0-office+harness');
  assert.equal(report.ok, true);
  assert.equal(report.exitCode, 0);
  assert.equal(report.hasLoss, false);

  // Visual migrated from inline -> objects/ must be 100% intact with zero field diffs
  assert.equal(report.categories.artifacts.changed.length, 0);
  assert.equal(report.categories.artifacts.missingInAfter.length, 0);

  // Legacy project session with backfilled defaults must have zero field diffs
  assert.ok(!report.categories.sessions.changed.some(c => c.id === `project-session:${SESSION_ID}`));
  // Trimmed chat:m1 preserved in SQLite archive is NOT missing
  assert.deepEqual(report.categories.sessions.missingInAfter, []);
  // New v3.0 memory and MCP server appear in missingInBefore (added), not losses
  assert.deepEqual(report.categories.sessions.missingInBefore, ['memory:mem-upgrade']);
  assert.deepEqual(report.categories.members.missingInBefore, ['mcp-server:local-tool']);

  // Member role edit is reported; volatile lastSeen/status on harness is ignored by default
  assert.deepEqual(
    report.categories.members.changed.map(c => c.id),
    ['member:agent-writer']
  );

  // With includeVolatile=true, harness lastSeen/status changes are reported
  const volatileReport = await reconcileOfficeDirs(beforeDir, afterDir, {includeVolatile: true});
  assert.ok(volatileReport.categories.members.changed.some(c => c.id === 'member:harness'));

  // Under --strict, additions/changes cause non-zero exit even with zero losses
  const strictReport = await reconcileOfficeDirs(beforeDir, afterDir, {strict: true});
  assert.equal(strictReport.hasLoss, false);
  assert.equal(strictReport.ok, false);
  assert.equal(strictReport.exitCode, 1);
});

test('v3.0 -> v2.16 rollback detects losses across all four categories and exits non-zero', async t => {
  const root = await makeTempDir(t);
  const beforeDir = path.join(root, 'v3-before-rollback');
  const afterDir = path.join(root, 'v216-after-rollback');
  await seedV3Office(beforeDir);
  await fs.cp(beforeDir, afterDir, {recursive: true});

  // Simulate rollback losing:
  // - members: remove mcp-servers.json and agent-analyst from state+studio
  // - tasks: remove task-1 and coordinator.json
  // - sessions: remove office.sqlite (loses mem-1 and archived-only chat:msg-old)
  // - artifacts: remove files/pi-local/notes/todo.txt
  await fs.rm(path.join(afterDir, 'studio', 'mcp-servers.json'));
  await fs.rm(path.join(afterDir, 'coordinator', 'coordinator.json'));
  await fs.rm(path.join(afterDir, 'office.sqlite'));
  await fs.rm(path.join(afterDir, 'files', 'pi-local', 'notes', 'todo.txt'));

  const state = JSON.parse(await fs.readFile(path.join(afterDir, 'state.json'), 'utf8'));
  delete state.schemaVersion;
  state.agents = state.agents.filter(a => a.id !== 'agent-analyst');
  state.tasks = state.tasks.filter(task => task.id !== 'task-1');
  await writeJson(path.join(afterDir, 'state.json'), state);

  const profiles = JSON.parse(await fs.readFile(path.join(afterDir, 'studio', 'profiles.json'), 'utf8'));
  profiles.agents = profiles.agents.filter(a => a.id !== 'agent-analyst');
  await writeJson(path.join(afterDir, 'studio', 'profiles.json'), profiles);

  const report = await reconcileOfficeDirs(beforeDir, afterDir);
  assert.equal(report.ok, false);
  assert.equal(report.schemaDowngrade, true);
  assert.equal(report.hasLoss, true);
  assert.equal(report.exitCode, 1);

  assert.ok(report.categories.members.missingInAfter.includes('member:agent-analyst'));
  assert.ok(report.categories.members.missingInAfter.includes('mcp-server:docs'));
  assert.ok(report.categories.tasks.missingInAfter.includes('task:task-1'));
  assert.ok(report.categories.tasks.missingInAfter.includes('goal:wf-1'));
  assert.ok(report.categories.tasks.missingInAfter.includes('goal-task:wf-1/t1'));
  assert.ok(report.categories.sessions.missingInAfter.includes('memory:mem-1'));
  assert.ok(report.categories.sessions.missingInAfter.includes('chat:msg-old'));
  assert.ok(report.categories.artifacts.missingInAfter.includes('file:pi-local/notes/todo.txt'));
  assert.ok(report.categories.artifacts.missingInAfter.includes('coordinator-artifact:wf-1/t1'));
});

test('schemaVersion changes are reported independently of data loss and downgrade fails the CLI', async t => {
  const root = await makeTempDir(t);
  const legacy = path.join(root, 'legacy');
  const current = path.join(root, 'current');
  await writeJson(path.join(legacy, 'state.json'), {version: 1});
  await writeJson(path.join(current, 'state.json'), {version: 1, schemaVersion: SCHEMA_VERSION});
  const upgrade = await reconcileOfficeDirs(legacy, current);
  assert.equal(upgrade.before.schemaVersion, 1);
  assert.equal(upgrade.after.schemaVersion, SCHEMA_VERSION);
  assert.equal(upgrade.after.layout, 'v3.0-office');
  assert.equal(upgrade.exitCode, 0);
  assert.equal(upgrade.hasAnyDiff, true);
  assert.equal(upgrade.schemaDowngrade, false);
  assert.equal(upgrade.lossCount, 0);
  assert.match(formatReport(upgrade), /schemaVersion = 1[\s\S]*schemaVersion = 2/);
  assert.equal((await reconcileOfficeDirs(legacy, current, {strict: true})).exitCode, 1);

  await assert.rejects(exec(process.execPath, [scriptPath, current, legacy, '--json']), err => {
    const report = JSON.parse(err.stdout);
    assert.equal(err.code, 1);
    assert.equal(report.schemaDowngrade, true);
    assert.equal(report.hasLoss, false);
    assert.equal(report.lossCount, 0);
    assert.match(formatReport(report), /schemaVersion 降级（2 → 1）/);
    return true;
  });
  await writeJson(path.join(current, 'state.json'), {version: 1, schemaVersion: 1});
  assert.equal((await reconcileOfficeDirs(legacy, current, {strict: true})).exitCode, 0);
  for (const invalid of [null, '2', 1.5, 0]) {
    await writeJson(path.join(current, 'state.json'), {version: 1, schemaVersion: invalid});
    await assert.rejects(reconcileOfficeDirs(legacy, current), /schemaVersion 必须为正整数/);
  }
});

test('detects payload integrity losses on surviving IDs (visual body, session turns, API key, corrupt JSON)', async t => {
  const root = await makeTempDir(t);
  const beforeDir = path.join(root, 'before');
  const afterDir = path.join(root, 'after');
  await seedV3Office(beforeDir);
  await fs.cp(beforeDir, afterDir, {recursive: true});

  // 1) Delete visual body object while keeping visual metadata in state.json
  await fs.rm(path.join(afterDir, 'objects', encodeURIComponent('office/visuals/vis-1.json')));
  // 2) Truncate turn-2 from project session while keeping session file
  const sessionFile = path.join(afterDir, 'projects', `${SESSION_ID}.json`);
  const session = JSON.parse(await fs.readFile(sessionFile, 'utf8'));
  session.turns = session.turns.slice(0, 1);
  await writeJson(sessionFile, session);
  // 3) Wipe apiKey on surviving connection
  const profilesFile = path.join(afterDir, 'studio', 'profiles.json');
  const profiles = JSON.parse(await fs.readFile(profilesFile, 'utf8'));
  profiles.connections[0].apiKey = '';
  await writeJson(profilesFile, profiles);
  // 4) Corrupt coordinator.json
  await fs.writeFile(path.join(afterDir, 'coordinator', 'coordinator.json'), '{not-valid-json', 'utf8');

  const report = await reconcileOfficeDirs(beforeDir, afterDir);
  assert.equal(report.ok, false);
  assert.equal(report.hasLoss, true);
  assert.equal(report.exitCode, 1);

  assert.ok(report.categories.artifacts.losses.some(l => l.kind === 'visual_body_lost' && l.id === 'visual:vis-1'));
  assert.ok(
    report.categories.sessions.losses.some(
      l => l.kind === 'turns_lost' && l.id === `project-session:${SESSION_ID}` && l.lostTurnIds.includes('turn-2')
    )
  );
  assert.ok(
    report.categories.members.losses.some(
      l => l.kind === 'credential_lost' && l.id === 'connection:conn-1' && l.field === 'apiKey'
    )
  );
  assert.ok(report.storageLosses.some(l => l.kind === 'storage_error' && l.detail.includes('coordinator.json')));
});

test('resolves parent container layouts and CLI returns accurate exit codes and JSON output', async t => {
  const root = await makeTempDir(t);
  // Simulate parent container: <root>/mac-support/Office/state.json vs <root>/dot-home/pi/office/state.json
  const beforeContainer = path.join(root, 'mac-support');
  const afterContainer = path.join(root, 'dot-home');
  const beforeHarness = path.join(root, 'harness-before');
  const afterHarness = path.join(root, 'harness-after');

  await seedV3Office(path.join(beforeContainer, 'Office'));
  await fs.cp(path.join(beforeContainer, 'Office'), path.join(afterContainer, 'pi', 'office'), {recursive: true});

  await fs.mkdir(path.join(beforeHarness, 'outputs', 'mac-task-1'), {recursive: true});
  await fs.writeFile(path.join(beforeHarness, 'outputs', 'mac-task-1', 'final.md'), 'result\n', 'utf8');
  await fs.cp(beforeHarness, afterHarness, {recursive: true});

  // CLI clean pass -> exit 0
  const okRun = await exec(process.execPath, [
    scriptPath,
    beforeContainer,
    afterContainer,
    '--before-harness',
    beforeHarness,
    '--after-harness',
    afterHarness,
    '--json'
  ]);
  const okJson = JSON.parse(okRun.stdout);
  assert.equal(okJson.ok, true);
  assert.equal(okJson.exitCode, 0);
  assert.equal(okJson.before.layout, 'v3.0-office+harness');
  assert.ok(okJson.categories.artifacts.counts.before >= 6);

  // Delete harness output in afterHarness -> CLI exits 1
  await fs.rm(path.join(afterHarness, 'outputs', 'mac-task-1', 'final.md'));
  await assert.rejects(
    exec(process.execPath, [
      scriptPath,
      beforeContainer,
      afterContainer,
      '--before-harness',
      beforeHarness,
      '--after-harness',
      afterHarness
    ]),
    err => {
      assert.equal(err.code, 1);
      assert.match(err.stdout, /harness-output:mac-task-1\/final\.md/);
      assert.match(err.stdout, /结论：失败/);
      return true;
    }
  );

  // Missing CLI args -> exit 2
  await assert.rejects(exec(process.execPath, [scriptPath, beforeContainer]), err => {
    assert.equal(err.code, 2);
    return true;
  });
});
