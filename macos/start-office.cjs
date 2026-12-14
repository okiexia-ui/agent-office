'use strict';
const {constants: fsConstants} = require('node:fs');
const fs = require('node:fs/promises');
const {createHash} = require('node:crypto');
const {spawn} = require('node:child_process');
const {parseEnv} = require('node:util');
const {homedir} = require('node:os');
const {pathToFileURL} = require('node:url');
const path = require('node:path');
const {setTimeout: delay} = require('node:timers/promises');
const build = require('./build.json');

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
    return false;
  }
}

async function isExecutable(file) {
  try {
    await fs.access(file, fsConstants.X_OK);
    return true;
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'EACCES') return false;
    throw e;
  }
}

async function health(base, identity, version, workspaceRoot, allowCli = false) {
  let r;
  try {
    r = await fetch(base + '/api/local-mode', {redirect: 'manual', signal: AbortSignal.timeout(1000)});
  } catch {
    return false;
  }
  const info = await r.json().catch(() => null);
  if (!r.ok || info?.mode !== 'local' || info?.studio !== true || info?.fileTools !== true)
    throw Error('工作台端口已被其他服务占用，请检查 OFFICE_PORT。');
  if (info.workspaceRoot !== workspaceRoot) throw Error('当前办公室的授权工作区不同。请先停止原办公室再试。');
  const metadata = await fetch(base + '/api/health', {redirect: 'error', signal: AbortSignal.timeout(1000)});
  if (!metadata.ok || (await metadata.json()).version !== version)
    throw Error('这个端口已有另一个办公室版本在运行，请先停止旧版本。');
  if (allowCli && !info.desktopRuntime) return 'borrowed';
  if (info.desktopRuntime !== identity)
    throw Error('这个端口已有另一个办公室或版本在运行。请等当前任务完成，停止原办公室服务，再点「重试」。');
  return true;
}

