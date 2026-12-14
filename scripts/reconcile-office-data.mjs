#!/usr/bin/env node
// Compare two Agent Office data directories (e.g. before upgrade vs after upgrade or rollback)
// without modifying either directory. Supports both v2.16 (+ optional Harness outputs/log.jsonl)
// and v3.0 (SQLite memory/archive + MCP servers + Coordinator + Projects + Studio + Visual objects).
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {isDeepStrictEqual, parseArgs} from 'node:util';

export const CATEGORIES = ['members', 'tasks', 'sessions', 'artifacts'];
const VISUAL_PREFIX = 'office/visuals/';
const SESSION_FILE_RE = /^[a-f\d-]{36}\.json$/i;
const SAFE_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

const USAGE = `Agent Office 数据对账工具（升级 / 回滚核验）

用法：
  node scripts/reconcile-office-data.mjs <升级前目录> <升级或回滚后目录> [选项]

选项：
  --json                     输出完整 JSON 报告
  --strict                   除数据丢失外，任何新增或字段变更也返回非零退出码
  --include-volatile         同时比对成员心跳时间（lastSeen）与瞬时状态（status）
  --before-harness <目录>     可选：额外指定升级前的 2.16 Harness 目录（含 outputs/ 或 log.jsonl）
  --after-harness <目录>      可选：额外指定升级/回滚后的 Harness 目录（含 outputs/ 或 log.jsonl）
  -h, --help                 查看帮助

退出码：
  0  未检测到数据丢失或结构版本降级（--strict 模式下表示完全一致）
  1  检测到数据丢失、结构版本降级，或 --strict 模式下存在差异
  2  参数错误、无法读取指定目录或结构版本格式错误

安全提示：请始终先复制办公室数据目录，再在副本上执行本脚本；脚本以只读方式读取，不会修改源目录。`;

function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

function fingerprintSecret(value) {
  if (typeof value !== 'string' || !value) return null;
  return sha256(value).slice(0, 12);
}

function fingerprintSecretMap(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return {present: false, fingerprint: null};
  const entries = Object.entries(map)
    .filter(([, v]) => typeof v === 'string' && v.length > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  if (!entries.length) return {present: false, fingerprint: null};
  return {present: true, fingerprint: sha256(JSON.stringify(entries)).slice(0, 12)};
}

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(k => [k, canonicalize(value[k])])
    );
  }
  return value;
}

function sortedStrings(list) {
  if (!Array.isArray(list)) return [];
  return [...list].filter(v => typeof v === 'string').sort();
}

async function statSafe(target) {
  try {
    return await fs.lstat(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

async function isFile(target) {
  const info = await statSafe(target);
  return Boolean(info?.isFile());
}

async function isDir(target) {
  const info = await statSafe(target);
  return Boolean(info?.isDirectory());
}

async function readJsonFile(filePath, {optional = true, label = filePath} = {}) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (optional && error.code === 'ENOENT') return {exists: false, data: null, error: null};
    return {exists: true, data: null, error: `${label}: ${error.message}`};
  }
  try {
    return {exists: true, data: JSON.parse(raw), error: null};
  } catch (error) {
    return {exists: true, data: null, error: `${label}: JSON 解析失败 (${error.message})`};
  }
}

async function walkFiles(rootDir, prefix = '') {
  const entries = await fs.readdir(rootDir, {withFileTypes: true}).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const out = [];
  for (const entry of entries) {
    if (entry.name === '.DS_Store' || entry.name.endsWith('.tmp')) continue;
    const full = path.join(rootDir, entry.name);
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await walkFiles(full, rel)));
    } else if (entry.isFile()) {
      const buf = await fs.readFile(full);
      out.push({relativePath: rel, size: buf.byteLength, sha256: sha256(buf), symlink: false});
    } else if (entry.isSymbolicLink()) {
      const target = await fs.readlink(full);
      out.push({relativePath: rel, size: 0, sha256: sha256('symlink:' + target), symlink: true, target});
    }
  }
  return out;
}

async function readOfficeLayout(inputDir, {harnessDir = null} = {}) {
  const resolvedInput = path.resolve(inputDir);
  const inputStat = await statSafe(resolvedInput);
  if (!inputStat?.isDirectory()) {
    throw new Error(`目录不存在或无法访问：${resolvedInput}`);
  }

  // Allow passing either the office dir itself (containing state.json) or a known parent container
  // such as ~/.agent-office, ~/.agent-office/pi, .office-local, or ~/Library/Application Support/Agent Office.
  const candidates = [
    resolvedInput,
    path.join(resolvedInput, 'Office'),
    path.join(resolvedInput, 'office'),
    path.join(resolvedInput, 'pi', 'office')
  ];
  let officeDir = null;
  for (const candidate of candidates) {
    if (await isFile(path.join(candidate, 'state.json'))) {
      officeDir = candidate;
      break;
    }
  }

  let resolvedHarness = null;
  if (harnessDir) {
    const absHarness = path.resolve(harnessDir);
    if (!(await isDir(absHarness))) throw new Error(`Harness 目录不存在或无法访问：${absHarness}`);
    resolvedHarness = absHarness;
  } else {
    const harnessCandidates = [resolvedInput, ...(officeDir && officeDir !== resolvedInput ? [officeDir] : [])];
    for (const candidate of harnessCandidates) {
      if ((await isDir(path.join(candidate, 'outputs'))) || (await isFile(path.join(candidate, 'log.jsonl')))) {
        resolvedHarness = candidate;
        break;
      }
    }
  }

  if (!officeDir && !resolvedHarness) {
    // Fallback: treat resolvedInput as an office dir if it contains recognizable subdirectories
    // (studio/, projects/, coordinator/, files/, objects/, office.sqlite).
    const markers = ['studio', 'projects', 'coordinator', 'files', 'objects', 'office.sqlite'];
    for (const marker of markers) {
      if (await statSafe(path.join(resolvedInput, marker))) {
        officeDir = resolvedInput;
        break;
      }
    }
  }

  if (!officeDir && !resolvedHarness) {
    throw new Error(
      `未在目录中识别到 Agent Office（state.json / studio / projects / office.sqlite）或 Harness（outputs / log.jsonl）数据：${resolvedInput}`
    );
  }

  const stateFile = officeDir && (await readJsonFile(path.join(officeDir, 'state.json'), {label: 'state.json'}));
  const state = stateFile?.data;
  let schemaVersion = null;
  if (state && typeof state === 'object' && !Array.isArray(state)) {
    schemaVersion = Object.hasOwn(state, 'schemaVersion') ? state.schemaVersion : 1;
    if (!Number.isSafeInteger(schemaVersion) || schemaVersion < 1) {
      throw new Error(`${officeDir}/state.json 的 schemaVersion 必须为正整数。`);
    }
  }
  const hasSqlite = Boolean(officeDir && (await isFile(path.join(officeDir, 'office.sqlite'))));
  const hasMcpServers = Boolean(officeDir && (await isFile(path.join(officeDir, 'studio', 'mcp-servers.json'))));
  let layout;
  if (!officeDir && resolvedHarness) {
    layout = 'harness-only';
  } else if (schemaVersion > 1 || hasSqlite || hasMcpServers) {
    layout = resolvedHarness ? 'v3.0-office+harness' : 'v3.0-office';
  } else {
    layout = resolvedHarness ? 'v2.16-office+harness' : 'v2.16-office';
  }

  return {
    stateFile,
    info: {
      inputDir: resolvedInput,
      officeDir,
      harnessDir: resolvedHarness,
      layout,
      schemaVersion,
      hasSqlite,
      hasMcpServers
    }
  };
}

