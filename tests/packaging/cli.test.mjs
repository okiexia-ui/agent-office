import assert from 'node:assert/strict';
import {execFile, spawn} from 'node:child_process';
import {once} from 'node:events';
import {access, mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile} from 'node:fs/promises';
import {tmpdir, userInfo} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {gunzipSync} from 'node:zlib';

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, '../..');
const windows = process.platform === 'win32';
function npmCommand(name, args) {
  if (!windows) return [name, args];
  const bin = path.join(path.dirname(process.execPath), 'node_modules/npm/bin', name + '-cli.js');
  return [process.execPath, [bin, ...args]];
}

// Windows tar cannot read the package's non-ASCII file names, so unpack the npm tarball here.
async function untar(file, dest) {
  const data = gunzipSync(await readFile(file));
  const text = (start, length) => data.toString('utf8', start, start + length).replace(/\0.*$/s, '');
  let next;
  for (let at = 0; at + 512 <= data.length && data[at];) {
    const size = parseInt(text(at + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(data[at + 156] || 48);
    const body = data.subarray(at + 512, at + 512 + size);
    const prefix = text(at + 345, 155);
    const name = next ?? (prefix ? prefix + '/' : '') + text(at, 100);
    next = undefined;
    if (type === 'x') next = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'))?.[1];
    else if (type === '0' || type === '\0') {
      const target = path.join(dest, name);
      await mkdir(path.dirname(target), {recursive: true});
      await writeFile(target, body);
    }
    at += 512 + Math.ceil(size / 512) * 512;
  }
}

async function pack(cwd, dest, env) {
  const {stdout} = await exec(...npmCommand('npm', ['pack', '--json', '--pack-destination', dest]), {
    cwd,
    env,
    timeout: 60000,
    maxBuffer: 8 * 1024 * 1024
  });
  const [info] = JSON.parse(stdout);
  for (const file of ['检查和恢复登录.command', 'scripts/project-login.mjs', 'scripts/project-test-sandbox.sb']) {
    assert.ok(
      info.files.some(entry => entry.path === file),
      'missing ' + file
    );
  }
  for (const {path: name} of info.files) {
    assert.doesNotMatch(name, /^(?:\.env(?:$|\.)|\.office-local\/|\.openai\/|\.git\/|release\/)/);
  }
  return {file: path.join(dest, info.filename), version: info.version};
}

async function usingOffice(tarball, args, options, check) {
  const child = spawn(...npmCommand('npx', ['--yes', '--offline', '--package', tarball, 'agent-office', ...args]), {
    ...options,
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !windows
  });
  const finished = once(child, 'close');
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => (output += chunk));
  let origin;
  try {
    for (let i = 0; i < 300 && !origin; i++) {
      assert.equal(child.exitCode, null, 'Office exited during startup: ' + output);
      origin = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (!origin) await delay(100);
    }
    assert.ok(origin, 'Office did not start: ' + output);
    await check(origin);
    const stop = await fetch(origin + '/api/local/shutdown', {
      method: 'POST',
      headers: {'X-Agent-Office-Control': '1'},
      signal: AbortSignal.timeout(5000)
    });
    assert.equal(stop.status, 202);
    const timeout = AbortSignal.timeout(10000);
    const [code] = await Promise.race([
      finished,
      once(timeout, 'abort').then(() => {
        throw Error('Office did not exit');
      })
    ]);
    assert.equal(code, 0, output);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      if (windows) await exec('taskkill', ['/pid', String(child.pid), '/t', '/f']).catch(() => {});
      else process.kill(-child.pid, 'SIGKILL');
      await finished;
    }
  }
}

async function rpc(origin, name, args) {
  const response = await fetch(origin + '/mcp', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}}),
    signal: AbortSignal.timeout(5000)
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.ok(data.result && !data.result.isError, JSON.stringify(data));
  return data.result.structuredContent;
}

