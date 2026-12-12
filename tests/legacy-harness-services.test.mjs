import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {detectLegacyHarnessServices} from '../scripts/legacy-harness-services.mjs';

test('legacy launch agents are detected by plist or by job, including after disable leaves plists behind', async t => {
  const launchAgentsDir = await mkdtemp(path.join(os.tmpdir(), 'LaunchAgents-'));
  t.after(() => rm(launchAgentsDir, {recursive: true, force: true}));
  const harness = 'local.agent-office.harness';
  const monitor = harness + '.monitor';
  const domain = 'gui/502';
  const plist = path.join(launchAgentsDir, harness + '.plist');
  await writeFile(plist, 'old installation');
  const calls = [];
  const loaded = new Set([domain + '/' + monitor]);
  let overrides = '';
  const options = {
    platform: 'darwin',
    uid: 502,
    launchAgentsDir,
    async query(args) {
      calls.push(args);
      if (args[0] === 'print-disabled') return {stdout: overrides};
      if (args[0] === 'print' && loaded.has(args[1])) return {stdout: ''};
      throw Error('Service not found');
    }
  };
  assert.deepEqual(await detectLegacyHarnessServices(options), [
    {label: harness, plist: true, loaded: false},
    {label: monitor, plist: false, loaded: true}
  ]);
  assert.deepEqual(calls, [
    ['print-disabled', domain],
    ['print', domain + '/' + harness],
    ['print', domain + '/' + monitor]
  ]);

  overrides = `disabled services = {\n  "${harness}" => disabled\n  "${monitor}" => disabled\n}`;
  assert.deepEqual(await detectLegacyHarnessServices(options), [{label: monitor, plist: false, loaded: true}]);
  loaded.clear();
  await writeFile(path.join(launchAgentsDir, monitor + '.plist'), 'old dashboard');
  assert.deepEqual(await detectLegacyHarnessServices(options), []);
  assert.equal(await readFile(plist, 'utf8'), 'old installation');
  assert.equal(await readFile(path.join(launchAgentsDir, monitor + '.plist'), 'utf8'), 'old dashboard');
});

test('a plist still raises a notice if launchctl is unavailable, and other platforms skip the scan', async t => {
  const launchAgentsDir = await mkdtemp(path.join(os.tmpdir(), 'LaunchAgents-'));
  t.after(() => rm(launchAgentsDir, {recursive: true, force: true}));
  let calls = 0;
  const options = {
    launchAgentsDir,
    uid: 502,
    async query() {
      calls++;
      throw Error('launchctl unavailable');
    }
  };
  assert.deepEqual(await detectLegacyHarnessServices({...options, platform: 'darwin'}), []);
  const label = 'local.agent-office.harness.monitor';
  await writeFile(path.join(launchAgentsDir, label + '.plist'), 'old dashboard');
  assert.deepEqual(await detectLegacyHarnessServices({...options, platform: 'darwin'}), [
    {label, plist: true, loaded: false}
  ]);
  calls = 0;
  assert.deepEqual(await detectLegacyHarnessServices({...options, platform: 'linux'}), []);
  assert.equal(calls, 0);
});
