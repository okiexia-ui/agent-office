// One foreground process owns the office server, Pi inbox loop and optional GGUF server.
import fs from 'node:fs/promises';
import {unwatchFile, watchFile} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {execFile, spawn} from 'node:child_process';
import {setTimeout as delay} from 'node:timers/promises';
import {parseEnv} from 'node:util';
import lockfile from 'proper-lockfile';
import {startOfficeServer} from './dev.mjs';
import {createOfficeQuota} from './office-quota.mjs';
import {openOfficeScheduler} from './office-scheduler.mjs';
import {createLocalEventBus} from './local-events.mjs';
import {detectLegacyHarnessServices} from './legacy-harness-services.mjs';
import {createChannelHandoff} from './channel-handoff.mjs';
import {openMcpClientHub} from './mcp-client-hub.mjs';
import {formatMemoryContext, openOfficeMemory} from './office-memory.mjs';
import {VERSION} from '../worker/index.js';
import {officeRunnerDir, activeOfficeUrl, macSupport} from './office-location.mjs';
import {describeProtection, protectOfficeData} from './office-backup.mjs';
import {preflightPi, generatePi} from './pi-process.mjs';
import {preparePiModel} from './pi-model.mjs';
import {runOfficePi} from './pi-office.mjs';
import {openAgentStudio} from './agent-studio.mjs';
import {openProjectSessions} from './project-sessions.mjs';
import {setProtectedOfficePort} from './project-test-sandbox.mjs';
import {findCodex, generateCodex} from './project-codex.mjs';
import {createAgyReviewer} from './project-agy.mjs';
import {createHarnessLead} from './project-harness.mjs';
import {generateApi, generateApiProject} from './studio-provider.mjs';
import {openCoordinator} from './coordinator-engine.mjs';
import {createCliTaskExecutor, createMcpTaskExecutor, createProjectTaskExecutor} from './coordinator-executors.mjs';
import {createCoordinatorRuntime, planningMember} from './coordinator-runtime.mjs';
import {coordinatorService} from './coordinator-service.mjs';
import {createPrivateChatIntake, legacyHarnessRunning} from './coordinator-intake.mjs';
import {createPiFiles} from './pi-files.mjs';
import {
  PiSetupError,
  detectServices,
  findGgufFiles,
  findLlamaServer,
  piSettingsEnv,
  readPiSettings,
  validatePiSettings,
  writePiSettings
} from './pi-setup.mjs';

const root = path.resolve(import.meta.dirname, '..');

// The local edition needs Node.js 22.19 or newer; the optional Pi CLI requires it too.
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
  console.error(
    `Agent Office 本地版需要 Node.js 22.19 或更新版本，当前是 ${process.versions.node}。\n` +
      '请从 https://nodejs.org 安装长期支持版（LTS），或在终端运行 brew install node，然后重新启动。'
  );
  process.exit(1);
}

