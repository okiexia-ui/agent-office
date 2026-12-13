import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

// Only classify explicit service errors. Model text, test logs and the project
// itself must never be able to trigger another billable invocation.
export function authenticationFailed(message) {
  if (/\b429\b|quota|usage limit|rate.?limit|budget|timed? ?out|timeout/i.test(message)) return false;
  const text = message.replace(/[_-]+/g, ' ');
  return (
    /\b401\b|\bunauthori[sz]ed\b|\bnot (?:logged|signed) in\b|未登录|登录已过期/i.test(text) ||
    /(?:login|authentication) (?:required|failed|error)|failed to authenticate/i.test(text) ||
    /please (?:run [^\n]{0,30}login|log in|sign in|log out and sign in)/i.test(text) ||
    /invalid grant|(?:token|session) expired|token could not be refreshed/i.test(text) ||
    /(?:invalid|expired|revoked) (?:api key|access token|refresh token)/i.test(text) ||
    /(?:access|refresh) token (?:has )?(?:expired|been revoked|reused|was already used)/i.test(text)
  );
}

export class LoginRequired extends Error {
  constructor(provider) {
    super(provider + ' 登录已失效，请重新登录。');
  }
}

export function loginStatus(binary, provider, options, signal) {
  // agy has an interactive login but no non-interactive login status command.
  if (provider === 'Antigravity') return Promise.resolve('unknown');
  const args = provider === 'Claude' ? ['auth', 'status', '--json'] : ['login', 'status'];
  return new Promise(resolve => {
    const child = execFile(
      binary,
      args,
      {
        ...options,
        signal,
        timeout: 8000,
        killSignal: 'SIGKILL',
        windowsHide: true,
        maxBuffer: 32768
      },
      (error, stdout, stderr) => {
        if (error && !Number.isInteger(error.code)) return resolve('unknown');
        if (provider === 'Claude') {
          try {
            const data = JSON.parse(stdout);
            if (data?.loggedIn === false) return resolve('out');
            if (data?.loggedIn === true && !error) return resolve('in');
          } catch {}
        } else {
          const text = stdout + '\n' + stderr;
          if (/^\s*not logged in\b/im.test(text)) return resolve('out');
          if (!error && /^\s*logged in\b/im.test(text)) return resolve('in');
        }
        resolve('unknown');
      }
    );
    child.stdin.end();
  });
}

export function loginReceipt(home, provider) {
  return path.join(home || homedir(), '.agent-office', 'login-' + provider.toLowerCase() + '.stamp');
}

// A stale session can still look signed in after a 401. Automatic retries
// require a sign-out transition or a fresh receipt. A manual retry is scoped
// to exactly one wait, including when the CLI has no usable status command.
export async function withProjectLogin({binary, provider, options, signal, onAuthWait}, invoke) {
  if (!onAuthWait) return invoke();
  const stamp = loginReceipt(options.env.HOME, provider);
  const marker = () =>
    stat(stamp).then(
      info => info.ino + ':' + info.mtimeMs,
      () => null
    );
  const probe = () => loginStatus(binary, provider, options, signal);
  signal.throwIfAborted();
  let current = await probe();
  let resumed = false;
  for (;;) {
    signal.throwIfAborted();
    const before = await marker();
    signal.throwIfAborted();
    if (current !== 'out') {
      try {
        return await invoke(resumed);
      } catch (error) {
        if (!(error instanceof LoginRequired)) throw error;
        resumed = true;
        signal.throwIfAborted();
        current = await probe();
      }
    }
    const command = {Claude: 'claude auth login', Codex: 'codex login', Antigravity: 'agy login'}[provider];
    let signedOut = current === 'out';
    let manual;
    function offerRetry() {
      manual = new AbortController();
      return onAuthWait(
        {id: randomUUID(), provider, command, since: new Date().toISOString(), requiresReceipt: !signedOut},
        () => manual.abort()
      );
    }
    await offerRetry();
    try {
      for (let ms = 3000; ; ms = Math.min(ms * 2, 15000)) {
        const wake = AbortSignal.any([signal, manual.signal]);
        await delay(ms, undefined, {signal: wake}).catch(error => {
          if (!manual.signal.aborted) throw error;
        });
        signal.throwIfAborted();
        current = await probe();
        signal.throwIfAborted();
        if (current === 'out') {
          signedOut = true;
          if (manual.signal.aborted) await offerRetry();
          continue;
        }
        if (manual.signal.aborted) break;
        if (current !== 'in') continue;
        const after = await marker();
        if (signedOut || (after !== null && after !== before)) break;
      }
    } finally {
      await onAuthWait(null);
    }
  }
}
