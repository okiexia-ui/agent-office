import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {macLegacyOffices, selectOffice} from '../scripts/office-location.mjs';

async function fixture(t) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'office-location-')));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const home = path.join(dir, '.agent-office');
  const primary = path.join(home, 'pi', 'office');
  const standalone = path.join(dir, 'Application Support', 'Agent Office', 'Office');
  const project = path.join(dir, 'old project', '.office-local', 'pi', 'office');
  const file = path.join(home, 'office-location.json');
  const choose = () => assert.fail('unexpected choice');
  const select = options => selectOffice({home, legacy: [project, standalone], choose, ...options});
  return {home, primary, standalone, project, file, select};
}

async function populate(dir, count = 1) {
  await mkdir(dir, {recursive: true});
  const agents = Array.from({length: count}, (_, i) => ({id: 'agent-' + i, name: 'Member ' + i}));
  const state = {version: 1, revision: 2, agents, tasks: [], activities: [{time: 1800000000000}]};
  await writeFile(path.join(dir, 'state.json'), JSON.stringify(state));
}

test('new CLI and app use the same default, and an existing project office can be adopted in place', async t => {
  const {home, primary, project, file, select} = await fixture(t);
  assert.equal(await select({}), primary);
  assert.equal(await selectOffice({home}), primary);
  await populate(project);
  assert.equal(await select({}), project);
  assert.deepEqual(JSON.parse(await readFile(file)), {dataDir: project});
  assert.equal(await selectOffice({home}), project);
});

test('selecting one of three old offices remembers it across launchers and temporary overrides', async t => {
  const {home, primary, standalone, project, file, select} = await fixture(t);
  for (const [i, dir] of [primary, standalone, project].entries()) await populate(dir, i + 1);
  const choose = offices => {
    assert.equal(offices.length, 3);
    assert.deepEqual(
      offices.find(o => o.dataDir === standalone),
      {
        dataDir: standalone,
        members: 2,
        recent: new Date(1800000000000).toLocaleString('zh-CN', {hour12: false})
      }
    );
    return standalone;
  };
  await assert.rejects(select({choose: () => null}), /取消/);
  await assert.rejects(readFile(file), {code: 'ENOENT'});
  assert.equal(await select({choose}), standalone);
  assert.equal(await selectOffice({home}), standalone);
  assert.equal(await select({once: primary, environment: project}), primary);
  assert.equal(await select({environment: project}), project);
  assert.equal(await select({}), standalone);
  assert.equal(await select({existing: project}), project);
  assert.equal(await selectOffice({home}), project);
});

test('old saved settings take priority and missing or invalid offices cannot replace them', async t => {
  const {home, primary, project, file, select} = await fixture(t);
  await populate(primary);
  await writeFile(file, JSON.stringify({dataDir: primary}));
  assert.equal(await select({}), primary);
  await assert.rejects(select({existing: project}), /state.json/);
  await rm(path.join(primary, 'state.json'));
  await assert.rejects(select({}), /state.json/);
  await writeFile(file, 'invalid');
  await assert.rejects(select({}), /重新选择/);
  await populate(project);
  assert.equal(await select({existing: project}), project);
  assert.equal(await selectOffice({home}), project);
});

test('legacy directory aliases count as one office', {skip: process.platform === 'win32'}, async t => {
  const {standalone, project, select} = await fixture(t);
  await populate(standalone);
  await mkdir(path.dirname(project), {recursive: true});
  await symlink(standalone, project, 'dir');
  assert.equal(await select({}), standalone);
});

test('a portable replacement can recover the previous bound app data location from its startup record', async t => {
  const {home, project, standalone} = await fixture(t);
  const support = path.dirname(standalone);
  await mkdir(support, {recursive: true});
  await populate(project);
  await writeFile(path.join(support, 'office.log'), '本机工作台 http://127.0.0.1:3080/\n办公室数据 ' + project + '\n');
  assert.equal(await selectOffice({home, legacy: () => macLegacyOffices(support)}), project);
  assert.equal(await selectOffice({home, legacy: () => assert.fail('remembered selection needs no scan')}), project);
});

test(
  'non-interactive CLI lists competing offices and leaves the preference for the user',
  {skip: process.platform !== 'darwin'},
  async t => {
    const {home, primary, file} = await fixture(t);
    const user = path.dirname(home);
    const standalone = path.join(user, 'Library', 'Application Support', 'Agent Office', 'Office');
    await populate(primary, 1);
    await populate(standalone, 3);
    const cli = path.join(import.meta.dirname, '..', 'bin', 'agent-office.mjs');
    await assert.rejects(promisify(execFile)(process.execPath, [cli, '--no-open'], {env: {HOME: user}}), error => {
      assert.equal(error.code, 1);
      for (const text of [primary, standalone, '1 位成员', '3 位成员', '最近活动', '--use-existing'])
        assert.ok(error.stderr.includes(text), error.stderr);
      return true;
    });
    await assert.rejects(readFile(file), {code: 'ENOENT'});
  }
);
