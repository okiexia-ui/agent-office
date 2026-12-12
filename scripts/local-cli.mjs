import {spawn} from 'node:child_process';
import {constants} from 'node:fs';
import {access, stat} from 'node:fs/promises';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';

export async function findLocalCli(name, env, override, fallbacks = []) {
  const candidates = env[override]
    ? [env[override]]
    : [
        ...(env.PATH || '')
          .split(path.delimiter)
          .filter(p => path.isAbsolute(p))
          .map(p => path.join(p, name)),
        path.join(env.HOME || homedir(), '.local/bin', name),
        ...fallbacks
      ];
  for (const file of new Set(candidates)) {
    if (!path.isAbsolute(file)) continue;
    try {
      await access(file, constants.X_OK);
      if ((await stat(file)).isFile()) return file;
    } catch {}
  }
  return null;
}

export function cliEnv(env) {
  return {HOME: env.HOME || homedir(), PATH: env.PATH, TMPDIR: tmpdir(), LANG: env.LANG || 'en_US.UTF-8'};
}

// A probe can itself own a PTY child. Stop the process group before resolving a cancellation.
export function runLocalCli(binary, args, {cwd, env, signal, input = '', name}) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const grouped = process.platform !== 'win32';
    const child = spawn(binary, args, {cwd, env, detached: grouped, windowsHide: true, stdio: 'pipe'});
    let output = '',
      diagnostic = '',
      failure;
    function stop() {
      if (!child.pid) return;
      try {
        if (grouped) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') child.kill('SIGKILL');
      }
    }
    signal.addEventListener('abort', stop, {once: true});
    child.stdout.setEncoding('utf8').on('data', chunk => {
      if (failure) return;
      output += chunk;
      if (output.length > 2 * 1024 * 1024) {
        failure = Error(name + ' 返回内容过长。');
        stop();
      }
    });
    child.stderr.setEncoding('utf8').on('data', chunk => {
      diagnostic = (diagnostic + chunk).slice(-8000);
    });
    child.once('error', () => {
      failure = Error(name + ' 启动失败，请检查安装路径和执行权限。');
    });
    child.stdin.on('error', error => {
      if (error.code !== 'EPIPE') {
        failure = Error('无法向 ' + name + ' 交接任务。');
        stop();
      }
    });
    child.once('close', code => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) return reject(signal.reason);
      if (failure) return reject(failure);
      resolve({code, output, diagnostic});
    });
    child.stdin.end(input);
  });
}

export function tokenUsage(usage, claude = false) {
  const valid = n => Number.isSafeInteger(n) && n >= 0;
  if (!valid(usage?.input_tokens) || !valid(usage?.output_tokens)) return null;
  const cache = claude ? [usage.cache_creation_input_tokens, usage.cache_read_input_tokens].filter(valid) : [];
  return {input: cache.reduce((sum, n) => sum + n, usage.input_tokens), output: usage.output_tokens};
}
