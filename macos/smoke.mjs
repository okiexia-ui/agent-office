// Exercise the packaged launcher without reading the real office or starting a model.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createRequire} from 'node:module';
import {execFile, spawn} from 'node:child_process';
import {promisify} from 'node:util';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';

if (!process.argv[2]) throw Error('Usage: node macos/smoke.mjs "/path/to/Agent Office.app"');
const resources = path.resolve(process.argv[2], 'Contents/Resources');
const {launchOffice} = createRequire(import.meta.url)(path.join(resources, 'start-office.cjs'));
for (const key of Object.keys(process.env)) if (key.startsWith('OFFICE_')) delete process.env[key];
const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-desktop-smoke-')));
process.env.OFFICE_HOME = path.join(scratch, 'cli-home');
const project = path.join(scratch, 'project');
const support = path.join(scratch, 'support');
const stale = http.createServer((_request, response) => {
  response.writeHead(200, {'Content-Type': 'application/json'});
  response.end(JSON.stringify({mode: 'local', studio: true, fileTools: true}));
});
const control = {'X-Agent-Office-Control': '1'};
async function rpc(base, name, args) {
  const r = await fetch(base + 'mcp', {
    method: 'POST',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify({jsonrpc: '2.0', id: 1, method: 'tools/call', params: {name, arguments: args}})
  });
  const data = await r.json();
  assert.ok(data.result && !data.result.isError, JSON.stringify(data));
  return data.result.structuredContent;
}

let childPid, cli;
try {
  await fs.mkdir(project);
  await new Promise((resolve, reject) => stale.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = stale.address().port;
  await fs.writeFile(path.join(project, '.env.local'), 'OFFICE_PORT=' + port);
  await assert.rejects(launchOffice({project, support}), /另一个办公室或版本/);
  await new Promise(resolve => stale.close(resolve));
  // Start the shipped CLI with a random port, create a real task, and open exactly that service from the app.
  const build = JSON.parse(await fs.readFile(path.join(resources, 'build.json'), 'utf8'));
  const cliPath = path.join(support, 'Runtime', build.runtimeSHA256, 'bin', 'agent-office.mjs');
  cli = spawn(process.execPath, [cliPath, '--no-open', '--port', '0'], {
    cwd: scratch,
    env: process.env,
    stdio: ['ignore', 'pipe', 'inherit']
  });
  const cliExit = once(cli, 'exit');
  let output = '';
  cli.stdout.on('data', chunk => (output += chunk));
  let cliUrl;
  for (let i = 0; i < 300 && !cliUrl; i++) {
    assert.equal(cli.exitCode, null, output);
    cliUrl = output.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
    if (!cliUrl) await delay(50);
  }
  assert.ok(cliUrl, output);
  const member = {agent_id: 'shared-smoke', name: 'Shared office member'};
  await rpc(cliUrl, 'office_register_agent', member);
  const {task} = await rpc(cliUrl, 'office_create_task', {
    agent_id: member.agent_id,
    title: 'CLI to Mac',
    request_id: 'shared'
  });
  assert.deepEqual(await launchOffice({project, support}), {url: cliUrl, borrowed: true});
  if (build.configuredProject === null) {
    // Exercise the exact helper command used by Finder, with a private HOME for Application Support.
    const {stdout} = await promisify(execFile)(process.execPath, [path.join(resources, 'start-office.cjs')], {
      env: {...process.env, HOME: scratch, OFFICE_PORT: String(port)}
    });
    assert.deepEqual(JSON.parse(stdout), {url: cliUrl, borrowed: true});
  }
  await fetch(cliUrl + 'api/local/shutdown', {method: 'POST', headers: control});
  assert.deepEqual(await cliExit, [0, null]);
  cli = null;
  const first = await launchOffice({project, support});
  const state = await rpc(first.url, 'office_get_state', {});
  assert.ok(state.agents.some(a => a.id === member.agent_id && a.name === member.name));
  assert.ok(state.tasks.some(t => t.id === task.id && t.title === 'CLI to Mac'));
  childPid = first.startedPid;
  assert.ok(childPid);
  assert.equal(first.url, 'http://127.0.0.1:' + port + '/');
  const response = await fetch(first.url + 'api/local-mode');
  const mode = await response.json();
  assert.equal(mode.mode, 'local');
  assert.equal(mode.workbench, true);
  assert.match(mode.desktopRuntime, /^[a-f0-9]{64}$/);
  assert.deepEqual(await launchOffice({project, support}), {url: first.url});
  const other = path.join(scratch, 'other');
  await fs.mkdir(other);
  await fs.copyFile(path.join(project, '.env.local'), path.join(other, '.env.local'));
  process.env.OFFICE_DATA_DIR = path.join(other, 'office');
  await assert.rejects(launchOffice({project: other, support}), /另一个办公室或版本/);
  delete process.env.OFFICE_DATA_DIR;
  const profile = {name: '项目助手', role: '阅读与编辑代码', instructions: '说明已验证的改动'};
  const res = await fetch(first.url + 'api/studio/members/pi-local', {
    method: 'PUT',
    headers: {'Content-Type': 'application/json'},
    body: JSON.stringify(profile)
  });
  assert.equal(res.status, 200);
  // Quitting the app asks for running work, then stops the office (and any local model).
  const activity = await (await fetch(first.url + 'api/local/activity', {headers: control})).json();
  assert.equal(activity.running, 0);
  const stop = await fetch(first.url + 'api/local/shutdown', {method: 'POST', headers: control});
  assert.equal(stop.status, 202);
  for (let attempt = 0; childPid && attempt < 200; attempt++) {
    try {
      process.kill(childPid, 0);
      await delay(50);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
      childPid = null;
    }
  }
  assert.equal(childPid, null, 'the office stops when the app asks');
  const restart = await launchOffice({project, support});
  childPid = restart.startedPid;
  assert.ok(childPid);
  const {builtin} = await (await fetch(restart.url + 'api/studio')).json();
  assert.equal(builtin.name, profile.name);
  assert.equal(builtin.instructions, profile.instructions);
  const legacy = path.join(support, 'Office');
  const cliDir = path.join(process.env.OFFICE_HOME, 'pi', 'office');
  await fs.mkdir(legacy);
  await fs.copyFile(path.join(cliDir, 'state.json'), path.join(legacy, 'state.json'));
  await assert.rejects(
    launchOffice({project, support}),
    error => error.offices?.length === 2 && error.offices.some(o => o.dataDir === legacy && o.members > 0 && o.recent)
  );
  // The native picker resubmits the selected path, and later launches skip the picker.
  assert.deepEqual(await launchOffice({project, support, existing: cliDir}), {url: first.url});
  assert.deepEqual(await launchOffice({project, support}), {url: first.url});
  console.log('Passed: CLI-to-Mac member/task IDs, live CLI reuse, legacy selection, restart and safe stop.');
} finally {
  if (cli && cli.exitCode === null) cli.kill('SIGTERM');
  if (stale.listening) await new Promise(resolve => stale.close(resolve));
  if (childPid) {
    process.kill(childPid, 'SIGTERM');
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        process.kill(childPid, 0);
      } catch (error) {
        if (error.code === 'ESRCH') break;
        throw error;
      }
      await delay(50);
    }
  }
  await fs.rm(scratch, {recursive: true, force: true});
}
