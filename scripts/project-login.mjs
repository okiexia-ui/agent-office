import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {lstat, mkdir, rename, unlink, writeFile} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {loginReceipt, loginStatus} from './project-auth.mjs';
import {findCodex} from './project-codex.mjs';
import {findClaude} from './project-harness.mjs';

async function login(provider) {
  if (provider !== 'Codex' && provider !== 'Claude') throw Error('请选择 Codex 或 Claude。');
  const binary = provider === 'Codex' ? await findCodex() : await findClaude(process.env);
  if (!binary) throw Error('没有找到 ' + provider + ' CLI，请检查安装位置。');
  const home = homedir();
  const env = {HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: process.env.LANG || 'en_US.UTF-8'};
  if (provider === 'Codex' && process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
  const options = {cwd: tmpdir(), env};
  const args = provider === 'Codex' ? ['login'] : ['auth', 'login'];
  // Only the interactive login runs on the terminal. Never capture credentials or print status diagnostics.
  const result = spawnSync(binary, args, {...options, stdio: 'inherit'});
  if (result.status !== 0) throw Error(provider + ' 登录未完成。');
  if ((await loginStatus(binary, provider, options)) !== 'in')
    throw Error('未能确认 ' + provider + ' 登录状态。确认登录成功后，可在任务中手动继续。');

  const receipt = loginReceipt(home, provider);
  const dir = path.dirname(receipt);
  await mkdir(dir, {recursive: true, mode: 0o700});
  if (!(await lstat(dir)).isDirectory()) throw Error('登录回执目录无效。');
  // Atomic replacement also avoids following a stamp symlink or relying on clock resolution.
  const temp = receipt + '.' + randomUUID();
  await writeFile(temp, '', {mode: 0o600, flag: 'wx'});
  try {
    await rename(temp, receipt);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
  console.log(provider + ' 登录已确认，正在等待登录的任务会自动继续。');
}

login(process.argv[2]).catch(error => {
  console.error(error.code ? '无法保存登录回执，请检查 ~/.agent-office 权限或在任务中手动继续。' : error.message);
  process.exitCode = 1;
});
