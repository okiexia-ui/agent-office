#!/usr/bin/env node
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import {defaultHome, macLegacyOffices, macSupport, selectOffice} from '../scripts/office-location.mjs';
import path from 'node:path';
import {parseArgs} from 'node:util';

const usage = `Agent Office · 本地 3D 办公室

用法：agent-office [start] [选项]

  --no-open          启动服务并打印地址，手动打开浏览器
  --port <端口>      本机端口，默认 3080，0 表示自动选择
  --data-dir <目录>  仅本次使用指定的数据目录
  --use-existing <目录>  记住已有办公室（含 state.json），以后直接启动即可
  -h, --help         查看帮助
  -v, --version      查看版本

新办公室默认保存在 ~/.agent-office/pi/office。CLI 与 Mac App 共用选定目录。
按 Ctrl+C 停止办公室。`;

async function chooseOffice(offices) {
  const list = offices
    .map(
      ({dataDir, members, recent}, i) =>
        i + 1 + '. ' + JSON.stringify(dataDir) + '（' + members + ' 位成员，最近活动 ' + recent + '）'
    )
    .join('\n');
  const prompt = '找到多个本地办公室，请选择以后从 CLI 和 Mac App 打开的办公室：\n' + list;
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new Error(prompt + '\n请在终端选择，或用 --use-existing <目录> 指定。');
  console.error(prompt);
  const terminal = createInterface({input: process.stdin, output: process.stderr});
  try {
    const index = (await terminal.question('请输入序号（回车取消）：')).trim();
    return /^\d+$/.test(index) ? offices[Number(index) - 1]?.dataDir : null;
  } finally {
    terminal.close();
  }
}

async function main() {
  const {values, positionals} = parseArgs({
    options: {
      'no-open': {type: 'boolean'},
      port: {type: 'string'},
      'data-dir': {type: 'string'},
      'use-existing': {type: 'string'},
      help: {type: 'boolean', short: 'h'},
      version: {type: 'boolean', short: 'v'}
    },
    allowPositionals: true
  });
  if (values.help) return console.log(usage);
  if (values.version) {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    return console.log(manifest.version);
  }
  if (positionals.length > 1 || (positionals.length && positionals[0] !== 'start'))
    throw new Error('未知命令。使用 agent-office --help 查看用法。');
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 22 || (major === 22 && minor < 19)) throw new Error('需要 Node.js 22.19 或更新版本。');

  const port = values.port ?? process.env.OFFICE_PORT ?? '3080';
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new Error('端口需要是 0 到 65535 之间的整数。');
  process.env.OFFICE_PORT = String(Number(port));
  process.env.OFFICE_HOME = path.resolve(process.env.OFFICE_HOME || defaultHome());
  process.env.OFFICE_DATA_DIR = await selectOffice({
    home: process.env.OFFICE_HOME,
    once: values['data-dir'],
    existing: values['use-existing'],
    environment: process.env.OFFICE_DATA_DIR,
    legacy:
      process.platform === 'darwin' && process.env.OFFICE_HOME === defaultHome()
        ? () => macLegacyOffices(macSupport())
        : [],
    choose: chooseOffice
  });

  // Run in this process so signals and exit codes belong to the local server.
  // Only the validated startup options may reach the source launcher's internal arguments.
  process.argv.splice(2, Infinity, '--reuse-running', ...(values['no-open'] ? [] : ['--open']));
  await import('../scripts/local.mjs');
}

main().catch(error => {
  console.error('Agent Office：' + error.message);
  process.exitCode = 1;
});
