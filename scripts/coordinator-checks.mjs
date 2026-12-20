import {lookup} from 'node:dns/promises';
import {constants} from 'node:fs';
import fs from 'node:fs/promises';
import {request} from 'node:https';
import {isIP} from 'node:net';
import path from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {
  assertWorktreeDirectory,
  readWorktreeEvidence,
  recordWorktreeChecks,
  worktreeAttempt
} from './project-worktrees.mjs';

const MAX_FILE_BYTES = 1024 * 1024;

function normalizeCase(value) {
  return process.platform === 'darwin' || process.platform === 'win32' ? value.toLowerCase() : value;
}

function isInside(child, parent) {
  const c = normalizeCase(child);
  const p = normalizeCase(parent);
  const prefix = p.endsWith(path.sep) ? p : p + path.sep;
  return c === p || c.startsWith(prefix);
}

function relativeProjectPath(value, label) {
  if (
    typeof value !== 'string' ||
    !value.trim() ||
    value.length > 512 ||
    value.startsWith('/') ||
    value.includes('\\') ||
    value.includes('\u0000') ||
    /^[a-zA-Z]:/.test(value) ||
    value.split('/').some(segment => segment === '..')
  )
    throw new Error(label + ' 需要项目内的有效相对路径。');
  return value;
}

async function readProjectFile(projectPath, relPath, {readContent = false} = {}) {
  if (typeof projectPath !== 'string' || !projectPath.trim()) throw new Error('当前目标未绑定项目目录。');
  let root;
  try {
    root = await fs.realpath(projectPath);
  } catch {
    throw new Error('绑定的项目目录不存在或无法访问。');
  }
  const candidate = path.resolve(root, relPath);
  if (!isInside(candidate, root)) throw new Error('路径超出项目目录范围。');
  let target;
  try {
    target = await fs.realpath(candidate);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error('找不到指定文件：' + relPath);
    throw new Error('无法访问指定文件：' + relPath);
  }
  if (!isInside(target, root) || target === root) throw new Error('符号链接指向项目目录之外：' + relPath);
  let handle;
  try {
    handle = await fs.open(target, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('指定路径不是普通文件：' + relPath);
    if (!readContent) return null;
    if (stat.size > MAX_FILE_BYTES) throw new Error('文件超过 1 MiB 大小限制：' + relPath);
    return await handle.readFile('utf8');
  } catch (error) {
    if (error?.code === 'EISDIR') throw new Error('指定路径不是普通文件：' + relPath);
    if (error?.code === 'ELOOP') throw new Error('符号链接指向项目目录之外：' + relPath);
    throw error;
  } finally {
    await handle?.close();
  }
}

function publicIPv4(ip) {
  if (isIP(ip) !== 4) return false;
  const [a, b, c] = ip.split('.').map(Number);
  if ([0, 10, 127].includes(a) || a >= 224) return false;
  if ((a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127)) return false;
  if (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) return false;
  if (a === 198 && ([18, 19].includes(b) || (b === 51 && c === 100))) return false;
  return !(a === 203 && b === 0 && c === 113);
}

function publicURL(value) {
  if (typeof value !== 'string' || value.length > 2048 || !URL.canParse(value))
    throw new Error('链接需要完整 HTTPS 地址。');
  const u = new URL(value);
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.port ||
    !u.hostname.includes('.') ||
    /(?:^|\.)(?:localhost|local|internal|test|invalid|onion|home\.arpa)\.?$/i.test(u.hostname) ||
    (isIP(u.hostname) && !publicIPv4(u.hostname))
  )
    throw new Error('链接检查只接受公网 HTTPS 标准端口。');
  return u;
}