// --env-file=<path> loads settings such as OFFICE_PORT or OFFICE_MODEL_FILE (npm run local
// passes .env.local). Variables already set in the environment take precedence.
const envFile = process.argv.find(arg => arg.startsWith('--env-file='))?.slice('--env-file='.length);
if (envFile) {
  const text = await fs.readFile(path.resolve(root, envFile), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  });
  for (const [name, value] of Object.entries(parseEnv(text))) if (!(name in process.env)) process.env[name] = value;
}
// --open shows the workspace in the default browser once it is ready.
const openWhenReady = process.argv.includes('--open') && process.env.OFFICE_OPEN !== '0';
function openBrowser(url) {
  if (process.send) {
    process.send({type: 'open-office', url});
    return;
  }
  const [command, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['cmd', ['/c', 'start', '', url]]
        : ['xdg-open', [url]];
  spawn(command, args, {stdio: 'ignore', detached: true})
    .on('error', () => console.log('请在浏览器中打开 ' + url))
    .unref();
}

// Source checkouts keep their original layout. The packaged CLI supplies a home
// that is independent of npm's cache, the package version and the working directory.
const officeHome = path.resolve(process.env.OFFICE_HOME || path.join(root, '.office-local'));
const runtimeDir = path.join(officeHome, 'pi');
const stateDir = path.resolve(process.env.OFFICE_DATA_DIR || path.join(runtimeDir, 'office'));
const env = {...process.env, OFFICE_PI_LOCAL: '1'};
const workspaceRoot = env.OFFICE_WORKSPACE_ROOT ? await fs.realpath(env.OFFICE_WORKSPACE_ROOT) : null;
if (workspaceRoot) env.OFFICE_WORKSPACE_ROOT = workspaceRoot;
const shared = process.argv.includes('--shared');
const codex = !shared && workspaceRoot ? await findCodex(env) : null;
const harnessLead = codex ? await createHarnessLead(env) : null;
const eventBus = shared ? null : createLocalEventBus();
const handoff = shared
  ? null
  : createChannelHandoff({
      onChange: () => eventBus?.publish('office.changed', {path: '/api/local/handoff', at: Date.now()})
    });
if (shared && !env.OFFICE_REMOTE_ORIGIN)
  throw new Error('共享模式需要设置 OFFICE_REMOTE_ORIGIN 和 AGENT_OFFICE_TOKEN。');
if (!shared) {
  delete env.OFFICE_REMOTE_ORIGIN;
  delete env.AGENT_OFFICE_TOKEN;
}
// Where `npm run pi:install` (or the workbench's install button) puts the Pi CLI. The Mac app
// points this at its configured office so an install survives app updates.
const piRuntimeDir = path.resolve(env.OFFICE_PI_RUNTIME_DIR || path.join(officeHome, 'pi-runtime'));
const piRuntimeBin = path.join(piRuntimeDir, 'node_modules', '.bin', 'pi');
if (!env.OFFICE_PI_BIN) {
  const bundled = piRuntimeBin;
  env.OFFICE_PI_BIN = (await fs.access(bundled).then(
    () => true,
    () => false
  ))
    ? bundled
    : 'pi';
}

// Pi's model comes from .env.local (fixed while running) or from settings saved in the workbench.
const piSettingsFile = path.join(stateDir, 'studio', 'pi-model.json');
const envModel = Boolean(env.OFFICE_MODEL_FILE || env.OFFICE_MODEL_URL);
let piSettings = envModel || shared ? null : await readPiSettings(piSettingsFile);

const controller = new AbortController();
const {signal} = controller;
if (workspaceRoot) {
  const granted = await fs.stat(workspaceRoot, {bigint: true});
  const stopOnChange = () => {
    if (signal.aborted) return;
    console.error('工作区授权已变更，正在停止办公室。请重新打开并选择文件夹。');
    controller.abort();
  };
  const options = {bigint: true, interval: 1000, persistent: false};
  const location = path.join(homedir(), '.agent-office', 'workspace-location.json');
  const checkRoot = current => {
    if (current.dev !== granted.dev || current.ino !== granted.ino) stopOnChange();
  };
  const checkPreference = async () => {
    try {
      const saved = JSON.parse(await fs.readFile(location, 'utf8'));
      if (
        saved.workspaceRoot !== workspaceRoot ||
        saved.device !== String(granted.dev) ||
        saved.inode !== String(granted.ino)
      )
        stopOnChange();
    } catch {
      stopOnChange();
    }
  };
  watchFile(workspaceRoot, options, checkRoot);
  watchFile(location, options, checkPreference);
  signal.addEventListener(
    'abort',
    () => {
      unwatchFile(workspaceRoot, checkRoot);
      unwatchFile(location, checkPreference);
    },
    {once: true}
  );
  await checkPreference();
  if (signal.aborted) throw Error('请重新打开 Agent Office 并确认工作区。');
}
for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => controller.abort());

// A second launch can request a different (or ephemeral) port. Look up the
// port held by this data directory's lock owner and confirm that process is live.
const instanceId = randomUUID();
async function runningOfficeUrl(addressFile) {
  const deadline = Date.now() + 3000;
  do {
    const url = await activeOfficeUrl(addressFile, signal, {workspaceRoot, version: VERSION});
    if (url) return url;
    await delay(100, undefined, {signal});
  } while (Date.now() < deadline);
  throw new Error('这个办公室已有运行中的进程。请查看原终端的地址，或停止原进程后再启动。');
}

function mcpClient(url) {
  let requestId = 0;
  return async (method, params = {}) => {
    const id = ++requestId;
    const r = await fetch(url + '/mcp', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
      headers: {'Content-Type': 'application/json', Accept: 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id, method, params})
    });
    if (!r.ok) throw new Error('办公室 MCP 连接失败，HTTP ' + r.status);
    const data = await r.json();
    if (data.id !== id || !data.result || data.result.isError)
      throw new Error(data.error?.message || data.result?.content?.[0]?.text || '办公室 MCP 返回无效结果。');
    return data.result;
  };
}

let office,
  scheduler,
  quota,
  dataProtection,
  model,
  studio,
  projects,
  coordinator,
  coordinatorEngine,
  intake,
  files,
  mcpHub,
  memory,
  stopPi,
  unlock,
  call,
  modelTypes,
  guardTaskUpdates,
  taskStatuses,
  guardVisualTasks,
  visualsEnabled,
  reportVisualSteps;