/** Resolve directory metadata without exposing the contents of state.json. */
export async function detectOfficeLayout(inputDir, options) {
  return (await readOfficeLayout(inputDir, options)).info;
}

/**
 * Copy office.sqlite (plus -wal/-shm if present) to an isolated temp folder so WAL recovery
 * works cleanly even on chmod 500 directories without writing a single byte to the input dir.
 */
async function readSqliteReadOnly(officeDir, errors, warnings) {
  const dbPath = path.join(officeDir, 'office.sqlite');
  if (!(await isFile(dbPath))) return {memories: [], archive: [], taskArchive: []};

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-office-reconcile-db-'));
  let db = null;
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      const src = dbPath + suffix;
      if (await isFile(src)) await fs.copyFile(src, path.join(tmpDir, 'office.sqlite' + suffix));
    }
    db = new DatabaseSync(path.join(tmpDir, 'office.sqlite'));
    const tables = new Set(
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all()
        .map(row => row.name)
    );
    const memories = tables.has('memories')
      ? db
          .prepare('SELECT id, title, content, tags, source, pinned, created_at, updated_at FROM memories ORDER BY id')
          .all()
      : [];
    const archive = tables.has('archive')
      ? db.prepare('SELECT id, kind, scope, author_name, title, content, created_at FROM archive ORDER BY id').all()
      : [];
    // Finished board cards moved off the board (schemaVersion 3, scripts/task-archive.mjs).
    const taskArchive = tables.has('task_archive')
      ? db.prepare('SELECT id, card FROM task_archive ORDER BY id').all()
      : [];
    if (!tables.has('memories') || !tables.has('archive')) {
      warnings.push(`office.sqlite 缺少部分标准表（已有：${[...tables].join(', ') || '无'}）`);
    }
    return {memories, archive, taskArchive};
  } catch (error) {
    errors.push(`office.sqlite 读取失败：${error.message}`);
    return {memories: [], archive: [], taskArchive: []};
  } finally {
    try {
      db?.close();
    } catch {}
    await fs.rm(tmpDir, {recursive: true, force: true}).catch(() => {});
  }
}

function parseTags(raw) {
  if (Array.isArray(raw)) return raw.filter(v => typeof v === 'string');
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

// Board task fields compared between snapshots. `archived` tells a card on the board apart
// from one kept in the office.sqlite task archive (or a briefing attempt).
function boardTaskRecord(task, archived) {
  return {
    id: task.id,
    agentId: task.agentId ?? null,
    title: task.title ?? '',
    description: task.description ?? '',
    status: task.status ?? null,
    priority: task.priority ?? 'normal',
    progress: Number.isFinite(task.progress) ? task.progress : 0,
    result: task.result ?? '',
    requestId: task.requestId ?? null,
    briefingDate: task.briefingDate ?? null,
    briefingStage: task.briefingStage ?? null,
    briefingVersion: task.briefingVersion ?? null,
    project: task.project ? canonicalize(task.project) : null,
    created: task.created ?? task.createdAt ?? null,
    completedAt: task.completedAt ?? null,
    failedAt: task.failedAt ?? null,
    archived
  };
}

function normalizeAppearance(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const cleaned = canonicalize(value);
  return Object.keys(cleaned).length ? cleaned : null;
}

async function readHarnessLogs(harnessDir, errors) {
  const logFile = path.join(harnessDir, 'log.jsonl');
  if (!(await isFile(logFile))) return new Map();
  const grouped = new Map();
  try {
    const raw = await fs.readFile(logFile, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue; // Ignore partial trailing append, matching flow_history.py
      }
      if (!row || typeof row !== 'object' || typeof row.task_id !== 'string' || !SAFE_ID_RE.test(row.task_id)) continue;
      if (!grouped.has(row.task_id)) grouped.set(row.task_id, []);
      grouped.get(row.task_id).push(row);
    }
  } catch (error) {
    errors.push(`log.jsonl: ${error.message}`);
  }
  return grouped;
}

/**
 * Load a normalized read-only snapshot of an Agent Office directory (v2.16 or v3.0) and optional Harness sidecar.
 */
