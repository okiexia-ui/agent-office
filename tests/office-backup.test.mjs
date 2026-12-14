import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {protectOfficeData} from '../scripts/office-backup.mjs';
import {SCHEMA_VERSION, schemaVersionOf} from '../worker/schema-version.js';
import {seedState} from '../worker/index.js';

const sha = async file =>
  createHash('sha256')
    .update(await fs.readFile(file))
    .digest('hex');

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'office-backup-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const office = path.join(root, 'Office');
  const backups = path.join(root, 'Backups');
  // A 2.16 office: state.json without schemaVersion, plus projects/, studio/ and coordinator/.
  const state = {
    version: 1,
    revision: 7,
    agents: [{id: 'harness', name: 'Harness 团队', role: '协调', model: 'other'}],
    tasks: [{id: 'hf_msg_1', agentId: 'harness', title: '整理周报', status: 'done', result: '已完成'}],
    activities: [{time: 1700000000000, text: '完成'}],
    messages: [{id: 'm1', agentId: 'harness', role: 'user', content: '你好', replyId: null}]
  };
  await fs.mkdir(path.join(office, 'projects'), {recursive: true});
  await fs.mkdir(path.join(office, 'studio'), {recursive: true});
  await fs.mkdir(path.join(office, 'coordinator'), {recursive: true});
  await fs.mkdir(path.join(office, '.pi-runner-abc'), {recursive: true});
  await fs.writeFile(path.join(office, 'state.json'), JSON.stringify(state));
  await fs.writeFile(path.join(office, 'projects', 'p.json'), '{"id":"p"}');
  await fs.writeFile(path.join(office, 'studio', 'agents.json'), '{"agents":[]}');
  await fs.writeFile(path.join(office, 'coordinator', 'coordinator.json'), '{"version":1,"workflows":[]}');
  await fs.writeFile(path.join(office, '.pi-runner-abc', 'instance.json'), '{"port":1}');
  return {root, office, backups, state};
}

test('schemaVersion: missing means 2.16 data, the 3.0 seed writes the current version', () => {
  assert.equal(schemaVersionOf({version: 1}), 1);
  assert.equal(schemaVersionOf({schemaVersion: 2}), 2);
  assert.equal(SCHEMA_VERSION, 3);
  assert.equal(seedState().schemaVersion, SCHEMA_VERSION);
  assert.equal(seedState().version, 1);
});

test('first 3.0 launch backs up the whole office, verifies it and writes schemaVersion once', async t => {
  const {office, backups} = await fixture(t);
  const before = {};
  for (const file of ['state.json', 'projects/p.json', 'studio/agents.json', 'coordinator/coordinator.json'])
    before[file] = await sha(path.join(office, file));

  const first = await protectOfficeData(office, {backupRoot: backups, now: () => new Date(2026, 11, 12, 9, 30, 5)});
  assert.equal(first.status, 'backed_up');
  assert.equal(path.basename(first.backupDir), '20261212-093005-pre-3.0');
  assert.equal(first.files, 4);
  // The real reconciliation script compared backup and current data and found nothing missing.
  assert.equal(first.reconcile.code, 0, JSON.stringify(first));
  assert.equal(first.warning, undefined);

  for (const [file, digest] of Object.entries(before))
    assert.equal(await sha(path.join(first.backupDir, file)), digest, file);
  await assert.rejects(fs.access(path.join(first.backupDir, '.pi-runner-abc')));
  const manifest = JSON.parse(await fs.readFile(first.backupDir + '.json', 'utf8'));
  assert.deepEqual(manifest.files, before);
  assert.equal(manifest.fromSchemaVersion, 1);
  assert.equal(manifest.toSchemaVersion, SCHEMA_VERSION);

  const saved = JSON.parse(await fs.readFile(path.join(office, 'state.json'), 'utf8'));
  assert.equal(saved.schemaVersion, SCHEMA_VERSION);
  assert.equal(saved.version, 1);
  assert.equal(saved.revision, 7);

  const second = await protectOfficeData(office, {backupRoot: backups});
  assert.equal(second.status, 'current');
  assert.equal((await fs.readdir(backups)).filter(n => !n.startsWith('.')).length, 2);
});

test('an interrupted upgrade reuses the verified backup instead of backing up twice', async t => {
  const {office, backups, state} = await fixture(t);
  const first = await protectOfficeData(office, {backupRoot: backups});
  // Simulate a crash after the copy but before schemaVersion reached state.json.
  await fs.writeFile(path.join(office, 'state.json'), JSON.stringify(state));
  const again = await protectOfficeData(office, {backupRoot: backups, now: () => new Date(2030, 0, 1)});
  assert.equal(again.status, 'resumed');
  assert.equal(again.backupDir, first.backupDir);
  assert.deepEqual((await fs.readdir(backups)).filter(n => !n.startsWith('.')).sort(), [
    path.basename(first.backupDir),
    path.basename(first.backupDir) + '.json'
  ]);
  assert.equal(JSON.parse(await fs.readFile(path.join(office, 'state.json'), 'utf8')).schemaVersion, SCHEMA_VERSION);
});

test('a reported loss produces a Chinese warning pointing at the backup', async t => {
  const {office, backups} = await fixture(t);
  const calls = [];
  const result = await protectOfficeData(office, {
    backupRoot: backups,
    reconcile: async (before, after) => {
      calls.push([before, after]);
      return {code: 1, report: {lossCount: 2, categories: {tasks: {losses: [{}, {}]}}, storageLosses: []}};
    }
  });
  assert.deepEqual(calls, [[result.backupDir, await fs.realpath(office)]]);
  assert.match(result.warning, /可能丢失的数据（tasks 2 项）/);
  assert.ok(result.warning.includes(result.backupDir));

  const {office: other, backups: otherBackups} = await fixture(t);
  const failed = await protectOfficeData(other, {
    backupRoot: otherBackups,
    reconcile: async () => ({code: 2, report: null, stderr: '对账失败：无法读取'})
  });
  assert.match(failed.warning, /核对未能完成（对账失败：无法读取）/);
});

test('fresh, current and newer offices are left untouched', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'office-backup-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const backups = path.join(root, 'Backups');
  const reconcile = () => assert.fail('nothing to reconcile');
  assert.equal((await protectOfficeData(root, {backupRoot: backups, reconcile})).status, 'fresh');
  await fs.writeFile(path.join(root, 'state.json'), JSON.stringify(seedState()));
  assert.equal((await protectOfficeData(root, {backupRoot: backups, reconcile})).status, 'current');
  await fs.writeFile(path.join(root, 'state.json'), JSON.stringify({...seedState(), schemaVersion: 9}));
  const newer = await protectOfficeData(root, {backupRoot: backups, reconcile});
  assert.equal(newer.status, 'newer');
  assert.match(newer.warning, /更新版本/);
  await assert.rejects(fs.access(backups));
});

test('a backup that cannot be verified leaves state.json unchanged', async t => {
  const {office, backups, state} = await fixture(t);
  // An unreadable project file makes the copy fail part-way.
  const locked = path.join(office, 'projects', 'p.json');
  await fs.chmod(locked, 0o000);
  t.after(() => fs.chmod(locked, 0o600).catch(() => {}));
  await assert.rejects(protectOfficeData(office, {backupRoot: backups}), /升级前备份失败，未修改办公室数据/);
  assert.deepEqual(
    (await fs.readdir(backups)).filter(n => n !== '.backup.lock'),
    []
  );
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(office, 'state.json'), 'utf8')), state);
});