const localAvailable = () => Boolean(model && !model.stopped?.aborted && !signal.aborted);
// What the workbench shows about the local model: 'starting' while a configured model
// loads, 'ready', 'failed' (with the reason), 'stopped', or 'off' when none is configured.
const piConfigured = () => Boolean(envModel || piSettings || shared);
let piFailure = '';
const localStatus = () => {
  if (localAvailable()) return {state: 'ready'};
  if (!piConfigured()) return {state: 'off'};
  if (piFailure) return {state: 'failed', error: piFailure};
  return {state: model ? 'stopped' : 'starting'};
};

// Work that would be cut short if the office stopped now: running workbench tasks and
// office tasks in progress for members this process runs (Pi and studio agents).
async function runningWork(origin) {
  let tasks = 0,
    sessions = 0;
  if (projects) {
    const list = await (await projects.fetch(new Request(origin + '/api/studio/projects'))).json();
    sessions = (list.sessions || []).filter(s => s.status === 'running' || s.progress?.operation === 'test').length;
  }
  if (call) {
    const {tasks: active = []} = await call('office_list_tasks', {status: 'active'});
    tasks = active.filter(t => t.agentId === 'pi-local' || String(t.agentId).startsWith('agent-')).length;
  }
  const goals = coordinator ? await coordinator.activeCount() : 0;
  return {running: sessions + tasks + goals, sessions, tasks, ...(goals && {goals})};
}
// /api/local/* lets the Mac app ask what is still running and stop this office (and the
// local model) when it quits. The server already rejects other origins; the custom
// header also forces a CORS preflight, so no web page can trigger these.
async function desktopControl(request) {
  const url = new URL(request.url);
  if (request.headers.get('x-agent-office-control') !== '1')
    return Response.json({error: '缺少本机控制请求头。'}, {status: 403});
  if (url.pathname === '/api/local/instance' && request.method === 'GET')
    return Response.json(
      {
        id: instanceId,
        version: VERSION,
        workspaceRoot,
        ...(dataProtection?.warning && {warning: dataProtection.warning})
      },
      {headers: {'Cache-Control': 'no-store'}}
    );
  if (url.pathname === '/api/local/activity' && request.method === 'GET')
    return Response.json(await runningWork(url.origin), {headers: {'Cache-Control': 'no-store'}});
  if (url.pathname === '/api/local/pi' && request.method === 'GET')
    return Response.json(await piSetup(), {headers: {'Cache-Control': 'no-store'}});
  if (url.pathname === '/api/local/pi' && request.method === 'POST') return savePiSetup(request);
  if (url.pathname === '/api/local/pi/install' && request.method === 'POST') {
    if (shared) return Response.json({error: '共享办公室不能在这里安装。'}, {status: 409});
    installPi();
    return Response.json({install: piInstall}, {status: 202});
  }
  if (url.pathname === '/api/local/shutdown' && request.method === 'POST') {
    console.log('收到停止请求，正在关闭办公室和本机模型…');
    setTimeout(() => controller.abort(), 50);
    return Response.json({stopping: true}, {status: 202});
  }
  return Response.json({error: 'Not found.'}, {status: 404});
}

// The variables Pi runs with: .env.local first, otherwise the saved workbench settings.
async function piEnv() {
  const merged = {...env, ...(envModel ? {} : piSettingsEnv(piSettings))};
  if (merged.OFFICE_MODEL_FILE && !merged.OFFICE_LLAMA_BIN) {
    const llama = await findLlamaServer(merged);
    if (llama) merged.OFFICE_LLAMA_BIN = llama;
  }
  return merged;
}

async function bootPi() {
  piFailure = '';
  try {
    const effective = await piEnv();
    const version = await preflightPi({env: effective, signal});
    console.log('正在连接本机模型…');
    model = await preparePiModel({env: effective, runtimeDir, signal});
    await studio?.syncBuiltin();
    const builtin = studio?.builtin() || {
      id: 'pi-local',
      name: 'Pi（本机）',
      role: ('本机 Pi · ' + model.modelName).slice(0, 80)
    };
    stopPi = await startAgent(builtin, null, error => {
      console.error(error.message);
      if (shared) controller.abort();
    });
    console.log(`Pi ${version} · ${model.modelName}`);
  } catch (error) {
    if (shared || signal.aborted) throw error;
    piFailure = error.message;
    console.error('本机 Pi 启动失败：' + error.message + ' 仍可使用 API 连接。');
  }
}

// Switching models from the workbench: stop Pi and its model, then load the new settings.
let piSwitch = Promise.resolve();
function restartPi() {
  piSwitch = piSwitch.then(async () => {
    const previous = model;
    model = null;
    piFailure = '';
    await stopPi?.().catch(() => {});
    stopPi = null;
    await previous?.close().catch(error => console.error(error.message));
    if (signal.aborted) return;
    if (piConfigured()) {
      await studio?.syncBuiltin({starting: true}).catch(error => console.error(error.message));
      await bootPi();
    } else await studio?.syncBuiltin().catch(error => console.error(error.message));
    await studio?.restore();
  });
  return piSwitch;
}

