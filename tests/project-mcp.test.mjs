import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {projectOperation} from '../scripts/pi-documents.mjs';
import {projectToolSpec} from '../scripts/pi-project-extension.mjs';

const server = fileURLToPath(new URL('../scripts/project-mcp.mjs', import.meta.url));
const rpc = (id, method, params) => ({jsonrpc: '2.0', id, method, params});
const init = rpc(0, 'initialize', {
  protocolVersion: '2025-06-18',
  capabilities: {},
  clientInfo: {name: 'test', version: '1'}
});
const ready = rpc(undefined, 'notifications/initialized');
const call = (id, args) => rpc(id, 'tools/call', {name: 'office_project', arguments: args});

async function fixture(t) {
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'office-mcp-')));
  t.after(() => fs.rm(base, {recursive: true, force: true}));
  const root = path.join(base, '代码 project');
  const journal = path.join(base, 'journal');
  await fs.mkdir(root);
  await fs.mkdir(journal);
  const stat = await fs.stat(root, {bigint: true});
  const identity = stat.dev + ':' + stat.ino;
  function send(...messages) {
    return new Promise((resolve, reject) => {
      const child = execFile(
        process.execPath,
        [server, root, identity, journal],
        {timeout: 15000},
        (error, stdout, stderr) => {
          if (error) return reject(error);
          if (stderr) return reject(new Error(stderr));
          resolve(stdout);
        }
      );
      child.stdin.on('error', reject);
      child.stdin.end(messages.map(m => (typeof m === 'string' ? m : JSON.stringify(m))).join('\n') + '\n');
    }).then(output =>
      output
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
    );
  }
  return {base, root, journal, identity, send};
}

test('project MCP negotiates stdio and journals real edits in request order', async t => {
  const {send, root, journal, identity} = await fixture(t);
  const file = 'src/hello.txt';
  const responses = await send(
    init,
    ready,
    rpc('tools', 'tools/list'),
    rpc(2, 'ping'),
    call(3, {operation: 'write', path: file, text: '第一行\n原文\n'}),
    call(4, {operation: 'edit', path: file, oldText: '原文', newText: '修改后'}),
    call(5, {operation: 'read', path: file, startLine: 2}),
    call(6, {operation: 'search', query: '修改后'}),
    call(7, {operation: 'list'})
  );
  assert.deepEqual(
    responses.map(r => r.id),
    [0, 'tools', 2, 3, 4, 5, 6, 7]
  );
  const [hello, list, ping, ...calls] = responses.map(r => r.result);
  assert.equal(hello.protocolVersion, '2025-06-18');
  assert.deepEqual(list.tools, [
    {name: 'office_project', description: projectToolSpec.description, inputSchema: projectToolSpec.parameters}
  ]);
  assert.deepEqual(ping, {});
  const [write, edit, read, search, files] = calls.map(c => JSON.parse(c.content[0].text));
  assert.ok(write.changed && edit.changed);
  assert.equal(read.text, '修改后\n');
  assert.equal(search.matches[0].path, file);
  assert.equal(files.files[0].name, 'src');
  assert.equal(await fs.readFile(path.join(root, file), 'utf8'), '第一行\n修改后\n');
  const {changes} = await projectOperation({root, journal, identity, operation: 'changes'});
  assert.equal(changes.length, 1);
  assert.match(changes[0].diff, /\+修改后/);
});

test('project MCP rejects forged context, private operations and paths outside the bound project', async t => {
  const {base, root, journal, send} = await fixture(t);
  const outside = path.join(base, 'outside.txt');
  await fs.writeFile(outside, 'private');
  await fs.symlink(base, path.join(root, 'linked'));
  const write = {operation: 'write', path: 'unwanted', text: 'bad'};
  const [early, , ...responses] = await send(
    call(1, write),
    init,
    ready,
    call(undefined, write),
    call(2, {operation: 'changes'}),
    call(3, {...write, root: base}),
    call(4, {...write, identity: '0:0'}),
    call(5, {...write, journal: base}),
    call(6, {operation: 'read', path: 'file', startLine: 0}),
    rpc(7, 'tools/call', {name: 'shell', arguments: write}),
    call(8, {operation: 'read', path: '../outside.txt'}),
    call(9, {operation: 'read', path: outside}),
    call(10, {operation: 'edit', path: 'linked/outside.txt', oldText: 'private', newText: 'bad'}),
    call(11, {...write, path: '../unwanted'})
  );
  assert.equal(early.error.code, -32002);
  assert.equal(responses.length, 10);
  for (const reply of responses.slice(0, 6)) assert.equal(reply.error.code, -32602);
  for (const reply of responses.slice(6)) assert.equal(reply.result.isError, true);
  assert.doesNotMatch(JSON.stringify(responses), /private/);
  assert.equal(await fs.readFile(outside, 'utf8'), 'private');
  assert.deepEqual(await fs.readdir(root), ['linked']);
  await assert.rejects(fs.stat(path.join(base, 'unwanted')), {code: 'ENOENT'});
  await fs.writeFile(path.join(journal, 'closed'), '');
  const [, late] = await send(init, ready, call(1, write));
  assert.equal(late.result.isError, true);
  assert.match(late.result.content[0].text, /已经停止/);
});

test('project MCP recovers at the next newline after invalid and oversized messages', async t => {
  const {send} = await fixture(t);
  const [bad, oversized, ping] = await send('{', ' '.repeat(2 * 1024 * 1024) + JSON.stringify(init), rpc('ok', 'ping'));
  assert.equal(bad.error.code, -32700);
  assert.equal(oversized.error.code, -32600);
  assert.deepEqual(ping, {jsonrpc: '2.0', id: 'ok', result: {}});
});
