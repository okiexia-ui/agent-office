#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {readFile, realpath} from 'node:fs/promises';
import path from 'node:path';
import {createInterface} from 'node:readline/promises';
import {fileURLToPath} from 'node:url';
import {parseArgs} from 'node:util';
import {selectWorkspace} from '../scripts/workspace-location.mjs';
import {serveProjectTests} from '../scripts/project-test-sandbox.mjs';
import {buildWorkspaceSandboxArgs} from '../scripts/workspace-sandbox.mjs';

const usage = `Agent Office · 本地 3D 办公室

用法：agent-office [start] [选项]

  --workspace <目录>  授权并记住文稿中的专属工作区，可创建一个新文件夹
  --no-open          启动服务并打印地址，手动打开浏览器
  --port <端口>      本机端口，默认 3080，0 表示自动选择
  --data-dir <目录>  仅本次使用指定的办公室数据目录
  --use-existing <目录>  记住已有办公室（含 state.json），以后直接启动即可
  -h, --help         查看帮助
  -v, --version      查看版本

首次运行需明确授权工作区，CLI 和 Mac App 共用选择。
新办公室默认保存在 ~/.agent-office/pi/office。按 Ctrl+C 停止办公室。`;

async function chooseWorkspace({suggested, reason}) {
  if (reason) console.error(reason);
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw Error('请传入 --workspace <文稿中的专属子目录>，或在交互式终端启动以授权工作区。');
  const terminal = createInterface({input: process.stdin, output: process.stderr});
  try {
    const answer = (await terminal.question('工作区文件夹（回车选择 ' + suggested + '）：')).trim();
    const selected = answer ? path.resolve(answer) : suggested;
    const consent = await terminal.question(
      '允许 Agent Office 及其成员读写此文件夹（需要时创建）？\n' + selected + '\n[y/N] '
    );
    return /^(y|yes|是)$/i.test(consent.trim()) ? selected : null;
  } finally {
    terminal.close();
  }
}

function openOffice(message) {
  if (message?.type !== 'open-office' || typeof message.url !== 'string') return;
  let url;
  try {
    url = new URL(message.url);
  } catch {
    return;
  }
  if (
    url.protocol !== 'http:' ||
    url.hostname !== '127.0.0.1' ||
    url.pathname !== '/' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return;
  const [command, args] =
    process.platform === 'darwin'
      ? ['/usr/bin/open', [url.href]]
      : process.platform === 'win32'
        ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url.href]]
        : ['xdg-open', [url.href]];
  spawn(command, args, {stdio: 'ignore', detached: true})
    .on('error', () => console.error('请在浏览器中打开 ' + url.href))
    .unref();
}

async function main() {
  const {values, positionals} = parseArgs({
    options: {
      'no-open': {type: 'boolean'},
      port: {type: 'string'},
      workspace: {type: 'string'},
      'data-dir': {type: 'string'},
      'use-existing': {type: 'string'},
      help: {type: 'boolean', short: 'h'},
      version: {type: 'boolean', short: 'v'}
    },
    allowPositionals: true
  });
  if (values.help) return console.log(usage);
  if (values.version)
    return console.log(JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version);
  if (positionals.length > 1 || (positionals.length && positionals[0] !== 'start'))
    throw Error('未知命令。使用 agent-office --help 查看用法。');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw Error('需要 Node.js 22.19 或更新版本。');
  if (values['data-dir'] !== undefined && values['use-existing'] !== undefined)
    throw Error('--use-existing 与 --data-dir 不能同时使用。');
  for (const key of ['data-dir', 'use-existing'])
    if (values[key] !== undefined && !values[key].trim()) throw Error('--' + key + ' 需要指定一个目录。');
  if (values.port !== undefined && (!/^\d+$/.test(values.port) || Number(values.port) > 65535))
    throw Error('端口需要是 0 到 65535 之间的整数。');
  const scope = await selectWorkspace({requested: values.workspace, choose: chooseWorkspace});
  const service = await realpath(fileURLToPath(new URL('../scripts/workspace-cli.mjs', import.meta.url)));
  if (process.platform === 'darwin') {
    const within = (file, root) => file === root || file.startsWith(root + path.sep);
    if (
      (within(service, scope.documents) || within(service, scope.cloudDocuments)) &&
      !within(service, scope.workspace) &&
      !within(service, scope.cloudWorkspace)
    )
      throw Error('程序位于工作区以外的文稿目录。请将程序安装到文稿以外，再使用已授权的工作区。');
  }
  const options = {
    port: values.port,
    dataDir: values['data-dir'] && path.resolve(values['data-dir']),
    existing: values['use-existing'] && path.resolve(values['use-existing']),
    noOpen: Boolean(values['no-open'])
  };
  const nodeArgs = [service, JSON.stringify(options)];
  const mac = process.platform === 'darwin';
  const env = {...process.env, OFFICE_WORKSPACE_ROOT: scope.workspace};
  // macOS cannot sandbox a test again inside the sandboxed office, so this launcher runs the
  // office's automatic project tests in their own, stricter sandbox.
  if (mac) env.OFFICE_TEST_SANDBOX = 'launcher';
  else delete env.OFFICE_TEST_SANDBOX;
  // Relative paths supplied by callers refer to the launch directory, even
  // though all project work starts inside the authorized workspace.
  for (const name of ['OFFICE_HOME', 'OFFICE_DATA_DIR', 'OFFICE_MODEL_FILE', 'OFFICE_PI_RUNTIME_DIR']) {
    if (env[name]) env[name] = path.resolve(env[name]);
  }
  const child = spawn(
    mac ? '/usr/bin/sandbox-exec' : process.execPath,
    mac ? buildWorkspaceSandboxArgs(scope, process.execPath, nodeArgs) : nodeArgs,
    {
      cwd: scope.workspace,
      env,
      stdio: ['inherit', 'inherit', 'inherit', 'ipc']
    }
  );
  if (mac) serveProjectTests(child, scope);
  if (!options.noOpen && process.env.OFFICE_OPEN !== '0') {
    const open = message => {
      if (message?.type !== 'open-office') return;
      child.off('message', open);
      openOffice(message);
    };
    child.on('message', open);
  }
  const interrupt = () => child.kill('SIGINT');
  const terminate = () => child.kill('SIGTERM');
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', terminate);
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve(code ?? (signal === 'SIGINT' ? 130 : 1)));
    });
  } finally {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  }
}

main().catch(error => {
  console.error('Agent Office：' + error.message);
  if (process.platform === 'darwin' && ['EACCES', 'EPERM'].includes(error.code))
    console.error(
      '请在 macOS 的系统提示中允许终端访问所选文件夹，或在「系统设置 → 隐私与安全性 → 文件与文件夹」中检查权限。'
    );
  process.exitCode = 1;
});
