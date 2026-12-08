import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {LoginRequired, withProjectLogin} from '../scripts/project-auth.mjs';
import {openProjectSessions} from '../scripts/project-sessions.mjs';

async function fixture(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(tmpdir(), 'office-login-')));
  t.after(() => fs.rm(home, {recursive: true, force: true}));
  const binary = path.join(home, 'fake-cli');
  const status = value => fs.writeFile(path.join(home, 'state'), value);
  await fs.writeFile(
    binary,
    `#!${process.execPath}
const fs = require('node:fs');
const state = fs.readFileSync(__dirname + '/state', 'utf8');
const args = process.argv.slice(2).join(' ');
if (args === 'auth login' || args === 'login') {
  fs.appendFileSync(__dirname + '/calls', args+'\\n');
  process.exit(state === 'failed' ? 1 : 0);
}
console.error('private-status');
if (state === 'unknown') process.exit(2);
if (args === 'auth status --json') console.log(JSON.stringify({loggedIn:state === 'in'}));
else if (args === 'login status') console.error(state === 'in' ? 'Logged in using ChatGPT' : 'Not logged in');
else process.exit(3);
`,
    {mode: 0o700}
  );
  return {home, binary, status};
}

test('login helper requires a successful login and a confirmed status before replacing the selected receipt', async t => {
  const {home, binary, status} = await fixture(t);
  const env = {PATH: process.env.PATH, HOME: home, OFFICE_CODEX_BIN: binary, OFFICE_CLAUDE_BIN: binary};
  function login(provider, expected) {
    const result = spawnSync(process.execPath, ['scripts/project-login.mjs', provider], {env, encoding: 'utf8'});
    assert.equal(result.status, expected, result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /private-status/);
  }
  const codex = path.join(home, '.agent-office/login-codex.stamp');
  const claude = path.join(home, '.agent-office/login-claude.stamp');
  for (const state of ['failed', 'out', 'unknown']) {
    await status(state);
    login('Codex', 1);
    await assert.rejects(fs.stat(codex), {code: 'ENOENT'});
  }
  await status('in');
  login('Codex', 0);
  const first = await fs.stat(codex);
  assert.equal(first.mode & 0o777, 0o600);
  assert.equal(first.size, 0);
  await assert.rejects(fs.stat(claude), {code: 'ENOENT'});
  login('Codex', 0);
  assert.notEqual((await fs.stat(codex)).ino, first.ino);
  login('Claude', 0);
  assert.equal((await fs.stat(claude)).size, 0);
  assert.equal(await fs.readFile(path.join(home, 'calls'), 'utf8'), 'login\n'.repeat(5) + 'auth login\n');
});

test('manual login retry is single-use, respects sign-out and retries only the paused invocation', async t => {
  const {home, binary, status} = await fixture(t);
  const root = path.join(home, 'project');
  await fs.mkdir(root);
  await status('in');
  let calls = 0;
  const api = await openProjectSessions({
    dir: path.join(home, 'office/projects'),
    workspaceRoot: root,
    localAvailable: () => false,
    codexAvailable: true,
    generate: (_, {project, signal}) =>
      withProjectLogin(
        {binary, provider: 'Codex', options: {env: {HOME: home}}, signal, onAuthWait: project.onAuthWait},
        resumed => {
          calls++;
          if (calls < 3) throw new LoginRequired('Codex');
          assert.equal(resumed, true);
          return 'done';
        }
      )
  });
  t.after(() => api.close());
  async function request(route, body, expected = 200) {
    const result = await api.fetch(
      new Request(
        'http://localhost/api/studio/projects' + route,
        body && {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)}
      )
    );
    const data = await result.json();
    assert.equal(result.status, expected, data.error);
    return data.session;
  }
  const route = '/' + (await request('', {engine: 'codex'}, 201)).id;
  await request(route + '/messages', {content: 'test', requestId: 'one'}, 202);
  async function waitFor(predicate) {
    for (let i = 0; i < 300; i++) {
      const turn = (await request(route)).turns[0];
      if (predicate(turn)) return turn;
      assert.equal(turn.status, 'running', turn.error);
      await delay(20);
    }
    assert.fail('login did not progress');
  }
  const retry = (turn, expected) =>
    request(route + '/resume-login', {turnId: turn.id, waitId: turn.authWait.id}, expected);
  const first = await waitFor(turn => turn.authWait);
  assert.equal(first.authWait.requiresReceipt, true);
  await request(route + '/resume-login', {turnId: 'stale', waitId: first.authWait.id}, 409);
  await status('out');
  await retry(first, 202);
  await retry(first, 409);
  const second = await waitFor(turn => turn.authWait && turn.authWait.id !== first.authWait.id);
  assert.equal(second.authWait.requiresReceipt, false);
  assert.equal(calls, 1);
  await status('in');
  await retry(second, 202);
  const third = await waitFor(turn => turn.authWait && turn.authWait.id !== second.authWait.id);
  assert.equal(calls, 2);
  await retry(second, 409);
  await status('unknown');
  await retry(third, 202);
  const done = await waitFor(turn => turn.status === 'done');
  assert.equal(done.authWait, undefined);
  assert.equal(calls, 3);
  await retry(third, 409);
});