export async function loadOfficeSnapshot(inputDir, {harnessDir = null, includeVolatile = false} = {}) {
  const {info, stateFile} = await readOfficeLayout(inputDir, {harnessDir});
  const warnings = [];
  const errors = [];
  const categories = {
    members: new Map(),
    tasks: new Map(),
    sessions: new Map(),
    artifacts: new Map()
  };

  const ensureMember = id => {
    const key = `member:${id}`;
    if (!categories.members.has(key)) {
      categories.members.set(key, {
        id,
        name: null,
        model: null,
        role: null,
        seatId: null,
        color: null,
        officeNotes: '',
        officeProfile: false,
        managedDisabled: false,
        completed: 0,
        appearance: null,
        instructions: '',
        connectionId: null,
        enabled: true,
        mcpTools: [],
        usage: null,
        inState: false,
        inStudio: false
      });
    }
    return categories.members.get(key);
  };

  const consumedObjectFiles = new Set();

  if (info.officeDir) {
    const dir = info.officeDir;

    // 1. state.json (Worker / localBucket office/state-v2.json)
    if (stateFile.error) {
      errors.push(stateFile.error);
    } else if (info.schemaVersion !== null) {
      const state = stateFile.data;

      // 1a. state.json#agents -> members
      for (const agent of Array.isArray(state.agents) ? state.agents : []) {
        if (!agent || typeof agent.id !== 'string') continue;
        const rec = ensureMember(agent.id);
        rec.inState = true;
        rec.name = agent.name ?? null;
        rec.model = agent.model ?? null;
        rec.role = agent.role ?? null;
        rec.seatId = agent.seatId ?? null;
        rec.color = agent.color ?? null;
        rec.officeNotes = agent.officeNotes ?? '';
        rec.officeProfile = Boolean(agent.officeProfile);
        rec.managedDisabled = Boolean(agent.managedDisabled);
        rec.completed = Number.isFinite(agent.completed) ? agent.completed : 0;
        rec.appearance = normalizeAppearance(agent.appearance);
        if (includeVolatile) {
          rec.status = agent.status ?? null;
          rec.lastSeen = agent.lastSeen ?? null;
        }
      }

      // 1b. state.json#tasks -> tasks
      const seenTaskIds = new Set();
      for (const task of Array.isArray(state.tasks) ? state.tasks : []) {
        if (!task || typeof task.id !== 'string') continue;
        seenTaskIds.add(task.id);
        categories.tasks.set(`task:${task.id}`, boardTaskRecord(task, false));
      }

      // 1c. state.json#briefings -> tasks (plus archived briefing stage tasks)
      for (const briefing of Array.isArray(state.briefings) ? state.briefings : []) {
        if (!briefing || typeof briefing.date !== 'string') continue;
        const sources = Array.isArray(briefing.sources) ? briefing.sources : [];
        const drafts = Array.isArray(briefing.drafts) ? briefing.drafts : [];
        const reviews = Array.isArray(briefing.reviews) ? briefing.reviews : [];
        const attempts = Array.isArray(briefing.attempts) ? briefing.attempts : [];
        categories.tasks.set(`briefing:${briefing.date}`, {
          date: briefing.date,
          deadline: briefing.deadline ?? null,
          status: briefing.status ?? null,
          roles: briefing.roles ? canonicalize(briefing.roles) : null,
          taskId: briefing.taskId ?? null,
          sourceCount: sources.length,
          sourcesSha256: sources.length ? sha256(JSON.stringify(canonicalize(sources))) : null,
          draftCount: drafts.length,
          draftsSha256: drafts.length ? sha256(JSON.stringify(canonicalize(drafts))) : null,
          reviewCount: reviews.length,
          attemptCount: attempts.length,
          approvedVersion: briefing.approvedVersion ?? null,
          deliveryKey: briefing.deliveryKey ?? null,
          deliveredAt: briefing.deliveredAt ?? null,
          receipt: briefing.receipt ?? null,
          failure: briefing.failure ? canonicalize(briefing.failure) : null
        });
        for (const attempt of attempts) {
          const archivedTask = attempt?.archivedTask;
          if (!archivedTask || typeof archivedTask.id !== 'string' || seenTaskIds.has(archivedTask.id)) continue;
          seenTaskIds.add(archivedTask.id);
          categories.tasks.set(`task:${archivedTask.id}`, {
            id: archivedTask.id,
            agentId: archivedTask.agentId ?? null,
            title: archivedTask.title ?? '',
            description: archivedTask.description ?? '',
            status: archivedTask.status ?? null,
            priority: archivedTask.priority ?? 'normal',
            progress: Number.isFinite(archivedTask.progress) ? archivedTask.progress : 0,
            result: archivedTask.result ?? '',
            requestId: archivedTask.requestId ?? null,
            briefingDate: archivedTask.briefingDate ?? briefing.date,
            briefingStage: archivedTask.briefingStage ?? attempt.stage ?? null,
            briefingVersion: archivedTask.briefingVersion ?? attempt.version ?? null,
            project: archivedTask.project ? canonicalize(archivedTask.project) : null,
            created: archivedTask.created ?? archivedTask.createdAt ?? null,
            completedAt: archivedTask.completedAt ?? null,
            failedAt: archivedTask.failedAt ?? null,
            archived: true
          });
        }
      }

      // 1d. state.json#messages (1:1 private chats) -> sessions
      for (const msg of Array.isArray(state.messages) ? state.messages : []) {
        if (!msg || typeof msg.id !== 'string') continue;
        categories.sessions.set(`chat:${msg.id}`, {
          id: msg.id,
          agentId: msg.agentId ?? null,
          role: msg.role ?? null,
          content: msg.content ?? '',
          replyId: msg.replyId ?? null,
          createdAt: msg.createdAt ?? null
        });
      }

      // 1e. state.json#channelMessages (group channel) -> sessions
      for (const msg of Array.isArray(state.channelMessages) ? state.channelMessages : []) {
        if (!msg || typeof msg.id !== 'string') continue;
        categories.sessions.set(`channel:${msg.id}`, {
          id: msg.id,
          sequence: msg.sequence ?? null,
          authorType: msg.authorType ?? null,
          authorId: msg.authorId ?? null,
          authorName: msg.authorName ?? '',
          content: msg.content ?? '',
          mentions: sortedStrings(msg.mentions),
          replyTo: msg.replyTo ?? null,
          taskId: msg.taskId ?? null,
          createdAt: msg.createdAt ?? null
        });
      }

      // 1f. state.json#visuals + objects/office%2Fvisuals%2F<id>.json -> artifacts
      const objectsDir = path.join(dir, 'objects');
      for (const visual of Array.isArray(state.visuals) ? state.visuals : []) {
        if (!visual || typeof visual.id !== 'string') continue;
        const encodedFile = encodeURIComponent(`${VISUAL_PREFIX}${visual.id}.json`);
        const objectPath = path.join(objectsDir, encodedFile);
        let bodyContent;
        const bodyRes = await readJsonFile(objectPath, {optional: true, label: `objects/${encodedFile}`});
        if (bodyRes.exists) {
          consumedObjectFiles.add(encodedFile);
          if (bodyRes.error) {
            errors.push(bodyRes.error);
          } else if (typeof bodyRes.data?.content === 'string') {
            bodyContent = bodyRes.data.content;
          }
        }
        // Fallback for pre-2.4 inline visual content
        if (bodyContent === undefined && typeof visual.content === 'string') {
          bodyContent = visual.content;
        }
        const hasBody = typeof bodyContent === 'string';
        categories.artifacts.set(`visual:${visual.id}`, {
          id: visual.id,
          agentId: visual.agentId ?? null,
          agentName: visual.agentName ?? '',
          title: visual.title ?? '',
          kind: visual.kind ?? null,
          summary: visual.summary ?? '',
          taskId: visual.taskId ?? null,
          messageId: visual.messageId ?? null,
          hasBody,
          bodyBytes: hasBody ? Buffer.byteLength(bodyContent, 'utf8') : 0,
          bodySha256: hasBody ? sha256(bodyContent) : null,
          createdAt: visual.createdAt ?? null
        });
      }

      // 1g. state.json#steps -> artifacts
      for (const step of Array.isArray(state.steps) ? state.steps : []) {
        if (!step || typeof step.id !== 'string') continue;
        categories.artifacts.set(`step:${step.id}`, {
          id: step.id,
          sequence: step.sequence ?? null,
          agentId: step.agentId ?? null,
          agentName: step.agentName ?? '',
          title: step.title ?? '',
          status: step.status ?? null,
          detail: step.detail ?? '',
          toolName: step.toolName ?? '',
          taskId: step.taskId ?? null,
          messageId: step.messageId ?? null,
          createdAt: step.createdAt ?? null
        });
      }
    } else if (!stateFile.exists) {
      warnings.push('未找到 state.json');
    } else {
      errors.push('state.json 顶层必须为对象');
    }

    // 2. Remaining unreferenced files in objects/ -> artifacts
    const objectsDir = path.join(dir, 'objects');
    if (await isDir(objectsDir)) {
      const objectEntries = await fs.readdir(objectsDir, {withFileTypes: true});
      objectEntries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of objectEntries) {
        if (!entry.isFile() || entry.name.endsWith('.tmp') || consumedObjectFiles.has(entry.name)) continue;
        let decoded = entry.name;
        try {
          decoded = decodeURIComponent(entry.name);
        } catch {}
        const buf = await fs.readFile(path.join(objectsDir, entry.name));
        categories.artifacts.set(`object:${decoded}`, {
          key: decoded,
          size: buf.byteLength,
          sha256: sha256(buf)
        });
      }
    }

    // 3. studio/ (profiles.json, usage.json, pi-model.json, mcp-servers.json) -> members
    const studioDir = path.join(dir, 'studio');
    if (await isDir(studioDir)) {
      const profilesRes = await readJsonFile(path.join(studioDir, 'profiles.json'), {
        optional: true,
        label: 'studio/profiles.json'
      });
      if (profilesRes.error) {
        errors.push(profilesRes.error);
      } else if (profilesRes.exists && profilesRes.data && typeof profilesRes.data === 'object') {
        const profiles = profilesRes.data;
        if (profiles.builtin && typeof profiles.builtin === 'object') {
          const rec = ensureMember('pi-local');
          rec.inStudio = true;
          rec.name ??= profiles.builtin.name ?? 'Pi（本机）';
          rec.role ??= profiles.builtin.role ?? null;
          if (profiles.builtin.name && profiles.builtin.name !== rec.name) rec.studioName = profiles.builtin.name;
          if (profiles.builtin.role && profiles.builtin.role !== rec.role) rec.studioRole = profiles.builtin.role;
          rec.instructions = profiles.builtin.instructions ?? '';
          rec.connectionId ??= 'local';
        }
        for (const agent of Array.isArray(profiles.agents) ? profiles.agents : []) {
          if (!agent || typeof agent.id !== 'string') continue;
          const rec = ensureMember(agent.id);
          rec.inStudio = true;
          rec.name ??= agent.name ?? null;
          rec.role ??= agent.role ?? null;
          if (agent.name && agent.name !== rec.name) rec.studioName = agent.name;
          if (agent.role && agent.role !== rec.role) rec.studioRole = agent.role;
          rec.instructions = agent.instructions ?? '';
          rec.connectionId = agent.connectionId ?? null;
          // Version 1 profiles predating `enabled` treated omitted enabled as true (agent-studio.mjs:167)
          rec.enabled = agent.enabled ?? true;
          rec.mcpTools = sortedStrings(agent.mcpTools);
          if (!rec.appearance && agent.appearance) rec.appearance = normalizeAppearance(agent.appearance);
        }
        for (const conn of Array.isArray(profiles.connections) ? profiles.connections : []) {
          if (!conn || typeof conn.id !== 'string') continue;
          categories.members.set(`connection:${conn.id}`, {
            id: conn.id,
            name: conn.name ?? '',
            baseUrl: conn.baseUrl ?? '',
            model: conn.model ?? '',
            hasApiKey: Boolean(conn.apiKey),
            apiKeyFingerprint: fingerprintSecret(conn.apiKey)
          });
        }
      }

      const usageRes = await readJsonFile(path.join(studioDir, 'usage.json'), {
        optional: true,
        label: 'studio/usage.json'
      });
      if (usageRes.error) {
        errors.push(usageRes.error);
      } else if (
        usageRes.exists &&
        usageRes.data &&
        typeof usageRes.data === 'object' &&
        !Array.isArray(usageRes.data)
      ) {
        for (const [agentId, entry] of Object.entries(usageRes.data)) {
          if (!entry || typeof entry !== 'object') continue;
          const normalizedUsage = {
            input: Number(entry.input) || 0,
            output: Number(entry.output) || 0,
            calls: Number(entry.calls) || 0
          };
          if (categories.members.has(`member:${agentId}`)) {
            categories.members.get(`member:${agentId}`).usage = normalizedUsage;
          } else {
            categories.members.set(`usage:${agentId}`, {agentId, ...normalizedUsage});
          }
        }
      }

      const piModelRes = await readJsonFile(path.join(studioDir, 'pi-model.json'), {
        optional: true,
        label: 'studio/pi-model.json'
      });
      if (piModelRes.error) {
        errors.push(piModelRes.error);
      } else if (piModelRes.exists && piModelRes.data && typeof piModelRes.data === 'object') {
        categories.members.set('config:pi-model', {
          file: piModelRes.data.file ?? null,
          url: piModelRes.data.url ?? null,
          model: piModelRes.data.model ?? null
        });
      }

      const mcpRes = await readJsonFile(path.join(studioDir, 'mcp-servers.json'), {
        optional: true,
        label: 'studio/mcp-servers.json'
      });
      if (mcpRes.error) {
        errors.push(mcpRes.error);
      } else if (mcpRes.exists && mcpRes.data && typeof mcpRes.data === 'object') {
        for (const srv of Array.isArray(mcpRes.data.servers) ? mcpRes.data.servers : []) {
          if (!srv || typeof srv.id !== 'string') continue;
          const headersInfo = fingerprintSecretMap(srv.headers);
          const envInfo = fingerprintSecretMap(srv.env);
          categories.members.set(`mcp-server:${srv.id}`, {
            id: srv.id,
            name: srv.name ?? '',
            transport: srv.transport ?? null,
            url: srv.url ?? null,
            command: srv.command ?? null,
            args: Array.isArray(srv.args) ? srv.args : [],
            enabled: srv.enabled !== false,
            toolNames: sortedStrings((srv.tools || []).map(t => t?.name)),
            hasHeaders: headersInfo.present,
            headersFingerprint: headersInfo.fingerprint,
            hasEnv: envInfo.present,
            envFingerprint: envInfo.fingerprint
          });
        }
      }
    }

    // 4. projects/ (<uuid>.json -> sessions, test-evidence/*.json -> artifacts)
    const projectsDir = path.join(dir, 'projects');
    if (await isDir(projectsDir)) {
      const entries = await fs.readdir(projectsDir, {withFileTypes: true});
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (!entry.isFile() || !SESSION_FILE_RE.test(entry.name)) continue;
        const sessionRes = await readJsonFile(path.join(projectsDir, entry.name), {
          optional: false,
          label: `projects/${entry.name}`
        });
        if (sessionRes.error) {
          errors.push(sessionRes.error);
          continue;
        }
        const s = sessionRes.data;
        if (!s || typeof s.id !== 'string' || !Array.isArray(s.turns)) {
          errors.push(`projects/${entry.name}: 项目会话结构无效`);
          continue;
        }
        const turnIds = s.turns.map((t, idx) => (typeof t?.id === 'string' && t.id ? t.id : `turn-${idx}`));
        const canonicalTurns = s.turns.map(t => ({
          id: t?.id ?? null,
          prompt: t?.prompt ?? '',
          reply: t?.reply ?? '',
          error: t?.error ?? '',
          status: t?.status ?? null,
          plan: t?.plan ?? null,
          changes: Array.isArray(t?.changes) ? canonicalize(t.changes) : [],
          reviews: Array.isArray(t?.reviews) ? canonicalize(t.reviews) : [],
          checks: Array.isArray(t?.checks) ? canonicalize(t.checks) : []
        }));
        categories.sessions.set(`project-session:${s.id}`, {
          id: s.id,
          agentId: s.agentId ?? 'pi-local',
          title: s.title ?? '',
          engine: s.engine ?? 'member',
          autoTest: Boolean(s.autoTest),
          projectPath: s.projectPath ?? null,
          status: s.status ?? null,
          turnCount: s.turns.length,
          turnIds,
          turnsSha256: sha256(JSON.stringify(canonicalTurns)),
          updatedAt: s.updatedAt ?? null
        });
      }

      const evidenceDir = path.join(projectsDir, 'test-evidence');
      if (await isDir(evidenceDir)) {
        const evEntries = await fs.readdir(evidenceDir, {withFileTypes: true});
        evEntries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of evEntries) {
          if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.endsWith('.tmp')) continue;
          const evRes = await readJsonFile(path.join(evidenceDir, entry.name), {
            optional: false,
            label: `projects/test-evidence/${entry.name}`
          });
          if (evRes.error) {
            errors.push(evRes.error);
            continue;
          }
          const ev = evRes.data;
          const sid = ev?.sessionId || entry.name.replace(/\.json$/, '');
          categories.artifacts.set(`test-evidence:${sid}`, {
            runId: ev?.id ?? null,
            sessionId: sid,
            status: ev?.status ?? null,
            exitCode: ev?.exitCode ?? null,
            revision: ev?.revision ?? null,
            snapshot: ev?.snapshot ?? null,
            startedAt: ev?.startedAt ?? null,
            finishedAt: ev?.finishedAt ?? null
          });
        }
      }
    }

    // 5. coordinator/coordinator.json -> tasks (goals & DAG nodes) + artifacts (deliverables)
    const coordRes = await readJsonFile(path.join(dir, 'coordinator', 'coordinator.json'), {
      optional: true,
      label: 'coordinator/coordinator.json'
    });
    if (coordRes.error) {
      errors.push(coordRes.error);
    } else if (coordRes.exists && coordRes.data && typeof coordRes.data === 'object') {
      for (const wf of Array.isArray(coordRes.data.workflows) ? coordRes.data.workflows : []) {
        if (!wf || typeof wf.id !== 'string') continue;
        const wfTasks = Array.isArray(wf.tasks) ? wf.tasks : [];
        categories.tasks.set(`goal:${wf.id}`, {
          id: wf.id,
          goal: wf.goal ?? '',
          status: wf.status ?? null,
          token_budget: wf.token_budget ?? null,
          tokens_used: wf.tokens_used ?? 0,
          project_path: wf.project_path ?? null,
          plan_version: wf.plan_version ?? 0,
          taskCount: wfTasks.length,
          reason: wf.reason ?? ''
        });
        for (const t of wfTasks) {
          if (!t || typeof t.id !== 'string') continue;
          const hasArtifact = typeof t.artifact === 'string' && t.artifact.length > 0;
          const artifactSha = hasArtifact ? sha256(t.artifact) : null;
          categories.tasks.set(`goal-task:${wf.id}/${t.id}`, {
            goalId: wf.id,
            id: t.id,
            title: t.title ?? '',
            agent: t.agent ?? null,
            mode: t.mode ?? 'text',
            status: t.status ?? null,
            depends_on: sortedStrings(t.depends_on),
            acceptance_criteria: Array.isArray(t.acceptance_criteria) ? t.acceptance_criteria : [],
            max_attempts: t.max_attempts ?? null,
            attempts: t.attempts ?? 0,
            token_budget: t.token_budget ?? null,
            tokens_used: t.tokens_used ?? 0,
            reviewer: t.reviewer ?? null,
            feedback: t.feedback ?? '',
            hasArtifact,
            artifactSha256: artifactSha
          });
          if (hasArtifact) {
            categories.artifacts.set(`coordinator-artifact:${wf.id}/${t.id}`, {
              goalId: wf.id,
              taskId: t.id,
              title: t.title ?? '',
              agent: t.agent ?? null,
              status: t.status ?? null,
              bytes: Buffer.byteLength(t.artifact, 'utf8'),
              sha256: artifactSha
            });
          }
        }
      }
    }

    // 6. files/<memberId>/<relativePath> -> artifacts
    const filesDir = path.join(dir, 'files');
    if (await isDir(filesDir)) {
      const memberFiles = await walkFiles(filesDir);
      for (const file of memberFiles) {
        const slash = file.relativePath.indexOf('/');
        const memberId = slash === -1 ? '' : file.relativePath.slice(0, slash);
        const relPath = slash === -1 ? file.relativePath : file.relativePath.slice(slash + 1);
        categories.artifacts.set(`file:${file.relativePath}`, {
          memberId,
          relativePath: relPath,
          size: file.size,
          sha256: file.sha256
        });
      }
    }

    // 7. office.sqlite (v3.0 team memories + archive)
    const {memories, archive, taskArchive} = await readSqliteReadOnly(dir, errors, warnings);
    // An archived board task is present, not lost: it keeps its original card in task_archive.
    // A card still on the board wins over an archive row left by an interrupted migration.
    for (const row of taskArchive) {
      if (!row || typeof row.id !== 'string' || categories.tasks.has(`task:${row.id}`)) continue;
      let card;
      try {
        card = JSON.parse(row.card);
      } catch {
        errors.push(`office.sqlite 任务归档 ${row.id} 无法解析`);
        continue;
      }
      categories.tasks.set(`task:${row.id}`, boardTaskRecord({...card, id: row.id}, true));
    }
    for (const mem of memories) {
      if (!mem || typeof mem.id !== 'string') continue;
      categories.sessions.set(`memory:${mem.id}`, {
        id: mem.id,
        title: mem.title ?? '',
        content: mem.content ?? '',
        tags: parseTags(mem.tags),
        source: mem.source ?? '',
        pinned: Boolean(mem.pinned),
        createdAt: mem.created_at ?? null,
        updatedAt: mem.updated_at ?? null
      });
    }
    for (const row of archive) {
      if (!row || typeof row.id !== 'string') continue;
      const kind = row.kind || '';
      if (kind === 'chat') {
        const canonicalId = row.id.startsWith('chat:') ? row.id : `chat:${row.id}`;
        if (!categories.sessions.has(canonicalId)) {
          categories.sessions.set(canonicalId, {
            id: canonicalId.slice('chat:'.length),
            agentId: row.scope ?? null,
            authorName: row.author_name ?? '',
            content: row.content ?? '',
            createdAt: row.created_at ?? null,
            archivedOnly: true
          });
        }
      } else if (kind === 'channel') {
        const canonicalId = row.id.startsWith('channel:') ? row.id : `channel:${row.id}`;
        if (!categories.sessions.has(canonicalId)) {
          categories.sessions.set(canonicalId, {
            id: canonicalId.slice('channel:'.length),
            authorName: row.author_name ?? '',
            content: row.content ?? '',
            createdAt: row.created_at ?? null,
            archivedOnly: true
          });
        }
      } else if (kind === 'visual') {
        const canonicalId = row.id.startsWith('visual:') ? row.id : `visual:${row.id}`;
        if (!categories.artifacts.has(canonicalId)) {
          const text = row.content ?? '';
          categories.artifacts.set(canonicalId, {
            id: canonicalId.slice('visual:'.length),
            agentId: row.scope ?? null,
            agentName: row.author_name ?? '',
            title: row.title ?? '',
            summary: text,
            hasBody: text.length > 0,
            bodyBytes: Buffer.byteLength(text, 'utf8'),
            bodySha256: text.length > 0 ? sha256(text) : null,
            createdAt: row.created_at ?? null,
            archivedOnly: true
          });
        }
      } else if (kind === 'step') {
        const canonicalId = row.id.startsWith('step:') ? row.id : `step:${row.id}`;
        if (!categories.artifacts.has(canonicalId)) {
          categories.artifacts.set(canonicalId, {
            id: canonicalId.slice('step:'.length),
            agentId: row.scope ?? null,
            agentName: row.author_name ?? '',
            title: row.title ?? '',
            detail: row.content ?? '',
            createdAt: row.created_at ?? null,
            archivedOnly: true
          });
        }
      } else {
        categories.sessions.set(`archive:${row.id}`, {
          id: row.id,
          kind,
          scope: row.scope ?? '',
          authorName: row.author_name ?? '',
          title: row.title ?? '',
          content: row.content ?? '',
          createdAt: row.created_at ?? null
        });
      }
    }
  }

  // 8. Harness 2.16 sidecar (outputs/ + log.jsonl)
  if (info.harnessDir) {
    const outputsDir = path.join(info.harnessDir, 'outputs');
    if (await isDir(outputsDir)) {
      const outputFiles = await walkFiles(outputsDir);
      for (const file of outputFiles) {
        const slash = file.relativePath.indexOf('/');
        const runId = slash === -1 ? '' : file.relativePath.slice(0, slash);
        const relPath = slash === -1 ? file.relativePath : file.relativePath.slice(slash + 1);
        categories.artifacts.set(`harness-output:${file.relativePath}`, {
          runId,
          relativePath: relPath,
          size: file.size,
          sha256: file.sha256
        });
      }
    }

    const logsByTask = await readHarnessLogs(info.harnessDir, errors);
    for (const [taskId, entries] of logsByTask.entries()) {
      let mode = null;
      let demo = false;
      let status = 'started';
      let finalOutput = null;
      for (const entry of entries) {
        if (entry.demo === true) demo = true;
        if (entry.event === 'opened' && typeof entry.mode === 'string') mode = entry.mode;
        if (entry.event === 'finished') {
          status = 'done';
          if (typeof entry.output === 'string') finalOutput = entry.output;
        } else if (entry.event === 'exhausted') {
          status = 'blocked';
        } else if (entry.event === 'failed') {
          status = 'failed';
        }
      }
      categories.tasks.set(`harness-run:${taskId}`, {
        taskId,
        mode,
        demo,
        status,
        eventCount: entries.length,
        finalOutput
      });
    }
  }

  return {
    inputDir: info.inputDir,
    resolvedDir: info.officeDir || info.harnessDir,
    officeDir: info.officeDir,
    schemaVersion: info.schemaVersion,
    harnessDir: info.harnessDir,
    layout: info.layout,
    warnings,
    errors,
    categories
  };
}

