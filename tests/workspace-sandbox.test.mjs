import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir, mkdtemp, realpath, rm, symlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {promisify} from 'node:util';
import {buildWorkspaceSandboxArgs, resolveWorkspaceScope} from '../scripts/workspace-sandbox.mjs';

const run = promisify(execFile);

async function folders(t) {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), 'office-scope-')));
  t.after(() => rm(scratch, {recursive: true, force: true}));
  const documents = path.join(scratch, 'Documents');
  const relative = path.join('团队项目', 'Notes (A)');
  const workspace = path.join(documents, relative);
  const cloudDocuments = path.join(scratch, 'Cloud Documents');
  await Promise.all([
    mkdir(workspace, {recursive: true}),
    mkdir(path.join(cloudDocuments, relative), {recursive: true})
  ]);
  return {scratch, documents, workspace, cloudDocuments};
}

test('the selected folder must be an existing directory below Documents', async t => {
  const dirs = await folders(t);
  const scope = await resolveWorkspaceScope(dirs);
  assert.equal(scope.workspace, dirs.workspace);
  assert.equal(scope.cloudWorkspace, dirs.workspace);
  for (const workspace of [dirs.documents, dirs.scratch, '.', path.join(dirs.documents, 'absent')])
    await assert.rejects(resolveWorkspaceScope({...dirs, workspace}));
  const link = path.join(dirs.documents, 'outside');
  await symlink(dirs.cloudDocuments, link);
  await assert.rejects(resolveWorkspaceScope({...dirs, workspace: link}));
  const alias = path.join(dirs.scratch, 'cloud alias');
  await symlink(dirs.documents, alias);
  const matching = await resolveWorkspaceScope({...dirs, cloudDocuments: alias});
  assert.equal(matching.cloudDocuments, dirs.documents);
  assert.equal(matching.cloudWorkspace, dirs.workspace);
});

test(
  'macOS confines document access in the service and its children',
  {skip: process.platform !== 'darwin'},
  async t => {
    const dirs = await folders(t);
    const scope = await resolveWorkspaceScope(dirs);
    const outside = path.join(dirs.documents, 'sibling');
    await writeFile(outside, 'private');
    await symlink(outside, path.join(dirs.workspace, 'link'));
    const cloudOutside = path.join(dirs.cloudDocuments, path.relative(dirs.documents, dirs.workspace), 'sibling');
    await writeFile(cloudOutside, 'cloud');
    const child = `
    const assert = require('node:assert/strict');
    const fs = require('node:fs');
    const path = require('node:path');
    const {execFileSync} = require('node:child_process');
    const [docs, workspace, outside, cloudOutside] = process.argv.slice(1);
    const denied = error => ['EPERM', 'EACCES'].includes(error.code);
    const output = path.join(workspace, 'result');
    assert.equal(fs.realpathSync.native(workspace), workspace);
    assert.throws(() => fs.readdirSync(path.dirname(workspace)), denied);
    fs.writeFileSync(output, 'ok');
    assert.equal(fs.readFileSync(output, 'utf8'), 'ok');
    assert.ok(fs.readdirSync(workspace).includes('result'));
    for (const file of [outside, cloudOutside, path.join(workspace, 'link')]) {
      assert.throws(() => fs.readFileSync(file), denied);
      assert.throws(() => fs.writeFileSync(file, 'changed'), denied);
    }
    assert.throws(() => fs.readdirSync(docs), denied);
    assert.throws(() => fs.writeFileSync(path.join(docs, 'new'), 'blocked'), denied);
    const descendant = "try { require('node:fs').readFileSync(process.argv[1]); process.exit(1); } catch (e) { process.exit(['EPERM','EACCES'].includes(e.code) ? 0 : 2); }";
    execFileSync(process.execPath, ['-e', descendant, outside]);
    fs.unlinkSync(output);
  `;
    const args = buildWorkspaceSandboxArgs(scope, process.execPath, [
      '-e',
      child,
      dirs.documents,
      dirs.workspace,
      outside,
      cloudOutside
    ]);
    await run('/usr/bin/sandbox-exec', args, {cwd: dirs.scratch});
  }
);

test(
  'running tools cannot replace workspace authorization or their installation',
  {skip: process.platform !== 'darwin'},
  async t => {
    const dirs = await folders(t);
    const scope = await resolveWorkspaceScope(dirs);
    const home = path.join(dirs.scratch, 'user');
    const prefs = path.join(home, '.agent-office');
    const support = path.join(home, 'Library', 'Application Support', 'Agent Office');
    const code = path.join(home, 'installed', 'package');
    const entry = path.join(home, 'bin', 'agent-office');
    for (const dir of [prefs, support, code, path.dirname(entry)]) await mkdir(dir, {recursive: true});
    const record = path.join(prefs, 'workspace-location.json');
    const bookmark = path.join(support, 'workspace.bookmark');
    const launcher = path.join(code, 'launcher');
    for (const file of [record, bookmark, launcher]) await writeFile(file, 'original');
    await symlink(launcher, entry);
    const child = `
    const fs = require('node:fs');
    const path = require('node:path');
    const assert = require('node:assert/strict');
    const [record, bookmark, code, launcher, entry, scratch] = process.argv.slice(1);
    const denied = error => ['EPERM', 'EACCES'].includes(error.code);
    const replacement = path.join(scratch, 'replacement');
    fs.writeFileSync(replacement, 'replacement');
    for (const file of [record, bookmark, launcher, entry]) {
      assert.throws(() => fs.writeFileSync(file, 'replaced'), denied);
      assert.throws(() => fs.renameSync(replacement, file), denied);
    }
    for (const directory of [path.dirname(record), path.dirname(bookmark), code, path.dirname(code), path.dirname(entry)])
      assert.throws(() => fs.renameSync(directory, directory + '.old'), denied);
    assert.throws(() => fs.linkSync(record, path.join(scratch, 'linked-record')), denied);
    fs.writeFileSync(path.join(path.dirname(record), 'office-location.json'), 'business data');
    fs.writeFileSync(path.join(path.dirname(bookmark), 'office.log'), 'office log');
  `;
    const args = buildWorkspaceSandboxArgs(
      scope,
      process.execPath,
      ['-e', child, record, bookmark, code, launcher, entry, dirs.scratch],
      undefined,
      {home, code, entry}
    );
    await run('/usr/bin/sandbox-exec', args, {cwd: dirs.scratch});
  }
);