function pointerTokens(pointer) {
  if (
    typeof pointer !== 'string' ||
    pointer.length > 1024 ||
    (pointer !== '' && !pointer.startsWith('/')) ||
    /~(?:[^01]|$)/.test(pointer)
  )
    throw new Error('json_equals 需要有效的 JSON Pointer。');
  return pointer === ''
    ? []
    : pointer
        .slice(1)
        .split('/')
        .map(part => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

export function validateCoordinatorCheck(check) {
  if (!check || typeof check !== 'object' || Array.isArray(check)) throw new Error('需要程序检查对象。');
  const fields = {
    json: [],
    contains: ['value'],
    json_equals: ['pointer', 'value'],
    link: ['url'],
    project_test: ['session_id', 'run_id'],
    file_exists: ['path'],
    file_contains: ['path', 'value'],
    auto_project_test: []
  };
  if (
    !Object.hasOwn(fields, check.type) ||
    Object.keys(check).length !== fields[check.type].length + 1 ||
    !fields[check.type].every(k => Object.hasOwn(check, k))
  )
    throw new Error('无效的程序检查类型或字段。');
  if (
    (check.type === 'contains' || check.type === 'file_contains') &&
    (typeof check.value !== 'string' || !check.value.trim() || check.value.length > 4096)
  )
    throw new Error(check.type + ' 检查需要 1–4096 字符文本。');
  if (check.type === 'file_exists' || check.type === 'file_contains') relativeProjectPath(check.path, check.type);
  if (check.type === 'json_equals') {
    pointerTokens(check.pointer);
    const value = JSON.stringify(check.value);
    if (value === undefined || value.length > 4096) throw new Error('json_equals 需要可比较的 JSON 值。');
  }
  if (check.type === 'project_test') {
    const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    if (!uuid.test(check.session_id) || !uuid.test(check.run_id))
      throw new Error('project_test 需要项目会话和测试运行的 UUID。');
  }
  if (check.type === 'link') publicURL(check.url);
  return check;
}

// Resolve once per hop. The TLS connection is pinned to that answer; another lookup at
// connection time would let a public name be rebound to an internal address.
async function probe(url, signal, resolveHost, connect) {
  const answers = await resolveHost(url.hostname, {family: 4, all: true});
  signal.throwIfAborted();
  if (!answers.length || answers.some(a => !publicIPv4(a.address))) throw new Error('链接未解析为公网 IPv4 地址。');
  const address = answers[0].address;
  function headers(method) {
    return new Promise((resolve, reject) => {
      const req = connect(
        url,
        {
          method,
          ...(method === 'GET' && {headers: {Range: 'bytes=0-0'}}),
          agent: false,
          signal,
          family: 4,
          lookup: (_host, options, cb) => (options.all ? cb(null, [{address, family: 4}]) : cb(null, address, 4))
        },
        res => {
          const {statusCode, headers} = res;
          // Even a server which ignores Range cannot make the checker consume its body.
          res.destroy();
          resolve({status: statusCode, location: headers.location});
        }
      );
      req.on('error', reject);
      req.end();
    });
  }
  const result = await headers('HEAD');
  if (![403, 405, 501].includes(result.status)) return result;
  signal.throwIfAborted();
  return headers('GET');
}

export async function checkCoordinatorLink(source, signal, {resolveHost = lookup, connect = request} = {}) {
  let url = publicURL(source);
  const abort = AbortSignal.timeout(8000);
  const timeout = signal ? AbortSignal.any([signal, abort]) : abort;
  for (let i = 0; i <= 3; i++) {
    const wait = Promise.withResolvers();
    const cancel = () => wait.reject(new Error('链接检查超时或已取消。'));
    timeout.throwIfAborted();
    timeout.addEventListener('abort', cancel, {once: true});
    let response;
    try {
      response = await Promise.race([probe(url, timeout, resolveHost, connect), wait.promise]);
    } finally {
      timeout.removeEventListener('abort', cancel);
    }
    if (response.status >= 200 && response.status < 300) return;
    if (![301, 302, 303, 307, 308].includes(response.status) || !response.location)
      throw new Error('链接检查收到 HTTP ' + response.status + '。');
    url = publicURL(new URL(response.location, url).href);
  }
  throw new Error('链接重定向过多。');
}

export async function checkCoordinatorArtifact(
  input,
  verifyLink = checkCoordinatorLink,
  projectTest,
  projectHelpers = null
) {
  const context = input.worktree && worktreeAttempt(input);
  if (context) {
    const receipt = await readWorktreeEvidence(context);
    if (!receipt?.current || !receipt.artifact || receipt.artifact !== input.artifact)
      throw Object.assign(Error('工作树或交付内容已变化，无法核对执行回执。'), {confirmation: true});
    if (receipt.checks) return receipt.checks;
  }
  const test = context ? {exitCode: null} : null;
  const result = await measureChecks(input, verifyLink, projectTest, projectHelpers, test);
  if (!context) return result;
  return recordWorktreeChecks(context, {...result, ...test});
}

async function measureChecks(
  {task, artifact, signal, projectPath, project_path, worktree},
  verifyLink,
  projectTest,
  projectHelpers,
  test
) {
  projectPath ??= project_path;
  const measured = [];
  const checks = task.checks || [];
  for (const [index, check] of checks.entries()) {
    try {
      signal?.throwIfAborted();
      validateCoordinatorCheck(check);
      // A preceding check may have awaited network I/O or run project code.
      if (worktree && ['file_exists', 'file_contains', 'auto_project_test'].includes(check.type)) {
        await assertWorktreeDirectory(worktree);
        if (check.path?.split('/').some(name => normalizeCase(name) === '.git'))
          throw new Error('工作树检查不能读取 Git 元数据。');
      }
      if (check.type === 'contains' && !artifact.includes(check.value)) throw new Error('缺少指定文本。');
      if (check.type === 'json' || check.type === 'json_equals') {
        let value;
        try {
          value = JSON.parse(artifact);
        } catch {
          throw new Error('交付物不是可解析的 JSON。');
        }
        if (check.type === 'json_equals') {
          for (const key of pointerTokens(check.pointer)) {
            if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key))
              throw new Error('JSON 中缺少 ' + check.pointer + '。');
            value = value[key];
          }
          if (!isDeepStrictEqual(value, check.value)) throw new Error('JSON 值不符合断言 ' + check.pointer + '。');
        }
      }
      if (check.type === 'project_test') {
        if (!projectTest) throw new Error('当前办公室无法读取本机项目测试记录。');
        const result = await projectTest(check.session_id, check.run_id);
        if (result?.passed !== true) throw new Error(result?.reason || '项目测试记录不存在。');
        measured.push(result.reason);
      }
      if (check.type === 'link') {
        if (!artifact.includes(check.url)) throw new Error('交付物未包含计划指定的链接。');
        await verifyLink(check.url, signal);
      }
      if (check.type === 'file_exists') {
        await readProjectFile(projectPath, check.path);
      }
      if (check.type === 'file_contains') {
        const content = await readProjectFile(projectPath, check.path, {readContent: true});
        if (!content.includes(check.value)) throw new Error('文件 ' + check.path + ' 缺少指定文本。');
      }
      if (check.type === 'auto_project_test') {
        if (typeof projectPath !== 'string' || !projectPath.trim())
          throw new Error('当前目标未绑定项目目录，无法运行自动项目测试。');
        if (typeof projectHelpers?.runProjectTest !== 'function') throw new Error('当前办公室无法自动运行项目测试。');
        const result = await projectHelpers.runProjectTest(projectPath, signal);
        if (test) {
          test.exitCode = Number.isSafeInteger(result?.exitCode) ? result.exitCode : null;
          if (result?.passed === true && test.exitCode !== 0) throw new Error('自动项目测试缺少成功退出码。');
        }
        if (result?.passed !== true) throw new Error(result?.reason || '自动项目测试未通过。');
        if (result.reason) measured.push(result.reason);
      }
    } catch (error) {
      signal?.throwIfAborted();
      return {passed: false, reason: '第 ' + (index + 1) + ' 项程序检查失败：' + error.message};
    }
  }
  return {
    passed: true,
    reason: checks.length ? checks.length + ' 项程序检查通过。' + measured.join(' ') : '本节点没有声明程序检查。'
  };
}