async function launchOffice({
  support = path.join(homedir(), 'Library', 'Application Support', 'Agent Office'),
  existing
} = {}) {
  const preference = path.join(homedir(), '.agent-office', 'workspace-location.json');
  const saved = JSON.parse(
    await fs.readFile(preference, 'utf8').catch(() => {
      throw Error('请重新打开 App 并选择工作区。');
    })
  );
  const workspaceRoot = process.env.OFFICE_WORKSPACE_ROOT;
  if (!workspaceRoot || saved.workspaceRoot !== workspaceRoot || !path.isAbsolute(workspaceRoot))
    throw Error('请重新打开 App，确认当前工作区。');
  const directory = await fs.stat(workspaceRoot, {bigint: true});
  if (
    !directory.isDirectory() ||
    saved.device !== String(directory.dev) ||
    saved.inode !== String(directory.ino) ||
    (await fs.realpath(workspaceRoot)) !== workspaceRoot
  )
    throw Error('工作区目录已经改变，请重新打开 App 并选择。');
  const runtime = path.join(__dirname, 'runtime');
  await fs.mkdir(support, {recursive: true, mode: 0o700});
  const version = JSON.parse(await fs.readFile(path.join(runtime, 'package.json'), 'utf8')).version;
  const {defaultHome, macLegacyOffices, selectOffice, activeOfficeUrl, officeRunnerDir} = await import(
    pathToFileURL(path.join(runtime, 'scripts', 'office-location.mjs'))
  );
  const configRoot = support;
  const conf = path.join(configRoot, '.env.local');
  const fileSettings = (await exists(conf)) ? parseEnv(await fs.readFile(conf, 'utf8')) : {};
  const oldDefault = path.join(support, 'Office');
  const configuredDir = path.resolve(configRoot, fileSettings.OFFICE_DATA_DIR || oldDefault);
  const env = {...process.env};
  const home = path.resolve(env.OFFICE_HOME || defaultHome());
  env.OFFICE_DATA_DIR = await selectOffice({
    home,
    existing,
    environment:
      (env.OFFICE_DATA_DIR && path.resolve(configRoot, env.OFFICE_DATA_DIR)) ||
      (fileSettings.OFFICE_DATA_DIR && configuredDir),
    legacy: async () => [configuredDir, oldDefault, ...(await macLegacyOffices(support))],
    choose(offices) {
      throw Object.assign(new Error('请选择要打开的办公室。'), {offices});
    }
  }).catch(error => {
    if (error.offices) throw error;
    throw Error(
      error.message +
        '\n如果旧办公室保存在工作区以外的「文稿」中，请先把原 office 文件夹复制到「应用程序支持/Agent Office/Office」，再用 agent-office --use-existing 选择副本。'
    );
  });
  const selected = await fs.realpath(env.OFFICE_DATA_DIR).catch(() => path.resolve(env.OFFICE_DATA_DIR));
  const configured = await fs.realpath(configuredDir).catch(() => configuredDir);
  const defaultDir = path.join(home, 'pi', 'office');
  const primary = await fs.realpath(defaultDir).catch(() => defaultDir);
  // Settings still apply to a fresh install using the shared default. An established
  // project office keeps its own model paths when the user selects a different one.
  if (selected === configured || (selected === primary && !(await exists(path.join(configured, 'state.json'))))) {
    for (const [k, v] of Object.entries(fileSettings))
      if ((k.startsWith('OFFICE_') || k === 'CHROMIUM_EXECUTABLE_PATH') && !(k in env)) env[k] = v;
    const supportPi = path.join(support, 'pi-runtime');
    if (!env.OFFICE_PI_RUNTIME_DIR && (await exists(supportPi))) env.OFFICE_PI_RUNTIME_DIR = supportPi;
  }
  env.OFFICE_HOME = home;
  for (const k of ['AGENT_OFFICE_TOKEN', 'HERMES_SITE_ACCESS_TOKEN', 'OFFICE_REMOTE_ORIGIN']) delete env[k];
  const port = Number(env.OFFICE_PORT || fileSettings.OFFICE_PORT || 3080);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('本机 OFFICE_PORT 需要是有效的固定端口。');
  const base = 'http://127.0.0.1:' + port;
  env.OFFICE_PORT = String(port);
  await fs.mkdir(env.OFFICE_DATA_DIR, {recursive: true, mode: 0o700}).catch(error => {
    if (error.code === 'EPERM' || error.code === 'EACCES')
      throw Error(
        '当前办公室数据目录不可访问。请先复制旧 office 文件夹到「应用程序支持/Agent Office/Office」，再用 agent-office --use-existing 选择副本，并更新 .env.local 中的 OFFICE_DATA_DIR。'
      );
    throw error;
  });
  const realDir = await fs.realpath(env.OFFICE_DATA_DIR);
  const identity = createHash('sha256')
    .update(build.runtimeSHA256)
    .update('\0')
    .update(realDir)
    .update('\0')
    .update(workspaceRoot)
    .digest('hex');
  env.OFFICE_DESKTOP_RUNTIME = identity;
  const addressFile = path.join(officeRunnerDir(realDir, realDir), 'instance.json');
  const active = await activeOfficeUrl(addressFile, undefined, {workspaceRoot, version});
  if (active) {
    const owner = await health(new URL(active).origin, identity, version, workspaceRoot, true);
    if (owner) return owner === 'borrowed' ? {url: active, borrowed: true} : {url: active};
  }
  if (await health(base, identity, version, workspaceRoot)) return {url: base + '/'};
  // Back up 2.16 data and mark its schemaVersion before the service first opens it.
  const {describeProtection, protectOfficeData} = await import(
    pathToFileURL(path.join(runtime, 'scripts', 'office-backup.mjs'))
  );
  env.OFFICE_BACKUP_DIR = env.OFFICE_BACKUP_DIR
    ? path.resolve(configRoot, env.OFFICE_BACKUP_DIR)
    : path.join(support, 'Backups');
  const protection = await protectOfficeData(realDir, {backupRoot: env.OFFICE_BACKUP_DIR});
  const protectionNote = [describeProtection(protection), protection.warning && '警告：' + protection.warning]
    .filter(Boolean)
    .join('\n');
  if (protectionNote) await fs.appendFile(path.join(support, 'office.log'), protectionNote + '\n', {mode: 0o600});
  if (protection.status === 'newer' || protection.reconcile?.code === 1) throw new Error(protection.warning);
  const warning = protection.warning ? {warning: protection.warning} : {};
  if (env.OFFICE_MODEL_FILE) env.OFFICE_MODEL_FILE = path.resolve(configRoot, env.OFFICE_MODEL_FILE);
  for (const key of ['OFFICE_PI_BIN', 'OFFICE_LLAMA_BIN', 'CHROMIUM_EXECUTABLE_PATH']) {
    if (env[key]?.includes('/')) env[key] = path.resolve(configRoot, env[key]);
  }
  const bundledNode = path.join(__dirname, 'bin', 'node');
  const nodeExec = (await isExecutable(bundledNode)) ? bundledNode : process.execPath;
  env.PATH = [path.dirname(nodeExec), '/opt/homebrew/bin', '/usr/local/bin', env.PATH || '/usr/bin:/bin'].join(':');
  env.OFFICE_OPEN = '0';
  env.PYTHONDONTWRITEBYTECODE = '1';
  const log = await fs.open(path.join(support, 'office.log'), 'a', 0o600);
  let child;
  try {
    child = spawn(nodeExec, [path.join(runtime, 'scripts', 'local.mjs')], {
      cwd: runtime,
      env,
      detached: true,
      stdio: ['ignore', log.fd, log.fd]
    });
  } finally {
    await log.close();
  }
  let failed = false;
  child.on('error', () => {
    failed = true;
  });
  child.unref();
  const end = Date.now() + 30000;
  try {
    do {
      if (await health(base, identity, version, workspaceRoot))
        return {url: base + '/', startedPid: child.pid, ...warning};
      if (failed || child.exitCode !== null || child.signalCode !== null) break;
      await delay(300);
    } while (Date.now() < end);
    throw Error('办公室未能启动。详情见 ~/Library/Application Support/Agent Office/office.log。');
  } catch (error) {
    child.kill('SIGTERM');
    throw error;
  }
}
module.exports = {launchOffice};
if (require.main === module)
  launchOffice({existing: process.argv[2]}).then(
    v => console.log(JSON.stringify(v)),
    e => {
      if (e.offices) console.log(JSON.stringify({offices: e.offices}));
      else console.error(e.message);
      process.exitCode = 1;
    }
  );