function diffRecords(beforeRec, afterRec, ignored = []) {
  const keys = new Set([...Object.keys(beforeRec), ...Object.keys(afterRec)]);
  const fields = [];
  for (const field of [...keys].sort()) {
    if (ignored.includes(field)) continue;
    const a = beforeRec[field];
    const b = afterRec[field];
    if (!isDeepStrictEqual(a, b)) {
      fields.push({field, before: a, after: b});
    }
  }
  return fields;
}

function detectPayloadLosses(category, id, beforeRec, afterRec) {
  const losses = [];
  if (category === 'artifacts' && id.startsWith('visual:')) {
    if (beforeRec.hasBody && !afterRec.hasBody) {
      losses.push({kind: 'visual_body_lost', id, detail: '成果正文文件（objects/ 或内联内容）在变更后缺失'});
    }
  }
  if (category === 'sessions' && id.startsWith('project-session:')) {
    const afterIds = new Set(afterRec.turnIds || []);
    const lostTurnIds = (beforeRec.turnIds || []).filter(tid => !afterIds.has(tid));
    if (lostTurnIds.length) {
      losses.push({
        kind: 'turns_lost',
        id,
        lostTurnIds,
        detail: `项目会话丢失 ${lostTurnIds.length} 轮历史（${lostTurnIds.join(', ')}）`
      });
    }
  }
  if (category === 'tasks' && id.startsWith('briefing:')) {
    if ((afterRec.sourceCount || 0) < (beforeRec.sourceCount || 0)) {
      losses.push({kind: 'briefing_history_lost', id, detail: '晨报选题来源数量减少'});
    }
    if ((afterRec.draftCount || 0) < (beforeRec.draftCount || 0)) {
      losses.push({kind: 'briefing_history_lost', id, detail: '晨报稿件版本数量减少'});
    }
    if ((afterRec.reviewCount || 0) < (beforeRec.reviewCount || 0)) {
      losses.push({kind: 'briefing_history_lost', id, detail: '晨报审核记录数量减少'});
    }
    if (beforeRec.receipt && !afterRec.receipt) {
      losses.push({kind: 'briefing_history_lost', id, detail: '晨报投递回执丢失'});
    }
  }
  if (category === 'members' && id.startsWith('connection:')) {
    if (beforeRec.hasApiKey && !afterRec.hasApiKey) {
      losses.push({kind: 'credential_lost', id, field: 'apiKey', detail: '模型连接原有 API Key 在变更后丢失'});
    }
  }
  if (category === 'members' && id.startsWith('mcp-server:')) {
    if (beforeRec.hasHeaders && !afterRec.hasHeaders) {
      losses.push({kind: 'credential_lost', id, field: 'headers', detail: '外部 MCP 服务认证请求头丢失'});
    }
    if (beforeRec.hasEnv && !afterRec.hasEnv) {
      losses.push({kind: 'credential_lost', id, field: 'env', detail: '外部 MCP 服务环境变量丢失'});
    }
  }
  return losses;
}

