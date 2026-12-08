// Automatic project tests run code that members wrote, with nobody watching. They run only where
// that code can reach nothing but the project (project-test-sandbox.sb): loopback network except
// the office itself, writes to the project and a fresh temporary folder, and no reads of the home
// folder or the office's data.
//
// macOS cannot apply a second sandbox inside a sandboxed process, and the CLI and the Mac app run
// the office inside the workspace sandbox. The CLI launcher, which is not sandboxed, therefore runs
// the tests on the office's behalf (serveProjectTests). An office that is not sandboxed applies the
// test sandbox itself. Elsewhere, including the Mac app, there is no sandbox for tests, so they run
// only after the person opts in with OFFICE_ALLOW_UNSANDBOXED_AUTO_TESTS=1.
import {execFile, spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm, stat} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const profile = fileURLToPath(new URL('./project-test-sandbox.sb', import.meta.url));
const sandboxExec = '/usr/bin/sandbox-exec';
// A parameter that must name a path but has nothing to allow or protect.
const nowhere = '/nonexistent/agent-office';
const START = 'agent-office:test-start';
const SIGNAL = 'agent-office:test-signal';
const OUTPUT = 'agent-office:test-output';
const EXIT = 'agent-office:test-exit';

export const UNSANDBOXED_OPT_IN = 'OFFICE_ALLOW_UNSANDBOXED_AUTO_TESTS';

function within(file, root) {
  const relative = path.relative(root, file);
  return relative === '' || (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative));
}