// The same pinned install as `npm run pi:install`, started from Pi's settings.
let piInstall = {state: 'idle'};
async function piPackage() {
  const {scripts} = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
  const spec = scripts?.['pi:install']?.match(/@earendil-works\/pi-coding-agent@[\w.-]+/)?.[0];
  if (!spec) throw new Error('找不到 Pi 运行环境的版本信息。');
  return spec;
}
function installPi() {
  if (piInstall.state === 'running') return;
  piInstall = {state: 'running'};
  (async () => {
    const spec = await piPackage();
    const bundledNpm = path.join(path.dirname(process.execPath), 'npm');
    const npm =
      env.OFFICE_NPM_BIN ||
      ((await fs.access(bundledNpm).then(
        () => true,
        () => false
      ))
        ? bundledNpm
        : 'npm');
    await fs.mkdir(piRuntimeDir, {recursive: true});
    const args = [
      'install',
      '--prefix',
      piRuntimeDir,
      '--ignore-scripts',
      '--save-exact',
      '--no-audit',
      '--no-fund',
      spec
    ];
    await new Promise((resolve, reject) =>
      execFile(
        npm,
        args,
        {env: process.env, timeout: 300000, maxBuffer: 4 * 1024 * 1024, signal},
        (error, _out, err) => (error ? reject(Object.assign(error, {detail: String(err || '').trim()})) : resolve())
      )
    );
    await fs.access(piRuntimeBin);
    env.OFFICE_PI_BIN = piRuntimeBin;
    piCli = {at: 0};
    piInstall = {state: 'done'};
    console.log('已安装 Pi 运行环境：' + spec);
  })().catch(error => {
    const detail = (error.detail || '').split('\n').filter(Boolean).slice(-3).join(' ').slice(0, 400);
    piInstall = {
      state: 'failed',
      error:
        error.code === 'ENOENT'
          ? '找不到 npm。请安装 Node.js 后重试。'
          : error.killed
            ? '安装超过 5 分钟没有完成，已停止。请检查网络后重试。'
            : '安装没有完成' + (detail ? '：' + detail : '。请检查网络后重试。')
    };
    console.error('Pi 运行环境安装失败：' + piInstall.error);
  });
}

let piCli = {at: 0};
async function piSetup() {
  // One consistent answer per request: the install state is read first, and the CLI check
  // belongs to the CLI path in use at that moment. An install sets OFFICE_PI_BIN before it
  // reports "done", so a finished install is never paired with a check of the old path.
  const install = {...piInstall};
  const bin = env.OFFICE_PI_BIN;
  let cli = piCli;
  if (cli.bin !== bin || Date.now() - cli.at > 20000) {
    try {
      cli = {at: Date.now(), bin, version: await preflightPi({env: {...env, OFFICE_PI_BIN: bin}, signal})};
    } catch (error) {
      cli = {at: Date.now(), bin, error: error.message};
    }
    // Remembered only while that CLI is still the one in use.
    if (env.OFFICE_PI_BIN === bin) piCli = cli;
  }
  const current = envModel
    ? env.OFFICE_MODEL_FILE
      ? {file: env.OFFICE_MODEL_FILE}
      : {url: env.OFFICE_MODEL_URL, model: env.OFFICE_MODEL_ID || ''}
    : piSettings;
  const [llama, services, files] = await Promise.all([findLlamaServer(env), detectServices(), findGgufFiles()]);
  return {
    status: localStatus(),
    install: {...install, package: await piPackage().catch(() => null), dir: piRuntimeDir},
    source: shared ? 'shared' : envModel ? 'env' : piSettings ? 'settings' : null,
    current,
    modelName: model?.modelName || null,
    pi: {version: cli.version || null, error: cli.error || null},
    llama,
    services,
    files
  };
}

async function savePiSetup(request) {
  if (shared || envModel)
    return Response.json(
      {error: shared ? '共享办公室不能在这里更换模型。' : '本机模型由 .env.local 配置。请在那里修改后重新启动。'},
      {status: 409}
    );
  let body;
  try {
    body = await request.json();
  } catch {
    return Response.json({error: '请求格式无效。'}, {status: 400});
  }
  let next = null;
  if (!body?.clear) {
    try {
      next = validatePiSettings(body);
      if (
        next.file &&
        !(await fs.stat(next.file).then(
          s => s.isFile(),
          () => false
        ))
      )
        throw new PiSetupError('找不到这个模型文件。');
    } catch (error) {
      if (error instanceof PiSetupError) return Response.json({error: error.message}, {status: 400});
      throw error;
    }
  }
  await writePiSettings(piSettingsFile, next);
  piSettings = next;
  void restartPi();
  return Response.json({status: piConfigured() ? {state: 'starting'} : {state: 'off'}}, {status: 202});
}

