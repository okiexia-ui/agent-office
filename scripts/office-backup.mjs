// Before 3.0 first writes to an office, copy the whole data directory aside, verify the copy by
// sha256 and only then migrate and raise state.json's schemaVersion. 2.16 cannot read the new data,
// so rolling back means restoring this copy (docs/iteration-1/migration-gap.md, step 1).
// Version 3 migration: finished board cards move to the office.sqlite task archive.
import {createHash, randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import {SCHEMA_VERSION, TASK_ARCHIVE_SCHEMA_VERSION, schemaVersionOf} from '../worker/schema-version.js';
import {openOfficeMemory} from './office-memory.mjs';
import {archiveAllFinished} from './task-archive.mjs';

const RECONCILE_SCRIPT = path.join(import.meta.dirname, 'reconcile-office-data.mjs');
// 2.16 data keeps its historical folder name; later upgrades name the version they lead to.
const suffixFor = (from, to) => (from < 2 ? '-pre-3.0' : '-pre-schema-' + to);

export function defaultBackupRoot(env = process.env) {
  if (env.OFFICE_BACKUP_DIR) return path.resolve(env.OFFICE_BACKUP_DIR);
  return path.join(homedir(), 'Library', 'Application Support', 'Agent Office', 'Backups');
}

// Runtime bookkeeping, not office data: the runner's lock and address, and proper-lockfile dirs.
function skipped(relative, entry) {
  if (!relative.includes(path.sep) && entry.name.startsWith('.pi-runner-')) return true;
  return entry.isDirectory() && /[.-]lock$/.test(entry.name);
}

async function listFiles(root) {
  const files = [],
    links = [],
    dirs = [];
  async function walk(relative) {
    for (const entry of await fs.readdir(path.join(root, relative), {withFileTypes: true})) {
      const name = path.join(relative, entry.name);
      if (skipped(name, entry)) continue;
      if (entry.isDirectory()) {
        dirs.push(name);
        await walk(name);
      } else if (entry.isFile()) files.push(name);
      else if (entry.isSymbolicLink()) links.push(name);
    }
  }
  await walk('');
  return {files: files.sort(), links: links.sort(), dirs};
}

async function sha256File(file) {
  const hash = createHash('sha256');
  const handle = await fs.open(file, 'r');
  try {
    for await (const chunk of handle.createReadStream()) hash.update(chunk);
  } finally {
    await handle.close().catch(() => {});
  }
  return hash.digest('hex');
}

function stamp(date) {
  const pad = n => String(n).padStart(2, '0');
  return (
    date.getFullYear() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    '-' +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

// Sidecar manifests sit next to the backup folders, so a restored copy carries no extra file.
async function findBackup(backupRoot, source, toVersion) {
  let names;
  try {
    names = await fs.readdir(backupRoot);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  for (const name of names.filter(n => /-pre-[\w.-]+\.json$/.test(n)).sort()) {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(backupRoot, name), 'utf8'));
      const dir = path.join(backupRoot, name.slice(0, -'.json'.length));
      if (manifest?.source === source && manifest.toSchemaVersion === toVersion && (await fs.stat(dir)).isDirectory())
        return {dir, manifest};
    } catch {}
  }
  return null;
}

async function copyVerified(source, target) {
  const {files, links, dirs} = await listFiles(source);
  await fs.mkdir(target, {mode: 0o700});
  for (const dir of dirs) await fs.mkdir(path.join(target, dir), {recursive: true, mode: 0o700});
  const sums = {};
  for (const file of files) {
    await fs.copyFile(path.join(source, file), path.join(target, file), fs.constants.COPYFILE_EXCL);
    const [before, after] = await Promise.all([
      sha256File(path.join(source, file)),
      sha256File(path.join(target, file))
    ]);
    if (before !== after) throw new Error('备份校验失败：' + file);
    sums[file.split(path.sep).join('/')] = before;
  }
  for (const link of links) await fs.symlink(await fs.readlink(path.join(source, link)), path.join(target, link));
  return sums;
}

// Archive rows are written first; state.json is replaced afterwards, so an interrupted
// migration leaves a card in both places (and reruns), never in neither.
function migrateState(dataDir, state, version) {
  const next = {...state, schemaVersion: version};
  let archivedTasks = 0;
  if (schemaVersionOf(state) < TASK_ARCHIVE_SCHEMA_VERSION && version >= TASK_ARCHIVE_SCHEMA_VERSION) {
    if (Array.isArray(state.tasks) && state.tasks.length) {
      const memory = openOfficeMemory({dir: dataDir});
      try {
        archivedTasks = archiveAllFinished(next, memory.taskArchive).length;
      } finally {
        memory.close();
      }
    }
  }
  return {next, archivedTasks};
}

async function writeState(stateFile, next) {
  const {mode} = await fs.stat(stateFile);
  const temporary = stateFile + '.' + randomUUID() + '.tmp';
  try {
    await fs.writeFile(temporary, JSON.stringify(next), {
      mode: mode & 0o777,
      flag: 'wx',
      flush: true
    });
    await fs.rename(temporary, stateFile);
  } finally {
    await fs.unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

// Runs the shipped reconciliation script in its own process; exit 1 means it found a loss.
export function runReconcile(before, after) {
  return new Promise(resolve => {
    execFile(
      process.execPath,
      [RECONCILE_SCRIPT, before, after, '--json'],
      {maxBuffer: 64 * 1024 * 1024, timeout: 120000},
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : 2) : 0;
        let report = null;
        try {
          report = JSON.parse(stdout);
        } catch {}
        resolve({code, report, stderr: String(stderr || '').trim()});
      }
    );
  });
}

function lossSummary(report) {
  const parts = Object.entries(report?.categories || {})
    .filter(([, c]) => c.losses?.length)
    .map(([name, c]) => name + ' ' + c.losses.length + ' 项');
  if (report?.storageLosses?.length) parts.push('存储错误 ' + report.storageLosses.length + ' 项');
  return parts.join('、');
}

/**
 * Protect an office data directory before this app writes to it.
 * Returns {status, ...}: 'fresh' (no state.json yet), 'current', 'newer', 'backed_up' or
 * 'resumed' (a verified backup for this version already existed). `warning` is Chinese text
 * for the user when the reconciliation could not confirm that nothing was lost.
 */
export async function protectOfficeData(
  dataDir,
  {backupRoot = defaultBackupRoot(), now = () => new Date(), reconcile = runReconcile, version = SCHEMA_VERSION} = {}
) {
  const source = await fs.realpath(dataDir);
  const stateFile = path.join(source, 'state.json');
  let state;
  try {
    state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return {status: 'fresh', dataDir: source};
    throw new Error('无法读取办公室 state.json，已停止启动以保护数据：' + stateFile);
  }
  const current = schemaVersionOf(state);
  if (current === version) return {status: 'current', dataDir: source, schemaVersion: current};
  if (current > version)
    return {
      status: 'newer',
      dataDir: source,
      schemaVersion: current,
      warning: '这个办公室的数据来自更新版本的 Agent Office（数据版本 ' + current + '），请升级 App 后再使用。'
    };

  await fs.mkdir(backupRoot, {recursive: true, mode: 0o700});
  const root = await fs.realpath(backupRoot);
  if (root === source || root.startsWith(source + path.sep))
    throw new Error('备份目录不能放在办公室数据目录里：' + root);
  const unlock = await lockfile.lock(root, {
    realpath: false,
    lockfilePath: path.join(root, '.backup.lock'),
    retries: {retries: 50, minTimeout: 20, maxTimeout: 500}
  });
  let result;
  try {
    // Re-read under the lock: another launcher may have finished in the meantime.
    state = JSON.parse(await fs.readFile(stateFile, 'utf8'));
    if (schemaVersionOf(state) === version) return {status: 'current', dataDir: source, schemaVersion: version};
    const existing = await findBackup(root, source, version);
    if (existing) {
      result = {
        status: 'resumed',
        dataDir: source,
        backupDir: existing.dir,
        files: Object.keys(existing.manifest.files).length
      };
    } else {
      const suffix = suffixFor(schemaVersionOf(state), version);
      let name = stamp(now()) + suffix;
      for (
        let n = 2;
        await fs.stat(path.join(root, name)).then(
          () => true,
          () => false
        );
        n++
      )
        name = stamp(now()) + '-' + n + suffix;
      const target = path.join(root, name);
      const partial = path.join(root, '.' + name + '.partial');
      await fs.rm(partial, {recursive: true, force: true});
      let sums;
      try {
        sums = await copyVerified(source, partial);
        await fs.rename(partial, target);
      } catch (error) {
        await fs.rm(partial, {recursive: true, force: true}).catch(() => {});
        throw new Error('升级前备份失败，未修改办公室数据：' + error.message);
      }
      const manifest = {
        source,
        fromSchemaVersion: schemaVersionOf(state),
        toSchemaVersion: version,
        createdAt: now().toISOString(),
        files: sums
      };
      await fs.writeFile(target + '.json', JSON.stringify(manifest, null, 2) + '\n', {mode: 0o600, flag: 'wx'});
      result = {status: 'backed_up', dataDir: source, backupDir: target, files: Object.keys(sums).length};
    }
    const {next, archivedTasks} = migrateState(source, state, version);
    await writeState(stateFile, next);
    result.archivedTasks = archivedTasks;
  } finally {
    await unlock();
  }

  const checked = await reconcile(result.backupDir, source);
  result.reconcile = {code: checked.code, lossCount: checked.report?.lossCount ?? null};
  if (checked.code === 1)
    result.warning =
      '升级前数据核对发现可能丢失的数据（' +
      (lossSummary(checked.report) || '详见核对报告') +
      '）。升级前的完整备份在：' +
      result.backupDir +
      '。请先不要继续写入，运行 node scripts/reconcile-office-data.mjs <备份> <当前> 查看详情，必要时用备份回滚。';
  else if (checked.code !== 0)
    result.warning =
      '升级前数据核对未能完成（' +
      (checked.stderr || '核对脚本出错').slice(0, 300) +
      '）。升级前的完整备份在：' +
      result.backupDir +
      '，请手动运行 node scripts/reconcile-office-data.mjs <备份> <当前> 核对。';
  return result;
}

export function describeProtection(result) {
  const archived = result.archivedTasks ? '；' + result.archivedTasks + ' 项已结束的任务已移入任务归档' : '';
  if (result.status === 'backed_up')
    return '已在升级前备份办公室数据（' + result.files + ' 个文件，sha256 校验一致）：' + result.backupDir + archived;
  if (result.status === 'resumed') return '已有升级前备份，未重复备份：' + result.backupDir + archived;
  return '';
}
