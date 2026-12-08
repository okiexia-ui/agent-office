import {randomUUID} from 'node:crypto';
import {projectFingerprint, projectEvidenceStore} from './project-evidence.mjs';
import {
  UNSANDBOXED_OPT_IN,
  protectedOfficePort,
  spawnNpmTest,
  testEnvironment,
  unattendedTestRunner
} from './project-test-sandbox.mjs';
import {constants} from 'node:fs';
import {open, realpath} from 'node:fs/promises';
import path from 'node:path';
import {stripVTControlCharacters} from 'node:util';

const command = 'npm test';
const maxOutput = 24000;
const json = (data, status = 200) => Response.json(data, {status, headers: {'Cache-Control': 'no-store'}});
const normalized = p => (process.platform === 'win32' || process.platform === 'darwin' ? p.toLowerCase() : p);
function overlaps(a, b) {
  const [left, right] = [normalized(a), normalized(b)];
  return left === right || left.startsWith(right + path.sep) || right.startsWith(left + path.sep);
}

async function testScript(projectPath) {
  let file;
  try {
    if ((await realpath(projectPath)) !== projectPath) return '';
    file = await open(
      path.join(projectPath, 'package.json'),
      constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | constants.O_NONBLOCK
    );
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 1024 * 1024) return '';
    const script = JSON.parse(await file.readFile('utf8')).scripts?.test;
    return typeof script === 'string' ? script.trim().slice(0, 400) : '';
  } catch {
    return '';
  } finally {
    await file?.close();
  }
}

async function readCommand(request) {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json' || !request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 128) {
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
}

// A failure reason, with an optional note, in at most 600 characters.
function summarizeFailure(run, note = '') {
  const lines = run.output
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);
  const snippet = lines.slice(-8).join(' | ');
  const prefix =
    run.status === 'stopped'
      ? 'npm test 已停止'
      : run.exitCode === null
        ? 'npm test 执行失败'
        : `npm test 失败（退出码 ${run.exitCode}）`;
  const raw = snippet ? `${prefix}：${snippet}` : `${prefix}。`;
  const room = 600 - note.length;
  if (raw.length <= room) return raw + note;
  return raw.slice(0, room - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' + note;
}

const sandboxNote = '（自动测试在隔离环境中运行：不能联网或读取个人目录，只能写入项目和临时文件夹。）';
const unsandboxedRefusal =
  '没有自动运行 npm test：测试会执行成员写的代码，而当前运行方式无法把测试隔离。请查看改动后在「项目」中手动运行测试；如愿意承担风险，可设置 ' +
  UNSANDBOXED_OPT_IN +
  '=1 允许不隔离运行。';
// The person's own test action runs with their rights.
const manualLaunch = ({project, onOutput, onError, onExit}) =>
  spawnNpmTest({cwd: project, env: testEnvironment(), onOutput, onError, onExit});