/**
 * Reconcile two loaded snapshots and compute counts, missing IDs on either side, changed fields, and losses.
 */
export function reconcileSnapshots(beforeSnapshot, afterSnapshot, {strict = false} = {}) {
  const categoryReports = {};
  let totalLosses = 0;
  const beforeVersion = beforeSnapshot.schemaVersion;
  const afterVersion = afterSnapshot.schemaVersion;
  const comparable = Number.isInteger(beforeVersion) && Number.isInteger(afterVersion);
  const schemaDowngrade = comparable && afterVersion < beforeVersion;
  let hasAnyDiff = comparable && beforeVersion !== afterVersion;

  for (const category of CATEGORIES) {
    const beforeMap = beforeSnapshot.categories[category];
    const afterMap = afterSnapshot.categories[category];

    const beforeIds = [...beforeMap.keys()].sort();
    const afterIds = [...afterMap.keys()].sort();
    const missingInAfter = beforeIds.filter(id => !afterMap.has(id));
    const missingInBefore = afterIds.filter(id => !beforeMap.has(id));
    const commonIds = beforeIds.filter(id => afterMap.has(id));

    const changed = [];
    const losses = missingInAfter.map(id => ({kind: 'missing_id', id, detail: '变更后缺失该记录'}));

    // Moving a finished card from the board into the task archive is neither a loss nor a change.
    let archivedNow = 0;
    for (const id of commonIds) {
      const beforeRec = beforeMap.get(id);
      const afterRec = afterMap.get(id);
      const moved = category === 'tasks' && id.startsWith('task:') && afterRec.archived && !beforeRec.archived;
      if (moved) archivedNow++;
      const fields = diffRecords(beforeRec, afterRec, moved ? ['archived'] : []);
      if (fields.length) changed.push({id, fields});
      losses.push(...detectPayloadLosses(category, id, beforeRec, afterRec));
    }

    if (missingInAfter.length || missingInBefore.length || changed.length) hasAnyDiff = true;
    totalLosses += losses.length;

    categoryReports[category] = {
      counts: {
        before: beforeIds.length,
        after: afterIds.length,
        delta: afterIds.length - beforeIds.length,
        common: commonIds.length,
        missingInAfter: missingInAfter.length,
        missingInBefore: missingInBefore.length,
        changed: changed.length,
        intact: commonIds.length - changed.length,
        ...(category === 'tasks' && {
          archived: afterIds.filter(id => id.startsWith('task:') && afterMap.get(id).archived).length,
          archivedNow
        })
      },
      missingInAfter,
      missingInBefore,
      changed,
      losses
    };
  }

  // Any newly introduced unreadable/corrupt storage file in `after` is treated as a loss.
  const beforeErrorSet = new Set(beforeSnapshot.errors);
  const newAfterErrors = afterSnapshot.errors.filter(err => !beforeErrorSet.has(err));
  const storageLosses = newAfterErrors.map(detail => ({kind: 'storage_error', detail}));
  totalLosses += storageLosses.length;
  if (storageLosses.length) hasAnyDiff = true;

  const hasLoss = totalLosses > 0;
  const ok = !hasLoss && !schemaDowngrade && (!strict || !hasAnyDiff);

  return {
    ok,
    strict,
    hasLoss,
    hasAnyDiff,
    schemaDowngrade,
    lossCount: totalLosses,
    exitCode: ok ? 0 : 1,
    storageLosses,
    before: {
      inputDir: beforeSnapshot.inputDir,
      resolvedDir: beforeSnapshot.resolvedDir,
      officeDir: beforeSnapshot.officeDir,
      harnessDir: beforeSnapshot.harnessDir,
      layout: beforeSnapshot.layout,
      schemaVersion: beforeVersion,
      warnings: beforeSnapshot.warnings,
      errors: beforeSnapshot.errors
    },
    after: {
      inputDir: afterSnapshot.inputDir,
      resolvedDir: afterSnapshot.resolvedDir,
      officeDir: afterSnapshot.officeDir,
      harnessDir: afterSnapshot.harnessDir,
      layout: afterSnapshot.layout,
      schemaVersion: afterVersion,
      warnings: afterSnapshot.warnings,
      errors: afterSnapshot.errors
    },
    categories: categoryReports
  };
}

