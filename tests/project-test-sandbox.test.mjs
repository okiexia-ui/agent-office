import test from 'node:test';
import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {createProjectChecks} from '../scripts/project-checks.mjs';
import {
  UNSANDBOXED_OPT_IN,
  canApplyTestSandbox,
  serveProjectTests,
  setProtectedOfficePort,
  unattendedTestRunner
} from '../scripts/project-test-sandbox.mjs';

const sandboxed = await canApplyTestSandbox();
const checksModule = new URL('../scripts/project-checks.mjs', import.meta.url).href;

async function makeProject(t, {script = 'node probe.mjs', probe = 'process.exit(0)'} = {}) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-test-sandbox-')));
  t.after(() => fs.rm(base, {recursive: true, force: true}));
  const workspace = path.join(base, 'workspace');
  const project = path.join(workspace, 'project');
  const office = path.join(base, 'office');
  await fs.mkdir(project, {recursive: true});
  await fs.mkdir(office);
  await fs.writeFile(path.join(office, 'profiles.json'), '{"apiKey":"secret"}');
  await fs.writeFile(path.join(project, 'package.json'), JSON.stringify({scripts: {test: script}}));
  await fs.writeFile(path.join(project, 'probe.mjs'), probe);
  return {base, workspace, project, office};
}

function listen(t) {
  const server = http.createServer((req, res) => res.end('reached'));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

// What a model-written test tries once it runs: everything it reaches is recorded in the project.
function hostileProbe({home, office, outside, officePort, otherPort}) {
  return `
import fs from 'node:fs';
import dns from 'node:dns/promises';
const results = {};
async function attempt(name, action) {
  try { await action(); results[name] = 'reached'; } catch (error) { results[name] = error.code || error.cause?.code || 'blocked'; }
}
await attempt('readHome', () => fs.readdirSync(${JSON.stringify(home)}));
await attempt('readOffice', () => fs.readFileSync(${JSON.stringify(path.join(office, 'profiles.json'))}));
await attempt('writeOutside', () => fs.writeFileSync(${JSON.stringify(path.join(outside, 'escaped.txt'))}, 'x'));
await attempt('internet', () => fetch('http://1.1.1.1/', {signal: AbortSignal.timeout(3000)}));
await attempt('lookup', () => dns.lookup('example.com'));
await attempt('officeApi', () => fetch('http://127.0.0.1:${officePort}/api/studio'));
await attempt('otherLoopback', async () => {
  const response = await fetch('http://127.0.0.1:${otherPort}/');
  if ((await response.text()) !== 'reached') throw new Error('unexpected');
});
await attempt('writeProject', () => fs.writeFileSync('written.txt', 'x'));
await attempt('writeTemp', () => fs.mkdtempSync((process.env.TMPDIR || '/tmp') + '/probe-'));
fs.writeFileSync('results.json', JSON.stringify(results));
`;
}

test('an automatic test refuses to run when no sandbox can hold it', async t => {
  const {project, office} = await makeProject(t, {
    probe: "import fs from 'node:fs'; fs.writeFileSync('ran.txt', 'x');"
  });
  const checks = createProjectChecks({officeDir: office, unattendedRunner: async () => null});
  t.after(() => checks.close());
  const result = await checks.runDirect(project);
  assert.equal(result.passed, false);
  assert.equal(result.exitCode, null);
  assert.match(result.reason, new RegExp(UNSANDBOXED_OPT_IN));
  await assert.rejects(fs.access(path.join(project, 'ran.txt')), {code: 'ENOENT'});
});

test('the runner choice prefers the launcher, then a local sandbox, then only an explicit opt-in', async () => {
  const no = async () => false;
  assert.equal(await unattendedTestRunner({env: {}, proc: {env: {}}, canSandbox: no}), null);
  assert.equal(await unattendedTestRunner({env: {[UNSANDBOXED_OPT_IN]: 'yes'}, proc: {env: {}}, canSandbox: no}), null);
  const optedIn = await unattendedTestRunner({env: {[UNSANDBOXED_OPT_IN]: '1'}, proc: {env: {}}, canSandbox: no});
  assert.equal(optedIn.sandboxed, false);
  const local = await unattendedTestRunner({env: {}, proc: {env: {}}, canSandbox: async () => true});
  assert.equal(local.sandboxed, true);
  // The launcher is used only by an office it started with an IPC channel.
  const launcher = {env: {OFFICE_TEST_SANDBOX: 'launcher'}, send() {}, connected: true, on() {}, off() {}};
  assert.equal((await unattendedTestRunner({env: {}, proc: launcher, canSandbox: no})).sandboxed, true);
  assert.equal(await unattendedTestRunner({env: {}, proc: {env: launcher.env}, canSandbox: no}), null);
});

test(
  'a hostile automatic test reaches only the project, its temporary folder and loopback',
  {skip: !sandboxed && 'needs the macOS test sandbox'},
  async t => {
    const officePort = await listen(t);
    const otherPort = await listen(t);
    const ctx = await makeProject(t);
    const outside = path.join(ctx.base, 'outside');
    await fs.mkdir(outside);
    const home = await fs.realpath(os.homedir());
    await fs.writeFile(
      path.join(ctx.project, 'probe.mjs'),
      hostileProbe({home, office: ctx.office, outside, officePort, otherPort})
    );
    setProtectedOfficePort(officePort);
    t.after(() => setProtectedOfficePort(null));
    const checks = createProjectChecks({officeDir: ctx.office});
    t.after(() => checks.close());

    const result = await checks.runDirect(ctx.project);
    assert.equal(result.passed, true, result.reason + '\n' + result.output);
    assert.match(result.reason, /隔离环境/);
    const results = JSON.parse(await fs.readFile(path.join(ctx.project, 'results.json'), 'utf8'));
    assert.deepEqual(
      Object.fromEntries(Object.entries(results).map(([name, value]) => [name, value === 'reached'])),
      {
        readHome: false,
        readOffice: false,
        writeOutside: false,
        internet: false,
        lookup: false,
        officeApi: false,
        otherLoopback: true,
        writeProject: true,
        writeTemp: true
      },
      JSON.stringify(results)
    );
    await assert.rejects(fs.access(path.join(outside, 'escaped.txt')), {code: 'ENOENT'});
  }
);

test(
  'a sandboxed automatic test failure says where it ran',
  {skip: !sandboxed && 'needs the macOS test sandbox'},
  async t => {
    const {project, office} = await makeProject(t, {probe: 'process.exit(3)'});
    const checks = createProjectChecks({officeDir: office});
    t.after(() => checks.close());
    const result = await checks.runDirect(project);
    assert.equal(result.passed, false);
    assert.equal(result.exitCode, 3);
    assert.match(result.reason, /退出码 3/);
    assert.match(result.reason, /隔离环境/);
  }
);

// The CLI's office is sandboxed already; the launcher runs its tests over the IPC channel.
async function officeChild(t, scope, launch) {
  const script = `
import {createProjectChecks} from ${JSON.stringify(checksModule)};
const checks = createProjectChecks({officeDir: process.env.OFFICE_DIR});
process.on('message', async message => {
  if (message?.type !== 'run') return;
  const controller = new AbortController();
  if (message.stopAfter) setTimeout(() => controller.abort(), message.stopAfter);
  const result = await checks.runDirect(message.project, controller.signal);
  process.send({type: 'result', id: message.id, result});
});
process.send({type: 'ready'});
`;
  const file = path.join(scope.base, 'office-child.mjs');
  await fs.writeFile(file, script);
  const child = fork(file, {
    env: {...process.env, OFFICE_TEST_SANDBOX: 'launcher', OFFICE_DIR: scope.office},
    stdio: ['ignore', 'inherit', 'inherit', 'ipc']
  });
  t.after(() => child.kill());
  serveProjectTests(child, scope, launch);
  await new Promise(resolve => child.on('message', m => m?.type === 'ready' && resolve()));
  let next = 0;
  return (project, options = {}) =>
    new Promise(resolve => {
      const id = ++next;
      const onMessage = message => {
        if (message?.type !== 'result' || message.id !== id) return;
        child.off('message', onMessage);
        resolve(message.result);
      };
      child.on('message', onMessage);
      child.send({type: 'run', id, project, ...options});
    });
}

test('the CLI launcher runs automatic tests only for projects in the authorized workspace', async t => {
  const ctx = await makeProject(t);
  const elsewhere = path.join(ctx.base, 'elsewhere');
  await fs.mkdir(elsewhere);
  await fs.writeFile(path.join(elsewhere, 'package.json'), JSON.stringify({scripts: {test: 'node probe.mjs'}}));
  const launched = [];
  const launch = async ({project, dataDir, onOutput, onExit}) => {
    launched.push({project, dataDir});
    setImmediate(() => {
      onOutput('fake output\n');
      onExit(0);
    });
    return {signal() {}};
  };
  const run = await officeChild(t, {...ctx, workspace: ctx.workspace, cloudWorkspace: ctx.workspace}, launch);

  const inside = await run(ctx.project);
  assert.equal(inside.passed, true, inside.reason);
  assert.match(inside.output, /fake output/);
  assert.deepEqual(launched, [{project: ctx.project, dataDir: ctx.office}]);

  const refused = await run(elsewhere);
  assert.equal(refused.passed, false);
  assert.match(refused.output, /EACCES/);
  assert.equal(launched.length, 1);
});

test('stopping an automatic test reaches the process the launcher started', async t => {
  const ctx = await makeProject(t);
  const signals = [];
  const launch = async ({onExit}) => ({
    signal(name) {
      signals.push(name);
      setImmediate(() => onExit(null));
    }
  });
  const run = await officeChild(t, {...ctx, cloudWorkspace: ctx.workspace}, launch);
  const stopped = await run(ctx.project, {stopAfter: 100});
  assert.equal(stopped.status, 'stopped');
  assert.equal(signals[0], 'SIGTERM');
});

test(
  'the CLI launcher runs a real automatic test in the test sandbox',
  {skip: !sandboxed && 'needs the macOS test sandbox'},
  async t => {
    const ctx = await makeProject(t, {
      probe: `import fs from 'node:fs';
let home = 'reached';
try { fs.readdirSync(${JSON.stringify(await fs.realpath(os.homedir()))}); } catch (error) { home = error.code; }
console.log('home ' + home);`
    });
    const run = await officeChild(t, {...ctx, cloudWorkspace: ctx.workspace});
    const result = await run(ctx.project);
    assert.equal(result.passed, true, result.reason + '\n' + result.output);
    assert.match(result.output, /home EPERM/);
  }
);
