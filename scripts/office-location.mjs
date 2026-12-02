import {createHash, randomUUID} from 'node:crypto';
import {link, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

export const defaultHome = () => path.join(homedir(), '.agent-office');
export const macSupport = () => path.join(homedir(), 'Library', 'Application Support', 'Agent Office');

// Older bound .apps recorded their resolved data directory at startup. The portable app
// can use that local record even after it has replaced the old app in Finder.
export async function macLegacyOffices(support) {
  const dirs = [path.join(support, 'Office')];
  let log;
  try {
    log = await open(path.join(support, 'office.log'), 'r');
    const {size} = await log.stat();
    const start = Math.max(0, size - 256 * 1024);
    const buffer = Buffer.alloc(size - start);
    const {bytesRead} = await log.read(buffer, 0, buffer.length, start);
    const text = buffer.toString('utf8', 0, bytesRead);
    const records = text.matchAll(/^本机工作台 http:\/\/127\.0\.0\.1:\d+\/\r?\n办公室数据 ([^\r\n]+)$/gm);
    for (const [, dataDir] of records) if (path.isAbsolute(dataDir)) dirs.push(dataDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  } finally {
    await log?.close();
  }
  return [...new Set(dirs)];
}

async function inspectOffice(location, optional = false) {
  let directory, state, modified;
  try {
    directory = await realpath(location);
    const file = path.join(directory, 'state.json');
    state = JSON.parse(await readFile(file, 'utf8'));
    modified = (await stat(file)).mtimeMs;
  } catch (error) {
    if (optional && error.code === 'ENOENT') return null;
    throw new Error('无法读取已有办公室的 state.json，请检查目录：' + location);
  }
  if (
    state?.version !== 1 ||
    !Number.isSafeInteger(state.revision) ||
    state.revision < 0 ||
    !Array.isArray(state.activities) ||
    !Array.isArray(state.agents) ||
    !state.agents.every(a => typeof a?.id === 'string' && typeof a.name === 'string') ||
    !Array.isArray(state.tasks) ||
    !state.tasks.every(t => typeof t?.id === 'string' && typeof t.agentId === 'string' && typeof t.title === 'string')
  )
    throw new Error('state.json 的格式不属于支持的 Agent Office 数据：' + directory);
  const latest = state.activities.reduce((last, a) => (Number.isFinite(a?.time) && a.time > last ? a.time : last), 0);
  const time = latest || state.updatedAt || modified;
  const date = new Date(time);
  return {
    dataDir: directory,
    members: state.agents.length,
    recent: Number.isFinite(date.getTime()) ? date.toLocaleString('zh-CN', {hour12: false}) : '未知'
  };
}

async function savedOffice(file) {
  let saved;
  try {
    saved = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('无法读取办公室目录设置，请用 --use-existing 重新选择：' + file);
  }
  if (typeof saved?.dataDir !== 'string' || !path.isAbsolute(saved.dataDir))
    throw new Error('办公室目录设置无效，请用 --use-existing 重新选择：' + file);
  return (await inspectOffice(saved.dataDir)).dataDir;
}

async function remember(file, directory, replace) {
  await mkdir(path.dirname(file), {recursive: true, mode: 0o700});
  const temporary = file + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify({dataDir: directory}) + '\n', {mode: 0o600, flag: 'wx'});
  try {
    if (replace) await rename(temporary, file);
    else {
      try {
        await link(temporary, file);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        return await savedOffice(file);
      }
    }
    return directory;
  } finally {
    await unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

export async function selectOffice({home, once, existing, environment, legacy = [], choose}) {
  if (once !== undefined && existing !== undefined) throw new Error('--use-existing 与 --data-dir 不能同时使用。');
  if (once !== undefined) {
    if (!once.trim()) throw new Error('--data-dir 需要指定一个数据目录。');
    return path.resolve(once);
  }
  const file = path.join(home, 'office-location.json');
  if (existing !== undefined) {
    if (!existing.trim()) throw new Error('--use-existing 需要指定一个已有办公室目录。');
    return remember(file, (await inspectOffice(path.resolve(existing))).dataDir, true);
  }
  if (environment) return path.resolve(environment);
  const saved = await savedOffice(file);
  if (saved) return saved;

  const primary = path.join(home, 'pi', 'office');
  const candidates = new Map();
  const directories = typeof legacy === 'function' ? await legacy() : legacy;
  for (const location of new Set([primary, ...directories])) {
    const office = await inspectOffice(location, true);
    if (office) candidates.set(office.dataDir, office);
  }
  if (!candidates.size) return primary;
  if (candidates.size === 1) {
    const first = candidates.values().next().value;
    // The implicit default needs no preference. A later bound Mac launch may discover another legacy office.
    if ((await realpath(primary).catch(() => null)) === first.dataDir) return primary;
    return remember(file, first.dataDir, false);
  }
  const selected = await choose([...candidates.values()]);
  if (!candidates.has(selected)) throw new Error('已取消办公室选择。');
  return remember(file, (await inspectOffice(selected)).dataDir, false);
}

export function officeRunnerDir(lockDir, target) {
  const id = createHash('sha256').update(target).digest('hex').slice(0, 24);
  return path.join(lockDir, '.pi-runner-' + id);
}

export async function activeOfficeUrl(addressFile, signal, expected) {
  try {
    const {port, id} = JSON.parse(await readFile(addressFile, 'utf8'));
    if (!Number.isInteger(port) || port <= 0 || port > 65535 || typeof id !== 'string') return null;
    const url = 'http://127.0.0.1:' + port;
    const timeout = AbortSignal.timeout(500);
    const response = await fetch(url + '/api/local/instance', {
      headers: {'X-Agent-Office-Control': '1'},
      redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!response.ok) return null;
    const instance = await response.json();
    if (instance.id !== id) return null;
    if (expected && (instance.workspaceRoot !== expected.workspaceRoot || instance.version !== expected.version))
      return null;
    return url + '/';
  } catch {
    signal?.throwIfAborted();
  }
  return null;
}