function syncStudioMember(id, profile) {
  return office.setAgentEnabled(id, profile.enabled, {
    name: profile.name,
    role: profile.role,
    model: profile.connectionId === 'local' ? 'Pi' : 'API'
  });
}

async function startAgent(profile, connection, onStopped = () => {}) {
  signal.throwIfAborted();
  if (!connection && !localAvailable()) throw new Error('本机模型暂不可用。');
  const lifetime = new AbortController();
  const signals = [signal, lifetime.signal];
  if (!connection && model.stopped) signals.push(model.stopped);
  const agentSignal = AbortSignal.any(signals);
  function instructions() {
    if (profile.id === 'pi-local' && !studio) return '';
    const current = profile.id === 'pi-local' ? studio.builtin() : profile;
    return ['你是' + current.name + '。你的职责是' + current.role + '。', current.instructions]
      .filter(Boolean)
      .join('\n');
  }
  const avatar = connection ? 'API' : 'Pi';
  const workspace = !connection && files ? await files.rootFor(profile.id) : undefined;
  const ready = Promise.withResolvers();
  let boardLease;
  const run = runOfficePi({
    call: scheduler
      ? async (name, args) => {
          if (name === 'office_publish_visual' && args.require_active_task && args.task_id)
            scheduler.expectBoardVisual(args.task_id, boardLease?.id, args.request_id);
          const useLease =
            name === 'office_claim_task' ||
            name === 'office_heartbeat' ||
            (name === 'office_update_task' && boardLease?.taskId === args.task_id);
          const result = await call(name, useLease && boardLease ? {...args, lease_id: boardLease.id} : args);
          if (result.lease) boardLease = {taskId: result.task.id, id: result.lease.id};
          if (
            name === 'office_update_task' &&
            result.task?.id === boardLease?.taskId &&
            result.task.status !== 'active'
          )
            boardLease = null;
          return result;
        }
      : call,
    agentId: profile.id,
    name: profile.name,
    role: profile.role,
    model: modelTypes.includes(avatar) ? avatar : modelTypes[0],
    signal: agentSignal,
    guardTaskUpdates,
    taskStatuses,
    guardVisualTasks,
    visualsEnabled,
    reportVisualSteps,
    subscribeWake: eventBus
      ? cb =>
          eventBus.subscribe(event => {
            if (event.type === 'office.changed') cb();
          })
      : undefined,
    handoff,
    getMemoryContext: memory
      ? queryText => formatMemoryContext(memory.relevantForPrompt(queryText, {limit: 5}))
      : undefined,
    onStream: eventBus
      ? evt => {
          if (evt.done) {
            eventBus.publish('chat.done', {
              scope: evt.scope,
              agentId: evt.agentId,
              agentName: evt.agentName,
              messageId: evt.messageId,
              at: Date.now()
            });
          } else {
            eventBus.publish('chat.delta', {
              scope: evt.scope,
              agentId: evt.agentId,
              agentName: evt.agentName,
              messageId: evt.messageId,
              content: evt.content,
              reasoning: evt.reasoning,
              at: Date.now()
            });
          }
        }
      : undefined,
    onReady: ready.resolve,
    generate: (prompt, {signal, useWorkspace, request, onDelta, onToolStep}) => {
      if (connection) {
        const allowedToolIds = Array.isArray(profile.mcpTools) ? profile.mcpTools : [];
        const tools = mcpHub && allowedToolIds.length ? mcpHub.toolsForMember(allowedToolIds) : [];
        return generateApi(connection, prompt, {
          signal,
          instructions: instructions(),
          onUsage: used => studio?.recordUsage(profile.id, used),
          ...(onDelta ? {onDelta} : {}),
          ...(tools.length
            ? {
                tools,
                executeTool: (mappedName, args, {signal: toolSignal}) =>
                  mcpHub.callAuthorizedTool(allowedToolIds, mappedName, args, {signal: toolSignal}),
                onToolStep
              }
            : {})
        });
      }
      return !model
        ? Promise.reject(new Error('本机模型正在切换，请稍后重试。'))
        : generatePi(prompt, {
            signal,
            instructions: instructions(),
            env: model.env,
            workspace: useWorkspace ? workspace : undefined,
            allowHostRead: false,
            nativeApps: Boolean(
              !workspaceRoot &&
              useWorkspace &&
              workspace &&
              /\b(?:TextEdit|Finder|Preview|Mac|macOS)\b|访达|文本编辑|预览(?:应用|程序|中|里|打开|查看)/i.test(
                request || ''
              )
            )
          });
    },
    onError: error => console.error(profile.name + '：' + error.message)
  }).then(() => {
    if (!lifetime.signal.aborted && !signal.aborted) throw new Error('Agent 运行已中断。');
  });
  // Registration/capacity errors must reach the creating form, while later
  // exits update the saved profile's runtime status.
  run.catch(error => {
    ready.reject(error);
    if (!lifetime.signal.aborted && !signal.aborted) onStopped(error);
  });
  await Promise.race([
    ready.promise,
    run.then(() => {
      throw new Error('办公室已停止。');
    })
  ]);
  return async () => {
    lifetime.abort();
    await run.catch(() => {});
  };
}