// The address of the running office, which tests must not reach. Set once the server listens.
let officePort = null;
export function setProtectedOfficePort(port) {
  officePort = Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

// The environment every project test gets. It carries no keys or tokens from the office.
export function testEnvironment({home = os.homedir(), tmp = os.tmpdir()} = {}) {
  const environment = {
    PATH: [path.dirname(process.execPath), process.env.PATH].filter(Boolean).join(path.delimiter),
    HOME: home,
    TMPDIR: tmp,
    LANG: process.env.LANG || 'en_US.UTF-8',
    CI: '1',
    NO_COLOR: '1',
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false'
  };
  if (process.platform === 'win32') {
    environment.SystemRoot = process.env.SystemRoot;
    environment.USERPROFILE = home;
  }
  return environment;
}

// Run `npm test` in its own process group; signal(name) reaches the whole group.
export function spawnNpmTest({cwd, env, command, args = [], onOutput, onError, onExit}) {
  const windows = process.platform === 'win32';
  const [file, argv] = command
    ? [command, [...args, 'npm', 'test']]
    : windows
      ? [process.execPath, [path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), 'test']]
      : ['npm', ['test']];
  const child = spawn(file, argv, {cwd, env, detached: !windows, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
  child.stdout.setEncoding('utf8').on('data', onOutput);
  child.stderr.setEncoding('utf8').on('data', onOutput);
  child.once('error', error => onError(error.code || 'ERROR'));
  child.once('close', code => onExit(code));
  return {
    signal(name) {
      if (!child.pid) return;
      try {
        if (windows) child.kill(name);
        else process.kill(-child.pid, name);
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
  };
}

function physical(file) {
  return realpath(file).catch(error => {
    if (error.code === 'ENOENT') return path.resolve(file);
    throw error;
  });
}

// Start `npm test` for a project inside the test sandbox. Rejects without starting anything
// when the project would put the home folder within reach.
export async function launchSandboxedTest({project, port, dataDir, onOutput, onError, onExit}) {
  const [projectPath, home] = await Promise.all([realpath(project), realpath(os.homedir())]);
  if (!(await stat(projectPath)).isDirectory()) throw Object.assign(new Error('项目不是文件夹。'), {code: 'ENOTDIR'});
  if (within(home, projectPath)) throw Object.assign(new Error('项目文件夹包含个人目录。'), {code: 'EACCES'});
  // A version manager keeps Node.js in the home folder. Allow reading its installation, never the
  // whole home folder.
  const prefix = path.dirname(path.dirname(await realpath(process.execPath)));
  const toolchain = within(prefix, home) && prefix !== home ? prefix : nowhere;
  const data = dataDir ? await physical(dataDir) : nowhere;
  const tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agent-office-test-')));
  const tmpHome = path.join(tmp, 'home');
  const cleanup = () => rm(tmp, {recursive: true, force: true}).catch(() => {});
  try {
    await mkdir(tmpHome, {mode: 0o700});
    const args = [
      ['PROJECT', projectPath],
      ['TMP', tmp],
      ['HOME', home],
      ['TOOLCHAIN', toolchain],
      ['DATA', data],
      ['OFFICE_PORT', String(Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3080)]
    ].flatMap(([name, value]) => ['-D', name + '=' + value]);
    // The test sees a temporary home folder, so tools find no personal settings instead of
    // failing on the ones the sandbox will not let them read.
    return spawnNpmTest({
      cwd: projectPath,
      env: testEnvironment({home: tmpHome, tmp}),
      command: sandboxExec,
      args: [...args, '-f', profile],
      onOutput,
      onError,
      onExit: code => {
        cleanup();
        onExit(code);
      }
    });
  } catch (error) {
    await cleanup();
    throw error;
  }
}

let probe;
// Whether this process may apply the test sandbox itself: macOS, and not already sandboxed.
export function canApplyTestSandbox() {
  probe ??=
    process.platform === 'darwin'
      ? new Promise(resolve =>
          execFile(sandboxExec, ['-p', '(version 1)(allow default)', '/usr/bin/true'], error => resolve(!error))
        )
      : Promise.resolve(false);
  return probe;
}

// The office's side of the CLI launcher's test service, over the launcher's IPC channel.
export function testServiceClient(proc = process) {
  if (proc.env.OFFICE_TEST_SANDBOX !== 'launcher' || typeof proc.send !== 'function') return null;
  const runs = new Map();
  function onMessage(message) {
    const run = runs.get(message?.id);
    if (!run) return;
    if (message.type === OUTPUT && typeof message.chunk === 'string') run.onOutput(message.chunk);
    if (message.type === EXIT) {
      finish(message.id);
      if (typeof message.error === 'string') run.onError(message.error);
      run.onExit(Number.isInteger(message.code) ? message.code : null);
    }
  }
  function onDisconnect() {
    for (const [id, run] of runs) {
      finish(id);
      run.onError('ECONNRESET');
      run.onExit(null);
    }
  }
  // Listening keeps the IPC channel, and so the process, alive. Listen only while tests run.
  function finish(id) {
    runs.delete(id);
    if (runs.size) return;
    proc.off('message', onMessage);
    proc.off('disconnect', onDisconnect);
  }
  // A callback keeps a closed channel from surfacing as an unhandled 'error' event.
  function send(message, onFailure = () => {}) {
    if (!proc.connected) return onFailure();
    proc.send(message, error => error && onFailure());
  }
  return {
    launch({project, port, dataDir, onOutput, onError, onExit}) {
      const id = randomUUID();
      if (!runs.size) {
        proc.on('message', onMessage);
        proc.on('disconnect', onDisconnect);
      }
      runs.set(id, {onOutput, onError, onExit});
      send({type: START, id, project, port, dataDir}, () =>
        queueMicrotask(() => {
          if (!runs.has(id)) return;
          finish(id);
          onError('ECONNRESET');
          onExit(null);
        })
      );
      return {signal: name => runs.has(id) && send({type: SIGNAL, id, signal: name})};
    }
  };
}

// The CLI launcher's side: run the office's automatic tests in the test sandbox, for projects
// inside the workspace the person authorized.
export function serveProjectTests(child, scope, launch = launchSandboxedTest) {
  const roots = [...new Set([scope.workspace, scope.cloudWorkspace].filter(Boolean))];
  const runs = new Map();
  const send = message => {
    if (child.connected) child.send(message, () => {});
  };
  async function start({id, project, port, dataDir}) {
    const run = {handle: null, pending: null};
    runs.set(id, run);
    const exit = (code, error) => {
      if (runs.get(id) !== run) return;
      runs.delete(id);
      send({type: EXIT, id, code, ...(error ? {error} : {})});
    };
    let failure;
    try {
      if (typeof project !== 'string' || !path.isAbsolute(project)) throw Object.assign(new Error(), {code: 'EINVAL'});
      const real = await realpath(project);
      if (!roots.some(root => within(real, root))) throw Object.assign(new Error(), {code: 'EACCES'});
      run.handle = await launch({
        project: real,
        port,
        dataDir: typeof dataDir === 'string' && path.isAbsolute(dataDir) ? dataDir : undefined,
        onOutput: chunk => send({type: OUTPUT, id, chunk}),
        onError: code => {
          failure = code;
        },
        onExit: code => exit(code, failure)
      });
      if (run.pending) run.handle.signal(run.pending);
    } catch (error) {
      exit(null, error.code || 'ERROR');
    }
  }
  function onMessage(message) {
    if (message?.type === START && typeof message.id === 'string' && message.id.length <= 64 && !runs.has(message.id))
      start(message);
    if (message?.type === SIGNAL) {
      const run = runs.get(message.id);
      const name = message.signal === 'SIGKILL' ? 'SIGKILL' : 'SIGTERM';
      if (run?.handle) run.handle.signal(name);
      else if (run) run.pending = name;
    }
  }
  child.on('message', onMessage);
  // Tests never outlive the office that asked for them.
  child.once('exit', () => {
    child.off('message', onMessage);
    for (const run of runs.values()) {
      if (run.handle) run.handle.signal('SIGKILL');
      else run.pending = 'SIGKILL';
    }
  });
}

// How the office runs an automatic test right now, or null when it must not run one.
export async function unattendedTestRunner({env = process.env, proc = process, canSandbox = canApplyTestSandbox} = {}) {
  const service = testServiceClient(proc);
  if (service) return {sandboxed: true, launch: service.launch};
  if (await canSandbox()) return {sandboxed: true, launch: launchSandboxedTest};
  if (env[UNSANDBOXED_OPT_IN] === '1')
    return {
      sandboxed: false,
      launch: async ({project, onOutput, onError, onExit}) =>
        spawnNpmTest({cwd: project, env: testEnvironment(), onOutput, onError, onExit})
    };
  return null;
}

export const protectedOfficePort = () => officePort;
