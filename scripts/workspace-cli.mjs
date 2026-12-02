// The launcher starts this service process inside the approved workspace policy.
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline/promises';
import path from 'node:path';
import {parseEnv} from 'node:util';
import {defaultHome, macLegacyOffices, macSupport, selectOffice} from './office-location.mjs';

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

async function start() {
  const [options] = process.argv.slice(2);
  const {port, dataDir, existing, noOpen} = JSON.parse(options);
  if (!process.env.OFFICE_WORKSPACE_ROOT) throw Error('请通过 agent-office 启动并授权工作区。');
  if (process.platform === 'darwin') {
    const support = macSupport();
    const env = await readFile(path.join(support, '.env.local'), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const settings = parseEnv(env);
    if (settings.OFFICE_PORT) process.env.OFFICE_PORT ??= settings.OFFICE_PORT;
    for (const key of ['OFFICE_MODEL_FILE', 'OFFICE_PI_RUNTIME_DIR']) {
      if (settings[key]) process.env[key] ??= path.resolve(support, settings[key]);
    }
    const llama = settings.OFFICE_LLAMA_BIN;
    if (llama) process.env.OFFICE_LLAMA_BIN ??= llama.includes('/') ? path.resolve(support, llama) : llama;
  }
  const selectedPort = port ?? process.env.OFFICE_PORT ?? '3080';
  if (!/^\d+$/.test(selectedPort) || Number(selectedPort) > 65535) throw Error('端口需要是 0 到 65535 之间的整数。');
  process.env.OFFICE_PORT = String(Number(selectedPort));
  process.env.OFFICE_HOME = path.resolve(process.env.OFFICE_HOME || defaultHome());
  process.env.OFFICE_DATA_DIR = await selectOffice({
    home: process.env.OFFICE_HOME,
    once: dataDir,
    existing,
    environment: process.env.OFFICE_DATA_DIR,
    legacy:
      process.platform === 'darwin' && process.env.OFFICE_HOME === defaultHome()
        ? () => macLegacyOffices(macSupport())
        : [],
    choose: chooseOffice
  });
  process.argv.splice(2, Infinity, '--reuse-running', ...(noOpen ? [] : ['--open']));
  await import('./local.mjs');
}

start().catch(error => {
  console.error('Agent Office：' + error.message);
  process.exitCode = 1;
});