try {
  await fs.mkdir(runtimeDir, {recursive: true, mode: 0o700});
  if (!shared) await fs.mkdir(stateDir, {recursive: true, mode: 0o700});
  const lockDir = shared ? runtimeDir : stateDir;
  const target = shared ? new URL(env.OFFICE_REMOTE_ORIGIN).origin : await fs.realpath(stateDir);
  const runnerDir = officeRunnerDir(lockDir, target);
  await fs.mkdir(runnerDir, {recursive: true});
  const addressFile = path.join(runnerDir, 'instance.json');
  unlock = await lockfile.lock(runnerDir).catch(async error => {
    if (error.code !== 'ELOCKED') throw error;
    // Started twice (for example a second double-click): show the office already running.
    if (openWhenReady || process.argv.includes('--reuse-running')) {
      const url = await runningOfficeUrl(addressFile);
      if (openWhenReady) openBrowser(url);
      console.log('Agent Office 已经在运行：' + url);
      process.exit(0);
    }
    throw new Error('这个办公室已经在运行。请打开已启动的工作台。');
  });
  // Data protection comes before any service opens the office: back up 2.16 data, then mark it.
  if (!shared) {
    dataProtection = await protectOfficeData(stateDir, {
      backupRoot: path.resolve(
        env.OFFICE_BACKUP_DIR ||
          (process.platform === 'darwin' ? path.join(macSupport(), 'Backups') : path.join(officeHome, 'backups'))
      )
    });
    const note = describeProtection(dataProtection);
    if (note) console.log(note);
    if (dataProtection.status === 'newer' || dataProtection.reconcile?.code === 1)
      throw new Error(dataProtection.warning);
    if (dataProtection.warning) console.error('警告：' + dataProtection.warning);
    quota = createOfficeQuota({env, signal});
    scheduler = openOfficeScheduler({dir: path.join(stateDir, 'scheduler'), allowance: quota.allowance});
  }
  if (!shared)
    studio = await openAgentStudio({
      dir: path.join(stateDir, 'studio'),
      harnessAvailable: Boolean(harnessLead),
      startAgent,
      registerMember: syncStudioMember,
      localRole: () => (model ? ('本机 Pi · ' + model.modelName).slice(0, 80) : '本机 Pi 助手'),
      stopProjects: id => projects?.stopAgent(id),
      updateMember: (id, fields) => office.setMemberProfile(id, fields),
      moveMember: (id, seatId) => office.setMemberSeat(id, seatId),
      styleMember: (id, appearance) => office.setMemberAppearance(id, appearance),
      markOffline: syncStudioMember,
      localAvailable,
      localStatus
    });
  if (studio) files = createPiFiles(stateDir, id => id === 'pi-local' || studio.isLocalPi(id));
  if (!shared)
    projects = await openProjectSessions({
      scheduler,
      dir: path.join(stateDir, 'projects'),
      workspaceRoot,
      codexAvailable: Boolean(codex),
      harnessLead,
      agyReviewer: harnessLead && (await createAgyReviewer(env)),
      onCodingChange: () => eventBus?.publish('office.changed', {path: '/api/studio/projects', at: Date.now()}),
      localAvailable,
      localStatus,
      async resolveMember(id) {
        const managed = await studio.projectAgent(id);
        if (managed) {
          const kind = managed.connectionId === 'local' ? 'pi' : 'api';
          return {
            ...managed,
            kind,
            available: managed.enabled !== false && (kind === 'pi' ? localAvailable() : Boolean(managed.connection))
          };
        }
        if (!call) return null;
        const {agents} = await call('office_get_state', {});
        return studio.unmanagedProjectMember(id, agents);
      },
      officeCall: (name, args) => call(name, args),
      generate: async (prompt, {signal: turnSignal, project, member}) => {
        const instructions = [
          member.name && '你是' + member.name + '。',
          member.role && '职责：' + member.role,
          member.instructions
        ]
          .filter(Boolean)
          .join('\n');
        try {
          if (member.kind === 'codex')
            return await generateCodex(codex, prompt, {
              signal: AbortSignal.any([turnSignal, signal]),
              project,
              instructions
            });
          if (member.kind === 'api')
            return await generateApiProject(member.connection, prompt, {
              signal: AbortSignal.any([turnSignal, signal]),
              project,
              instructions,
              onUsage: used => studio?.recordUsage(member.id, used)
            });
          if (!model) throw new Error('本机模型暂不可用或正在切换，请稍后重试。');
          return await generatePi(prompt, {
            signal: AbortSignal.any([turnSignal, signal, ...(model.stopped ? [model.stopped] : [])]),
            project,
            instructions,
            env: model.env
          });
        } finally {
          eventBus?.publish('office.changed', {path: '/api/studio/projects', at: Date.now()});
        }
      }
    });
  if (studio) {
    const projectExecutor = createProjectTaskExecutor({
      validateFolder: rawPath => projects.validateFolder(rawPath),
      tempDir: path.join(stateDir, 'coordinator', 'tmp'),
      generateProject: async (prompt, {signal: runSignal, project, instructions, profile, connection, onUsage}) => {
        try {
          if (profile?.connectionId !== 'local' && connection) {
            return await generateApiProject(connection, prompt, {
              signal: runSignal,
              project,
              instructions,
              onUsage
            });
          }
          if (!model || model.stopped?.aborted) throw new Error('本机模型暂不可用或正在切换，请稍后重试。');
          const signals = [runSignal, signal, model.stopped].filter(Boolean);
          return await generatePi(prompt, {
            signal: AbortSignal.any(signals),
            project,
            instructions,
            env: model.env
          });
        } finally {
          eventBus?.publish('office.changed', {path: '/api/coordinator/activity', at: Date.now()});
        }
      }
    });
    const mcpExecutor = createMcpTaskExecutor({
      officeCall: (name, args) => {
        if (!call) throw new Error('办公室 MCP 通道尚未就绪。');
        return call(name, args);
      },
      subscribeWake: eventBus
        ? cb =>
            eventBus.subscribe(event => {
              if (event.type === 'office.changed') cb();
            })
        : undefined
    });
    const externalMembers = async () => {
      if (!call) return [];
      const state = await call('office_get_state', {}).catch(() => null);
      if (!Array.isArray(state?.agents)) return [];
      const nowMs = state.serverTime ?? Date.now();
      const ttlMs = (state.presenceTtlSeconds ?? 300) * 1000;
      return state.agents
        .filter(a => {
          if (!a?.id || a.managedDisabled) return false;
          if (a.id === 'pi-local' || studio.projectAgent(a.id)) return false;
          return a.lastSeen != null && nowMs - a.lastSeen <= ttlMs;
        })
        .map(a => ({id: a.id, name: a.name, role: a.role || ''}));
    };
    const cliExecutor = createCliTaskExecutor({env});
    const callbacks = createCoordinatorRuntime({
      profiles: () => studio.coordinatorProfiles(),
      localModel: () => (localAvailable() ? model : null),
      recordUsage: (id, used) => {
        studio.recordUsage(id, used);
        eventBus?.publish('office.changed', {path: '/api/coordinator/activity', at: Date.now()});
      },
      projectTest: (sessionId, runId) => projects.testEvidence(sessionId, runId),
      runProjectTest: (projectPath, testSignal) => projects.runProjectTest(projectPath, testSignal),
      externalMembers,
      cliExecutor,
      executeProject: projectExecutor.execute,
      executeMcp: mcpExecutor.execute,
      signal
    });
    const rawEngine = await openCoordinator({
      scheduler,
      planningMember,
      onScheduleChange: () => eventBus?.publish('office.changed', {path: '/api/coordinator/activity', at: Date.now()}),
      dir: path.join(stateDir, 'coordinator'),
      ...callbacks,
      validateProjectPath: rawPath => projects.validateFolder(rawPath),
      signal
    });
    const engine = eventBus
      ? {
          ...rawEngine,
          async tick() {
            const hasActive = async () =>
              (await rawEngine.list()).some(g => ['planning', 'running', 'replanning'].includes(g.status));
            const before = await hasActive().catch(() => false);
            await rawEngine.tick();
            if (before || (await hasActive().catch(() => false)))
              eventBus.publish('office.changed', {path: '/api/coordinator/activity', at: Date.now()});
          }
        }
      : rawEngine;
    coordinatorEngine = rawEngine;
    coordinator = coordinatorService({
      engine,
      members: callbacks.members,
      cliProviders: cliExecutor.providers,
      workspaceRoot,
      onChange: () => eventBus?.publish('office.changed', {path: '/api/coordinator/goals', at: Date.now()})
    });
  }
  if (!shared) {
    mcpHub = openMcpClientHub({
      dir: path.join(stateDir, 'studio'),
      onChange: () => eventBus?.publish('office.changed', {path: '/api/local/mcp-servers', at: Date.now()})
    });
    memory = openOfficeMemory({
      dir: stateDir,
      onChange: () => eventBus?.publish('office.changed', {path: '/api/local/memory', at: Date.now()})
    });
  }
  const intakePause =
    coordinator && !shared ? await legacyHarnessRunning().catch(() => '无法核对旧版接单服务状态') : '';
  office = await startOfficeServer({
    intakePause,
    scheduler,
    quota,
    legacyServices: shared ? [] : await detectLegacyHarnessServices(),
    coordinator,
    stateDir,
    env,
    memberFiles: files,
    projects,
    events: eventBus,
    handoff,
    mcpHub,
    memory,
    control: desktopControl,
    studioFetch:
      studio && (req => (call ? studio.fetch(req) : Response.json({error: '办公室正在启动。'}, {status: 503})))
  });
  // Automatic project tests may use loopback, but never this office's own API.
  setProtectedOfficePort(Number(new URL(office.url).port || 80));
  await fs.writeFile(addressFile, JSON.stringify({id: instanceId, port: Number(new URL(office.url).port || 80)}), {
    mode: 0o600
  });
  console.log('本机工作台 ' + office.url + '/');
  // An old desktop startup record identifies a legacy binding during migration.
  // Keep new launches (including temporary directory overrides) out of that discovery.
  if (!shared) console.log((env.OFFICE_DESKTOP_RUNTIME ? '当前桌面办公室数据 ' : '办公室数据 ') + stateDir);
  if (openWhenReady) openBrowser(office.url + '/');
  const rpc = mcpClient(office.url);
  const {tools} = await rpc('tools/list');
  const schema = name => tools.find(t => t.name === name)?.inputSchema.properties;
  modelTypes = schema('office_register_agent')?.model?.enum;
  if (!modelTypes?.length) throw new Error('办公室未提供成员登记工具。');
  guardTaskUpdates = !!schema('office_update_task')?.expected_status;
  taskStatuses = schema('office_update_task')?.status?.enum ?? ['done', 'paused'];
  guardVisualTasks = !!schema('office_publish_visual')?.require_active_task;
  visualsEnabled = Boolean(schema('office_publish_visual') && schema('office_list_visuals'));
  reportVisualSteps = Boolean(schema('office_report_step'));
  call = async (name, args) => {
    const reply = await rpc('tools/call', {name, arguments: args});
    return reply.structuredContent ?? JSON.parse(reply.content[0].text);
  };
  if (
    studio &&
    (piConfigured() || studio.hasBuiltinSettings() || (codex && !(await call('office_get_state', {})).agents.length))
  ) {
    // A configured but still loading (or offline) model has an editable seat.
    await studio.syncBuiltin({starting: true}).catch(error => console.error(error.message));
  }
  // Restore disabled seats and API runners before potentially loading a large GGUF.
  await studio?.restore({deferLocal: true});
  if (piConfigured()) await bootPi();
  await studio?.restore();
  await projects?.restoreQueued?.();
  coordinator?.start();
  // Private chats to the Harness seat become Coordinator goals while this process runs.
  if (coordinator && !shared) {
    const budget = Number(env.OFFICE_PRIVATE_CHAT_BUDGET);
    intake = createPrivateChatIntake({
      scheduler,
      officeCall: (name, args) => call(name, args),
      coordinator: coordinatorEngine,
      saveGoalReply: office.saveGoalReply,
      legacyCheck: async () => intakePause,
      ...(Number.isSafeInteger(budget) && budget > 0 && {tokenBudget: budget}),
      baseUrl: () => office.url,
      wake: () => coordinator.wake(),
      subscribe: eventBus
        ? cb =>
            eventBus.subscribe(event => {
              if (event.type === 'office.changed') cb();
            })
        : undefined,
      onError: error => console.error('私聊接单：' + error.message)
    });
    await intake.start();
  }
  console.log(shared ? '正在使用远程共享办公室。' : '可以在本地工作台创建 Agent。');
  if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, {once: true}));
} catch (error) {
  if (!signal.aborted) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  controller.abort();
  const closingProjects = projects?.close();
  const closingIntake = intake?.stop();
  scheduler?.close();
  handoff?.stop();
  try {
    await closingIntake;
    await coordinator?.close();
    await Promise.allSettled([closingProjects, studio?.close(), stopPi?.(), mcpHub?.close()]);
    await model?.close();
  } finally {
    try {
      eventBus?.close();
      await office?.close();
    } finally {
      try {
        memory?.close();
      } catch {}
      await unlock?.();
    }
  }
}