export async function reconcileOfficeDirs(
  beforeDir,
  afterDir,
  {beforeHarness = null, afterHarness = null, strict = false, includeVolatile = false} = {}
) {
  const [beforeSnapshot, afterSnapshot] = await Promise.all([
    loadOfficeSnapshot(beforeDir, {harnessDir: beforeHarness, includeVolatile}),
    loadOfficeSnapshot(afterDir, {harnessDir: afterHarness, includeVolatile})
  ]);
  return reconcileSnapshots(beforeSnapshot, afterSnapshot, {strict});
}

function previewValue(value) {
  if (value === undefined) return '(无)';
  if (value === null) return 'null';
  const raw = typeof value === 'string' ? JSON.stringify(value) : JSON.stringify(value);
  return raw.length > 100 ? raw.slice(0, 97) + '...' : raw;
}

const CATEGORY_LABELS = {
  members: 'members（成员与工作室配置）',
  tasks: 'tasks（任务 / 卡片 / 晨报 / Coordinator 目标）',
  sessions: 'sessions（项目会话 / 私聊 / 群聊 / 团队记忆）',
  artifacts: 'artifacts（成果 / 成员文件 / 执行记录 / 测试回执 / Harness 输出）'
};

export function formatReport(report) {
  const lines = [];
  lines.push('=== Agent Office 数据对账报告 ===');
  lines.push(`升级前（before）: ${report.before.resolvedDir}  [${report.before.layout}]`);
  lines.push(`  schemaVersion = ${report.before.schemaVersion ?? '未知'}`);
  if (report.before.harnessDir && report.before.harnessDir !== report.before.resolvedDir) {
    lines.push(`  Harness 目录  : ${report.before.harnessDir}`);
  }
  lines.push(`变更后（after） : ${report.after.resolvedDir}  [${report.after.layout}]`);
  lines.push(`  schemaVersion = ${report.after.schemaVersion ?? '未知'}`);
  if (report.after.harnessDir && report.after.harnessDir !== report.after.resolvedDir) {
    lines.push(`  Harness 目录  : ${report.after.harnessDir}`);
  }
  lines.push('');

  lines.push('分类汇总：');
  lines.push('  类别        | 变更前 | 变更后 | 变更后缺失(丢失) | 仅变更后存在(新增) | 字段变更 | 丢失项');
  lines.push('  ------------|--------|--------|------------------|--------------------|----------|-------');
  for (const category of CATEGORIES) {
    const c = report.categories[category].counts;
    const lossN = report.categories[category].losses.length;
    lines.push(
      `  ${category.padEnd(11)} | ${String(c.before).padStart(6)} | ${String(c.after).padStart(6)} | ${String(c.missingInAfter).padStart(16)} | ${String(c.missingInBefore).padStart(18)} | ${String(c.changed).padStart(8)} | ${String(lossN).padStart(6)}`
    );
  }

  const taskCounts = report.categories.tasks?.counts;
  if (taskCounts?.archived)
    lines.push(
      `  其中任务归档 ${taskCounts.archived} 项（本次移入 ${taskCounts.archivedNow} 项），已计入变更后，不算丢失。`
    );

  for (const category of CATEGORIES) {
    const section = report.categories[category];
    const hasDetails =
      section.missingInAfter.length ||
      section.missingInBefore.length ||
      section.changed.length ||
      section.losses.length;
    if (!hasDetails) continue;
    lines.push('');
    lines.push(`--- ${CATEGORY_LABELS[category]} ---`);
    if (section.missingInAfter.length) {
      lines.push(`  变更后缺失（丢失，共 ${section.missingInAfter.length} 项）：`);
      for (const id of section.missingInAfter) lines.push(`    - ${id}`);
    }
    if (section.missingInBefore.length) {
      lines.push(`  仅变更后存在（新增，共 ${section.missingInBefore.length} 项）：`);
      for (const id of section.missingInBefore) lines.push(`    + ${id}`);
    }
    if (section.changed.length) {
      lines.push(`  字段变更（共 ${section.changed.length} 项）：`);
      for (const item of section.changed) {
        lines.push(`    ~ ${item.id}`);
        for (const diff of item.fields) {
          lines.push(`        ${diff.field}: ${previewValue(diff.before)} -> ${previewValue(diff.after)}`);
        }
      }
    }
    const payloadLosses = section.losses.filter(l => l.kind !== 'missing_id');
    if (payloadLosses.length) {
      lines.push(`  内容/完整性丢失（共 ${payloadLosses.length} 项）：`);
      for (const loss of payloadLosses) {
        lines.push(`    ! ${loss.id}: ${loss.detail}`);
      }
    }
  }

  if (report.storageLosses.length) {
    lines.push('');
    lines.push('--- 存储读取异常（计为丢失） ---');
    for (const loss of report.storageLosses) lines.push(`  ! ${loss.detail}`);
  }

  if (report.schemaDowngrade) {
    lines.push('', `错误：schemaVersion 降级（${report.before.schemaVersion} → ${report.after.schemaVersion}）。`);
  }

  for (const [label, warnings] of [
    ['before', report.before.warnings],
    ['after', report.after.warnings]
  ]) {
    if (!warnings.length) continue;
    lines.push('');
    lines.push(`提示（${label}）：`);
    for (const w of warnings) lines.push(`  * ${w}`);
  }

  lines.push('');
  if (report.ok) {
    lines.push(report.strict ? '结论：通过（两份数据完全一致，无丢失、无差异）。' : '结论：通过（未检测到数据丢失）。');
  } else if (report.hasLoss) {
    lines.push(`结论：失败（检测到 ${report.lossCount} 项数据丢失或损坏，退出码 1）。`);
  } else if (report.schemaDowngrade) {
    lines.push('结论：失败（数据结构版本降级，退出码 1）。');
  } else {
    lines.push('结论：失败（--strict 模式下检测到新增或字段变更，退出码 1）。');
  }
  return lines.join('\n');
}

export async function runCli(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        json: {type: 'boolean', default: false},
        strict: {type: 'boolean', default: false},
        'include-volatile': {type: 'boolean', default: false},
        'before-harness': {type: 'string'},
        'after-harness': {type: 'string'},
        help: {type: 'boolean', short: 'h', default: false}
      },
      allowPositionals: true
    });
  } catch (error) {
    console.error('参数错误：' + error.message + '\n\n' + USAGE);
    return 2;
  }

  const {values, positionals} = parsed;
  if (values.help) {
    console.log(USAGE);
    return 0;
  }
  if (positionals.length !== 2) {
    console.error('请提供两个目录参数：<升级前目录> <升级或回滚后目录>。\n\n' + USAGE);
    return 2;
  }

  try {
    const report = await reconcileOfficeDirs(positionals[0], positionals[1], {
      beforeHarness: values['before-harness'] || null,
      afterHarness: values['after-harness'] || null,
      strict: values.strict,
      includeVolatile: values['include-volatile']
    });
    if (values.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatReport(report));
    }
    return report.exitCode;
  } catch (error) {
    console.error('对账失败：' + error.message);
    return 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = await runCli();
}
