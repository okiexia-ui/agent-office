import {createHash} from 'node:crypto';
import {mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {normalizeTaskRecord} from './task-record.mjs';
import {confirmedOutput, confirmationMessage, issueLease} from './office-lease.mjs';

const rank = {urgent: 2, high: 1, normal: 0};
export const dispatchOrder = (a, b) =>
  (rank[b.priority] ?? 0) - (rank[a.priority] ?? 0) ||
  (a.createdAt ?? a.created_at ?? a.created) - (b.createdAt ?? b.created_at ?? b.created);
const defaults = {slots: 3, codingSlots: 2};
const pending = row => row.status === 'queued';
const conflict = message => Object.assign(new Error(message), {status: 409});
const confirmed = () => Object.assign(conflict(confirmationMessage), {confirmation: true});

export function quotaProvider(value) {
  const name = String(value || '').toLowerCase();
  if (/claude|anthropic/.test(name)) return 'claude';
  if (/codex/.test(name)) return 'codex';
  if (/antigravity|gemini|^agy$/.test(name)) return 'agy';
  return null;
}

const caseInsensitive = process.platform === 'darwin' || process.platform === 'win32';

export function directoryKey(directory) {
  const resolved = path.resolve(directory);
  return caseInsensitive ? resolved.normalize().toLowerCase() : resolved;
}

export function overlaps(a, b) {
  if (!a || !b) return false;
  const left = directoryKey(a),
    right = directoryKey(b);
  const inside = (child, parent) => child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
  return left === right || inside(left, right) || inside(right, left);
}

// One instance per local office. The app already holds the exclusive runner lock.
// Atomic per-job receipts avoid rewriting unrelated history or exposing partial leases.
export function openOfficeScheduler({
  dir,
  allowance = async () => null,
  now = Date.now,
  leaseMs = 150000,
  onError = console.error
} = {}) {
  const jobDir = path.join(dir, 'jobs');
  mkdirSync(jobDir, {recursive: true, mode: 0o700});
  const settingsFile = path.join(dir, 'settings.json');
  const rows = new Map(),
    waiting = new Map(),
    owned = new Set(),
    live = new Map(),
    readings = new Map();
  let closed = false,
    sweeping,
    settings,
    boardRevision = -1;
  try {
    settings = JSON.parse(readFileSync(settingsFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    settings = {...defaults};
  }
  for (const name of readdirSync(jobDir).filter(n => n.endsWith('.json'))) {
    const row = JSON.parse(readFileSync(path.join(jobDir, name), 'utf8'));
    rows.set(row.key, row);
  }
  function write(file, value) {
    writeFileSync(file + '.tmp', JSON.stringify(value), {mode: 0o600, flush: true});
    renameSync(file + '.tmp', file);
  }
  function save(row) {
    write(path.join(jobDir, createHash('sha256').update(row.key).digest('hex') + '.json'), row);
    rows.set(row.key, row);
    return row;
  }
  function enqueue(spec, updateBoard = false) {
    const key = spec.key || spec.id;
    if (!key) throw Error('缺少任务编号。');
    const record = normalizeTaskRecord(spec);
    const row = rows.get(key);
    const dispatch = {
      traceId: spec.traceId || (key.startsWith('board/') ? 'task-' + record.id : null),
      priority: Object.hasOwn(rank, spec.priority) ? spec.priority : 'normal',
      providers: [...new Set((spec.providers || [spec.provider]).map(quotaProvider).filter(Boolean))],
      heavy: Boolean(spec.heavy),
      dependencies: spec.dependencies ?? record.deps,
      resource: spec.resource || null,
      directory: spec.directory || null
    };
    if (row) {
      // A queued Coordinator operation from an older version may lack a directory.
      if (pending(row) && !row.directory && dispatch.directory && !updateBoard)
        return save({...row, directory: dispatch.directory});
      if (
        updateBoard &&
        pending(row) &&
        (row.traceId !== dispatch.traceId ||
          row.directory !== dispatch.directory ||
          row.resource !== dispatch.resource ||
          row.heavy !== dispatch.heavy ||
          JSON.stringify([row.owner, row.priority, row.providers, row.dependencies]) !==
            JSON.stringify([record.owner, dispatch.priority, dispatch.providers, dispatch.dependencies]))
      )
        return save({...row, ...dispatch, owner: record.owner});
      return row;
    }
    return save({...record, ...dispatch, key, createdAt: record.createdAt || now(), status: 'queued'});
  }
  function quota(row, refresh = false) {
    let unknown = !row.providers.length;
    for (const provider of row.providers) {
      let entry = readings.get(provider);
      if (refresh && (!entry || (!entry.pending && now() - entry.at >= 60000))) {
        entry = {at: now(), pending: true};
        readings.set(provider, entry);
        Promise.resolve()
          .then(() => allowance(provider))
          .catch(() => null)
          .then(value => {
            readings.set(provider, {at: now(), value});
            pump();
          })
          .catch(onError);
      }
      if (!entry || entry.pending) {
        if (refresh) return '查询中';
        unknown = true;
        continue;
      }
      const windows = (entry.value?.windows || []).filter(w => !w.resetAt || w.resetAt > now());
      if (windows.some(w => w.usedPercent >= 100 && (!entry.value?.stale || w.resetAt > now()))) return '额度用尽';
      if (!windows.length || entry.value?.stale) unknown = true;
    }
    return unknown ? '未知' : '可用';
  }
  function resolveWait(key, value, error) {
    const waiter = waiting.get(key);
    if (!waiter) return;
    waiting.delete(key);
    if (error) waiter.reject(error);
    else waiter.resolve(value);
  }
  function pump() {
    if (closed) return;
    // An expired executor may still be unwinding after abort. Do not hand its
    // directory to a new writer until the old callback has actually exited.
    const active = [...rows.values()].filter(r => r.status === 'active' || live.has(r.key));
    const candidates = [...waiting.keys()]
      .map(key => rows.get(key))
      .filter(Boolean)
      .sort(dispatchOrder);
    for (const row of candidates) {
      if (!pending(row) || !row.dependencies.every(k => rows.get(k)?.status === 'done')) continue;
      const q = quota(row, true);
      if (q === '查询中' || q === '额度用尽') continue;
      if (active.length >= settings.slots) break;
      if (row.heavy && active.filter(r => r.heavy).length >= settings.codingSlots) continue;
      if (active.some(r => (row.resource && row.resource === r.resource) || overlaps(row.directory, r.directory)))
        continue;
      const claimed = save({
        ...row,
        status: 'active',
        presented: false,
        attempts: row.attempts + 1,
        lease: issueLease(row, now(), leaseMs)
      });
      active.push(claimed);
      owned.add(claimed.lease.id);
      resolveWait(row.key, claimed);
    }
  }
  function wait(row, signal) {
    signal?.throwIfAborted();
    if (closed) throw conflict('办公室正在关闭。');
    let waiter = waiting.get(row.key);
    if (!waiter) {
      waiter = Promise.withResolvers();
      waiting.set(row.key, waiter);
    }
    const cancel = () => resolveWait(row.key, null, signal.reason);
    signal?.addEventListener('abort', cancel, {once: true});
    queueMicrotask(pump);
    return waiter.promise.finally(() => signal?.removeEventListener('abort', cancel));
  }
  function valid(key, token) {
    const r = rows.get(key);
    return r?.status === 'active' && r.lease?.id === token && r.lease.expiresAt > now() && owned.has(token);
  }
  function renew(key, token) {
    if (!valid(key, token)) return false;
    const row = rows.get(key);
    save({...row, lease: {...row.lease, expiresAt: now() + leaseMs}});
    return true;
  }
  function finish(row, status, fields = {}) {
    const next = save({...row, ...fields, status, lease: null, updatedAt: now()});
    owned.delete(row.lease?.id);
    resolveWait(row.key, next);
    queueMicrotask(pump);
    return next;
  }
  function evidence(key, token, proof) {
    if (!valid(key, token)) throw confirmed();
    const row = rows.get(key);
    save({...row, evidence: {...proof, leaseId: token}});
  }
  async function sweep() {
    if (sweeping) return sweeping;
    sweeping = (async () => {
      for (const row of rows.values()) {
        if (row.status !== 'active' || row.lease.expiresAt > now()) continue;
        live.get(row.key)?.abort(confirmed());
        const done = await confirmedOutput(row);
        if (rows.get(row.key) !== row) continue;
        finish(
          row,
          done ? 'done' : 'blocked',
          done
            ? {output: row.evidence.output, artifactVersion: row.evidence.artifactVersion || row.artifactVersion + 1}
            : {confirmation: true, lostLease: row.lease, reason: confirmationMessage}
        );
      }
      pump();
    })().finally(() => {
      sweeping = null;
    });
    return sweeping;
  }
  const timer = setInterval(() => sweep().catch(onError), Math.max(10, Math.min(1000, Math.floor(leaseMs / 3))));
  timer.unref();
  async function run(spec, execute, {signal} = {}) {
    let row = enqueue(spec);
    if (pending(row) || row.status === 'active') row = await wait(row, signal);
    if (row.status === 'done') return row.output;
    if (row.confirmation) throw confirmed();
    if (row.status !== 'active') throw Object.assign(Error(row.reason || '任务已停止。'), {usage: row.usage});
    const token = row.lease.id;
    if (live.has(row.key)) throw conflict('任务正在执行。');
    const controller = new AbortController();
    live.set(row.key, controller);
    const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const heartbeat = setInterval(
      () => {
        try {
          if (!renew(row.key, token)) controller.abort(confirmed());
        } catch (error) {
          controller.abort(error);
        }
      },
      Math.max(5, Math.floor(leaseMs / 3))
    );
    heartbeat.unref();
    try {
      runSignal.throwIfAborted();
      const output = await execute({
        signal: runSignal,
        leaseId: token,
        recordEvidence: p => evidence(row.key, token, p)
      });
      if (!valid(row.key, token)) throw confirmed();
      finish(rows.get(row.key), 'done', {output, artifactVersion: row.artifactVersion + 1});
      return output;
    } catch (error) {
      if (valid(row.key, token) && !closed && !signal?.aborted)
        finish(rows.get(row.key), error.confirmation ? 'blocked' : 'failed', {
          reason: error.message,
          usage: error.usage,
          ...(error.confirmation && {confirmation: true, lostLease: row.lease})
        });
      throw error;
    } finally {
      clearInterval(heartbeat);
      live.delete(row.key);
      queueMicrotask(pump);
    }
  }
  async function recoverEvidence(key, leaseId, proof) {
    const row = rows.get(key);
    const lease = row?.lease || row?.lostLease;
    if (!lease || lease.id !== leaseId || !['active', 'blocked'].includes(row.status)) return;
    if ((await confirmedOutput({lease, evidence: {...proof, leaseId}})) && rows.get(key) === row)
      finish(row, 'done', {
        output: proof.output,
        artifactVersion: proof.artifactVersion || row.artifactVersion + 1,
        reason: '',
        confirmation: false,
        lostLease: null
      });
  }
  function summary() {
    const tasks = [...rows.values()]
      .filter(r => pending(r) || r.status === 'active' || r.confirmation)
      .map(r => {
        const allowance = quota(r);
        const blocked = !r.dependencies.every(k => rows.get(k)?.status === 'done');
        const state = r.confirmation
          ? 'confirmation'
          : r.status === 'active'
            ? 'running'
            : blocked || allowance === '额度用尽'
              ? 'held'
              : 'queued';
        const reason =
          state === 'confirmation'
            ? r.key.startsWith('delivery/')
              ? '未找到交付回执，请先核对原会话。'
              : '完成状态未确认，请核对成果和执行记录。'
            : state === 'held'
              ? blocked
                ? '正在等待前置任务完成。'
                : '当前额度已用尽，等待恢复。'
              : '';
        return {
          id: r.id,
          title: r.source === 'private_chat' ? '私聊任务' : r.title,
          traceId: r.traceId || (r.key.startsWith('board/') ? 'task-' + r.id : null),
          source: r.source,
          quota: allowance,
          heavy: r.heavy,
          state,
          reason
        };
      });
    const count = state => tasks.filter(t => t.state === state).length;
    return {
      settings,
      running: count('running'),
      coding: tasks.filter(t => t.state === 'running' && t.heavy).length,
      queued: count('queued'),
      held: count('held'),
      confirmation: count('confirmation'),
      tasks
    };
  }
  function configure({slots, codingSlots}) {
    if (
      !Number.isInteger(slots) ||
      slots < 1 ||
      slots > 32 ||
      !Number.isInteger(codingSlots) ||
      codingSlots < 0 ||
      codingSlots > slots
    )
      throw Object.assign(Error('执行位应为 1 至 32，重型编程上限应在 0 到执行位数之间。'), {status: 400});
    write(settingsFile, {slots, codingSlots});
    settings = {slots, codingSlots};
    pump();
    return summary();
  }
  const boardKey = id => 'board/' + id;
  function boardSpec(t, state) {
    const agent = state.agents.find(a => a.id === t.agentId);
    const delegated = rows.get(boardKey(t.id))?.assignment;
    return {
      ...t,
      ...delegated,
      key: boardKey(t.id),
      resource: 'board-owner/' + t.agentId,
      provider: t.provider || agent?.model,
      heavy: delegated?.source === 'coding' || t.source === 'coding' || Boolean(t.heavy),
      dependencies: (t.deps || []).map(boardKey)
    };
  }
  function boardAssignment(id, assignment) {
    const key = boardKey(id);
    const row = rows.get(key) || enqueue({...assignment, id, key});
    if (!row.assignment) save({...row, assignment});
  }
  function expectBoardVisual(id, token, requestId) {
    const key = boardKey(id);
    if (!valid(key, token)) throw confirmed();
    save({...rows.get(key), expectedVisual: {leaseId: token, requestId}});
  }
  function observeBoard(state, previous, archive) {
    if (state.revision <= boardRevision) return;
    const tasks = new Map(state.tasks.map(t => [t.id, t]));
    if (archive) {
      // A finished prerequisite may already be archived at startup or leave on this very write.
      const ids = new Set(state.tasks.flatMap(t => t.deps || []));
      const prior = previous?.tasks ?? [...rows.values()].filter(r => r.key === boardKey(r.id) && r.status !== 'done');
      for (const t of prior) if (!tasks.has(t.id)) ids.add(t.id);
      for (const id of ids) {
        if (tasks.has(id) || rows.get(boardKey(id))?.status === 'done') continue;
        const card = archive.get(id)?.card;
        if (card) tasks.set(id, card);
      }
    }
    boardRevision = state.revision;
    for (const t of tasks.values()) {
      const key = boardKey(t.id);
      const row = rows.get(key);
      if (t.status === 'queued') {
        if (
          row &&
          !pending(row) &&
          row.status !== 'active' &&
          previous?.tasks.some(p => p.id === t.id && p.status !== 'queued')
        )
          save({...row, status: 'queued', reason: '', confirmation: false});
        enqueue(boardSpec(t, state), true);
      } else if (t.status === 'active') {
        const lease = row?.lease || row?.lostLease;
        const visual =
          row?.expectedVisual &&
          row.expectedVisual.leaseId === lease?.id &&
          state.visuals?.find(
            v => v.taskId === t.id && v.agentId === t.agentId && v.requestId === row.expectedVisual.requestId
          );
        if (!row) {
          // Legacy active cards have no evidence of a live executor and must not be handed out again.
          finish(enqueue(boardSpec(t, state)), 'blocked', {confirmation: true, reason: confirmationMessage});
        } else if (visual && (row.confirmation || row.evidence?.receipt !== visual.id)) {
          const proof = {
            leaseId: lease.id,
            complete: true,
            receipt: visual.id,
            artifactVersion: lease.artifactVersion + 1,
            output: '已发布《' + visual.title + '》，可在成果区查看。'
          };
          if (row.confirmation)
            finish(row, 'done', {
              evidence: proof,
              output: proof.output,
              artifactVersion: proof.artifactVersion,
              confirmation: false
            });
          else save({...row, evidence: proof});
        } else if (
          row.lease &&
          (t.artifactVersion > row.lease.artifactVersion ||
            (t.deliveryReceipt && t.deliveryReceipt !== row.priorReceipt))
        ) {
          save({
            ...row,
            evidence: {
              leaseId: row.lease.id,
              complete: true,
              artifactVersion: t.artifactVersion,
              receipt: t.deliveryReceipt,
              output: t.result
            }
          });
        }
      } else if (t.status === 'done' || row) {
        if (row?.status !== t.status)
          finish(row || enqueue(boardSpec(t, state)), t.status, {output: t.result, confirmation: false});
      }
    }
    if (previous)
      for (const t of previous.tasks) {
        const row = rows.get(boardKey(t.id));
        if (row && !tasks.has(t.id) && ['queued', 'active'].includes(row.status)) finish(row, 'cancelled');
      }
  }
  function reconcileBoard(state) {
    let changed = false;
    for (const t of state.tasks) {
      const row = rows.get(boardKey(t.id));
      if (t.status === 'queued' && row?.confirmation && !row.presented) {
        // Admission was written before the board CAS. No executor received this grant.
        save({...row, status: 'queued', confirmation: false, reason: '', lostLease: null});
        continue;
      }
      if (t.status !== 'active' || !row || (!row.confirmation && row.status !== 'done')) continue;
      Object.assign(
        t,
        row.confirmation
          ? {status: 'blocked', result: confirmationMessage}
          : {
              status: 'done',
              completedAt: now(),
              artifactVersion: row.artifactVersion,
              progress: 100,
              result: row.output || t.result || '已核对本次执行成果。'
            }
      );
      const member = state.agents.find(a => a.id === t.agentId);
      if (member) {
        if (!row.confirmation) member.completed++;
        if (!state.tasks.some(v => v.agentId === member.id && v.status === 'active')) member.status = 'resting';
      }
      changed = true;
    }
    return changed;
  }
  async function claimBoard(state, owner, id, operator = false) {
    const tasks = state.tasks.filter(t => t.agentId === owner);
    const active = tasks.find(t => t.status === 'active');
    if (active) {
      if (id && id !== active.id) throw conflict('此成员还有正在执行的任务。');
      const r = rows.get(boardKey(active.id));
      return r && valid(r.key, r.lease?.id) ? active.id : null;
    }
    const candidates = tasks
      .filter(t =>
        id ? t.id === id && ['queued', 'paused', 'blocked', 'reviewing'].includes(t.status) : t.status === 'queued'
      )
      .sort(dispatchOrder);
    if (id && !candidates.length) throw conflict('此任务无法领取，请核对任务和负责人。');
    const timeout = AbortSignal.timeout(1500);
    for (const t of candidates) {
      let row = enqueue(boardSpec(t, state), true);
      if (row.confirmation && !operator) continue;
      if (!pending(row) && row.status !== 'active') {
        if (t.status === 'queued' || !id) continue;
        row = save({
          ...row,
          status: 'queued',
          confirmation: false,
          reason: '',
          evidence: null,
          lostLease: null,
          artifactVersion: t.artifactVersion ?? row.artifactVersion,
          priorReceipt: t.deliveryReceipt,
          fenced: row.fenced || row.confirmation
        });
      }
      if (row.status === 'active') return valid(row.key, row.lease.id) ? t.id : null;
      if (!row.dependencies.every(k => rows.get(k)?.status === 'done')) continue;
      if (quota(row, true) === '额度用尽') continue;
      try {
        const grant = await wait(row, timeout);
        if (grant.status === 'active') return t.id;
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        return null;
      }
    }
    return null;
  }
  async function admitBoard(previous, state, operator = false) {
    for (const t of state.tasks) {
      const old = previous.tasks.find(v => v.id === t.id);
      if (
        old &&
        old.status !== 'done' &&
        t.status === 'done' &&
        t.result &&
        !(t.artifactVersion > (old.artifactVersion || 0))
      )
        t.artifactVersion = (old.artifactVersion || 0) + 1;
      if (t.status !== 'active' || (old?.status === 'active' && t.agentId === old.agentId)) continue;
      if (!old || old.agentId !== t.agentId || !(await claimBoard(previous, t.agentId, t.id, operator)))
        throw conflict('任务正在等待执行位、前置任务或可用额度。');
      const row = rows.get(boardKey(t.id));
      t.attempts = row.attempts;
      if (row.assignment) t.source = row.assignment.source;
    }
  }
  function boardHeartbeat(owner, token) {
    for (const r of rows.values())
      if (r.key.startsWith('board/') && r.owner === owner && r.status === 'active') {
        if ((token && token !== r.lease.id) || (!token && r.fenced)) continue;
        if (token && r.lease.expiresAt > now()) owned.add(token);
        renew(r.key, r.lease.id);
      }
  }
  function presentBoard(id, token) {
    const row = rows.get(boardKey(id));
    if (!row?.lease || !valid(row.key, row.lease.id) || (row.presented && token !== row.lease.id)) return null;
    if (!row.presented) save({...row, presented: true});
    return {...row.lease};
  }
  function boardCanUpdate(id, token) {
    const row = rows.get(boardKey(id));
    if (!row) return true;
    if (row.confirmation) return false;
    if (row.status !== 'active') return !token || row.status === 'done';
    return ((!token && !row.fenced) || token === row.lease.id) && valid(row.key, row.lease.id);
  }
  return {
    enqueue,
    run,
    renew,
    valid,
    wait,
    finish,
    evidence,
    sweep,
    summary,
    configure,
    get: key => rows.get(key),
    observeBoard,
    reconcileBoard,
    claimBoard,
    admitBoard,
    boardHeartbeat,
    boardAssignment,
    expectBoardVisual,
    recoverEvidence,
    presentBoard,
    boardCanUpdate,
    interruptedDeliveries: () =>
      [...rows.values()].filter(
        r => r.key.startsWith('delivery/') && (r.confirmation || (r.lease && !owned.has(r.lease.id)))
      ),
    close() {
      closed = true;
      clearInterval(timer);
      for (const key of waiting.keys()) resolveWait(key, null, conflict('办公室正在关闭。'));
      for (const c of live.values()) c.abort();
    }
  };
}