test('offline npx opens the packaged 3D office and preserves members and tasks across versions and caches', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-office-npx-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const home = path.join(dir, 'office home');
  // Use a disposable Documents folder except on macOS where the OS policy
  // always protects the actual account. Do not enumerate existing workspaces.
  const documents = path.join(process.platform === 'darwin' ? userInfo().homedir : dir, 'Documents');
  await mkdir(documents, {recursive: true});
  const inDocuments = (await realpath(root)).startsWith((await realpath(documents)) + path.sep);
  const workspace = await mkdtemp(path.join(inDocuments ? root : documents, '.office-cli-test-'));
  t.after(() => rm(workspace, {recursive: true, force: true}));
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    USERPROFILE: dir,
    ...(windows && {SystemRoot: process.env.SystemRoot, TEMP: dir}),
    OFFICE_HOME: home,
    OFFICE_PORT: '0',
    npm_config_cache: path.join(dir, 'pack-cache'),
    npm_config_offline: 'true',
    npm_config_update_notifier: 'false'
  };
  const current = await pack(root, dir, env);

  // Make the earlier installation from the shipped files. Only its npm version differs.
  // This tests a cache-replacing package upgrade without requiring a published prerelease.
  await untar(current.file, dir);
  const source = path.join(dir, 'package');
  const manifest = path.join(source, 'package.json');
  const meta = JSON.parse(await readFile(manifest, 'utf8'));
  meta.version = current.version.split('-')[0] + '-upgrade-test.0';
  await writeFile(manifest, JSON.stringify(meta));
  const previous = await pack(source, dir, env);
  assert.notEqual(previous.version, current.version);

  // A real open command is observed without opening a window on the test machine.
  const marker = path.join(dir, 'opened-url');
  // The Mac launcher uses the fixed system opener, so keep that test headless.
  if (windows || process.platform === 'darwin') env.OFFICE_OPEN = '0';
  else {
    const bin = path.join(dir, 'bin');
    await mkdir(bin);
    const opener = path.join(bin, process.platform === 'darwin' ? 'open' : 'xdg-open');
    await writeFile(opener, '#!/bin/sh\nprintf "%s" "$1" > "$OFFICE_TEST_OPEN_MARKER"\n', {mode: 0o755});
    env.PATH = bin + path.delimiter + env.PATH;
    env.OFFICE_TEST_OPEN_MARKER = marker;
  }

  const member = {agent_id: 'upgrade-test', name: '升级测试成员'};
  let taskId;
  async function checkMemberAndTask(origin) {
    const state = await rpc(origin, 'office_get_state', {});
    assert.equal(state.agents.find(a => a.id === member.agent_id)?.name, member.name);
    const task = state.tasks.find(t => t.id === taskId);
    assert.deepEqual([task?.title, task?.agentId, task?.status], ['保留任务', member.agent_id, 'queued']);
  }
  for (const release of [previous, current]) {
    const cwd = path.join(dir, 'cwd-' + release.version);
    await mkdir(cwd);
    const options = {cwd, env: {...env, npm_config_cache: path.join(dir, 'cache-' + release.version)}};
    const flags = ['--yes', '--offline', '--package', release.file, 'agent-office'];
    const version = await exec(...npmCommand('npx', [...flags, '--version']), options);
    assert.equal(version.stdout.trim(), release.version);
    const help = await exec(...npmCommand('npx', [...flags, '--help']), options);
    assert.match(help.stdout, /--data-dir/);

    await usingOffice(
      release.file,
      release === previous ? ['--workspace', workspace] : ['start', '--no-open', '--port', '0'],
      options,
      async origin => {
        if (release === previous) {
          const page = await fetch(origin);
          assert.equal(page.status, 200);
          assert.match(await page.text(), /id="office-frame"/);
          for (const resource of ['/embed.html', '/embed.js', '/scene.js', '/vendor/three.module.js']) {
            const res = await fetch(origin + resource);
            assert.equal(res.status, 200, resource);
            assert.ok((await res.text()).length > 100, resource);
          }
          if (!windows && process.platform !== 'darwin') {
            for (let i = 0; i < 40; i++) {
              if (
                await access(marker).then(
                  () => true,
                  () => false
                )
              )
                break;
              await delay(50);
            }
            assert.equal(await readFile(marker, 'utf8'), origin + '/');
          }
          await rpc(origin, 'office_register_agent', member);
          const {task} = await rpc(origin, 'office_create_task', {
            agent_id: member.agent_id,
            request_id: 'upgrade',
            title: '保留任务'
          });
          taskId = task.id;
        } else await checkMemberAndTask(origin);
      }
    );
  }

  // The source launcher keeps the same state format in .office-local/pi/office.
  // Move the populated test state there and adopt it from a fresh CLI home.
  const oldPiDir = path.join(dir, 'old checkout', '.office-local', 'pi');
  await mkdir(oldPiDir, {recursive: true});
  const legacy = path.join(oldPiDir, 'office');
  await rename(path.join(home, 'pi', 'office'), legacy);
  const migration = {
    cwd: oldPiDir,
    env: {
      ...env,
      OFFICE_HOME: path.join(dir, 'migration-home'),
      npm_config_cache: path.join(dir, 'cache-' + current.version)
    }
  };
  await usingOffice(current.file, ['--use-existing', 'office', '--no-open'], migration, checkMemberAndTask);
  const missing = path.join(dir, 'missing-office');
  await assert.rejects(
    usingOffice(current.file, ['--use-existing', missing, '--no-open'], migration, () =>
      assert.fail('unexpected start')
    ),
    /Office exited during startup/
  );
  await assert.rejects(access(missing), {code: 'ENOENT'});
  await usingOffice(current.file, ['--no-open'], {...migration, cwd: dir}, checkMemberAndTask);
});