// Runs a project's `npm test` two ways. fetch() serves the person's explicit test action, after
// they have seen the script, with their own rights. runDirect() serves automatic checks such as
// the Coordinator's auto_project_test: those run code that members wrote while nobody watches, so
// they run only in the test sandbox (project-test-sandbox.mjs) unless the person opted out of it.
export function createProjectChecks({
  timeout = 120000,
  evidenceDir,
  officeDir,
  unattendedRunner = unattendedTestRunner
} = {}) {
  const store = evidenceDir ? projectEvidenceStore(evidenceDir) : null;
  const records = new Map();
  let closed = false;
  function isRunning(projectPath) {
    return [...records.values()].some(r => r.run.status === 'running' && overlaps(r.path, projectPath));
  }
  function start(projectPath, sessionId, run, receipt, launch = manualLaunch) {
    let reason = '',
      force,
      handle = null,
      exited = false;
    function append(chunk) {
      run.output = (run.output + stripVTControlCharacters(chunk)).slice(-maxOutput);
    }
    function signal(name) {
      handle?.signal(name);
    }
    function stop(why = 'stopped') {
      if (reason || run.status !== 'running') return;
      reason = why;
      signal('SIGTERM');
      force = setTimeout(() => signal('SIGKILL'), 1000).unref();
    }
    const timer = setTimeout(() => stop('timeout'), timeout).unref();
    const done = new Promise(resolve => {
      const onError = code => append('\n无法启动 npm 测试（' + code + '）。');
      const onExit = async code => {
        if (exited) return;
        exited = true;
        clearTimeout(timer);
        // A test may leave descendants holding no pipes. Stop the whole group on explicit cancellation.
        if (reason) signal('SIGKILL');
        clearTimeout(force);
        if (reason === 'timeout') append('\n测试超时，已停止。');
        const finished = {
          status: reason === 'stopped' ? 'stopped' : !reason && code === 0 ? 'passed' : 'failed',
          exitCode: code,
          finishedAt: new Date().toISOString()
        };
        if (receipt) {
          // A proof applies only if the project still matches the tree the subprocess started on.
          if (
            finished.status !== 'passed' ||
            !receipt.snapshot ||
            (await projectFingerprint(projectPath, officeDir)) !== receipt.snapshot
          )
            receipt.snapshot = null;
          Object.assign(receipt, finished);
          try {
            await store.save(sessionId, receipt);
          } catch {
            receipt.snapshot = null;
            append('\n无法持久化验收记录。');
          }
        }
        Object.assign(run, finished);
        resolve();
      };
      // Starting a sandboxed test can take a moment; a stop that arrives first ends it at once.
      Promise.resolve()
        .then(() =>
          launch({
            project: projectPath,
            port: protectedOfficePort(),
            dataDir: officeDir,
            onOutput: append,
            onError,
            onExit
          })
        )
        .then(
          started => {
            handle = started;
            if (reason && !exited) signal('SIGKILL');
          },
          error => {
            onError(error?.code || 'ERROR');
            onExit(null);
          }
        );
    });
    records.delete(sessionId);
    if (records.size >= 64) {
      const oldest = [...records].find(([, record]) => record.run.status !== 'running');
      if (oldest) records.delete(oldest[0]);
    }
    records.set(sessionId, {path: projectPath, run, receipt, stop, done});
    return run;
  }
  return {
    isRunning,
    async runDirect(projectPath, abortSignal) {
      if (closed) return {passed: false, exitCode: null, status: 'stopped', output: '', reason: '工作台正在关闭。'};
      if (abortSignal?.aborted)
        return {passed: false, exitCode: null, status: 'stopped', output: '', reason: 'npm test 已取消。'};
      const script = await testScript(projectPath);
      if (!script)
        return {
          passed: false,
          exitCode: null,
          status: 'failed',
          output: '',
          reason: '项目的 package.json 中没有可运行的 test 脚本。'
        };
      const runner = await unattendedRunner();
      if (!runner) return {passed: false, exitCode: null, status: 'failed', output: '', reason: unsandboxedRefusal};
      if (closed) return {passed: false, exitCode: null, status: 'stopped', output: '', reason: '工作台正在关闭。'};
      if (abortSignal?.aborted)
        return {passed: false, exitCode: null, status: 'stopped', output: '', reason: 'npm test 已取消。'};
      if (isRunning(projectPath))
        return {passed: false, exitCode: null, status: 'failed', output: '', reason: '该项目已有测试正在运行。'};
      const run = {
        id: randomUUID(),
        status: 'running',
        exitCode: null,
        output: '',
        startedAt: new Date().toISOString(),
        finishedAt: null
      };
      const directId = 'direct-' + run.id;
      start(projectPath, directId, run, null, runner.launch);
      const record = records.get(directId);
      const onAbort = () => record?.stop('stopped');
      if (abortSignal) {
        if (abortSignal.aborted) onAbort();
        else abortSignal.addEventListener('abort', onAbort, {once: true});
      }
      try {
        await record.done;
      } finally {
        abortSignal?.removeEventListener('abort', onAbort);
        records.delete(directId);
      }
      const passed = run.status === 'passed' && run.exitCode === 0;
      return {
        passed,
        exitCode: run.exitCode,
        status: run.status,
        output: run.output,
        reason: passed
          ? 'npm test 通过（退出码 0）' + (runner.sandboxed ? '，在隔离环境中运行。' : '。')
          : summarizeFailure(run, runner.sandboxed && run.status === 'failed' ? sandboxNote : '')
      };
    },
    async evidence(session, runId) {
      const label = 'npm test（会话 ' + session.id + '，运行 ' + runId + '）';
      const reject = reason => ({passed: false, reason: label + '：' + reason});
      if (session.status === 'running' || isRunning(session.projectPath)) return reject('项目仍有运行中的操作。');
      const receipt = records.get(session.id)?.receipt ?? (await store?.read(session.id));
      if (!receipt || receipt.id !== runId || receipt.sessionId !== session.id)
        return reject('找不到匹配的最新测试记录。');
      if (receipt.status !== 'passed' || receipt.exitCode !== 0)
        return reject('测试未成功，退出码 ' + String(receipt.exitCode) + '。');
      if (
        receipt.revision !== session.updatedAt ||
        !receipt.snapshot ||
        (await projectFingerprint(session.projectPath, officeDir)) !== receipt.snapshot
      )
        return reject('项目快照已变化或无法验证，请重新运行测试。');
      return {passed: true, reason: label + ' 退出码为 0，项目快照一致。'};
    },
    runFor: id => records.get(id)?.run,
    async fetch(request, session) {
      const {id, projectPath, status} = session;
      const stop = new URL(request.url).pathname.endsWith('/stop');
      if (closed) return json({error: '工作台正在关闭。'}, 503);
      if (!['GET', 'POST'].includes(request.method) || (stop && request.method !== 'POST'))
        return json({error: '不支持该操作。'}, 405);
      const record = records.get(id);
      if (stop) {
        if (record?.run.status === 'running') record.stop();
        return json({available: !!record, run: record?.run ?? null});
      }
      const script = await testScript(projectPath);
      if (request.method === 'GET') {
        const saved = !record && (await store?.read(id));
        const recent = saved && {
          id: saved.id,
          status: saved.status === 'running' ? 'stopped' : saved.status,
          exitCode: saved.exitCode,
          startedAt: saved.startedAt,
          finishedAt: saved.finishedAt,
          output: '服务重启前的输出未保留。'
        };
        return json({available: !!script, script, run: record?.run ?? recent ?? null});
      }
      const fields = await readCommand(request);
      if (fields?.command !== command) return json({error: '请选择 npm test。'}, 400);
      if (!script) return json({error: '项目的 package.json 中没有可运行的 test 脚本。'}, 409);
      if (closed || status === 'running' || isRunning(projectPath))
        return json({error: '这个项目还有工作在运行，结束后可以测试。'}, 409);
      const run = {
        id: randomUUID(),
        status: 'running',
        exitCode: null,
        output: '',
        startedAt: new Date().toISOString(),
        finishedAt: null
      };
      const receipt = store && {
        ...run,
        output: undefined,
        sessionId: id,
        revision: session.updatedAt,
        snapshot: await projectFingerprint(projectPath, officeDir)
      };
      // Invalidate older proof before starting. A crash cannot revive an earlier passing run.
      if (receipt) await store.save(id, receipt);
      return json({available: true, script, run: start(projectPath, id, run, receipt)}, 202);
    },
    async close() {
      closed = true;
      for (const r of records.values()) r.stop();
      await Promise.all([...records.values()].map(r => r.done));
    }
  };
}
