import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {selectWorkspace} from '../scripts/workspace-location.mjs';

async function fixture(t) {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), 'office-workspace-')));
  t.after(() => rm(home, {recursive: true, force: true}));
  const documents = path.join(home, 'Documents');
  await mkdir(documents);
  const root = path.join(documents, 'Agent Office');
  const file = path.join(home, '.agent-office', 'workspace-location.json');
  const select = options => selectWorkspace({userHome: home, configHome: home, ...options});
  return {home, documents, root, file, select};
}

test('only explicit approval creates a workspace and an identity-bound preference', async t => {
  const {root, file, select} = await fixture(t);
  await assert.rejects(select({}), /--workspace/);
  await assert.rejects(select({choose: () => null}), /取消/);
  await assert.rejects(stat(root), {code: 'ENOENT'});
  await assert.rejects(stat(file), {code: 'ENOENT'});
  const chosen = await select({choose: ({suggested}) => suggested});
  assert.equal(chosen.workspace, root);
  const {dev, ino} = await stat(root, {bigint: true});
  assert.deepEqual(JSON.parse(await readFile(file)), {workspaceRoot: root, device: String(dev), inode: String(ino)});
  assert.deepEqual(await select({}), chosen);
  await rename(root, root + '-old');
  await mkdir(root);
  await assert.rejects(select({}), /重新确认/);
  await writeFile(file, JSON.stringify({workspaceRoot: root}));
  await assert.rejects(select({}), /重新确认/);
  assert.equal((await select({requested: root})).workspace, root);
});

test('the entire Documents folder and outside paths cannot be granted', async t => {
  const {home, documents, file, select} = await fixture(t);
  await assert.rejects(select({requested: documents}), /专属子目录/);
  await assert.rejects(select({requested: path.join(home, 'other')}), /专属子目录/);
  if (process.platform !== 'win32') {
    const link = path.join(documents, 'shortcut');
    await symlink(home, link);
    await assert.rejects(select({requested: link}), /子文件夹/);
    await assert.rejects(select({requested: path.join(link, 'escaped')}), /上级目录/);
    await assert.rejects(stat(path.join(home, 'escaped')), {code: 'ENOENT'});
  }
  await assert.rejects(stat(file), {code: 'ENOENT'});
});

test('CLI help and version work without access, and headless first launch requires an explicit workspace', async t => {
  const {home, file} = await fixture(t);
  const cli = path.join(import.meta.dirname, '..', 'bin', 'agent-office.mjs');
  const run = args =>
    promisify(execFile)(process.execPath, [cli, ...args], {
      env: {...process.env, HOME: home, USERPROFILE: home}
    });
  assert.match((await run(['--help'])).stdout, /--workspace/);
  assert.match((await run(['--version'])).stdout, /^\d+\.\d+\.\d+/);
  await assert.rejects(run(['--no-open']), error => error.code === 1 && error.stderr.includes('--workspace'));
  await assert.rejects(stat(file), {code: 'ENOENT'});
});
