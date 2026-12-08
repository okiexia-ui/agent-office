// Stdio bridge for one project turn. Only the office can choose the workspace and journal.
import path from 'node:path';
import {projectOperation} from './pi-documents.mjs';
import {projectToolSpec} from './pi-project-extension.mjs';

const [root, identity, journal] = process.argv.slice(2);
if (!path.isAbsolute(root || '') || !/^\d+:\d+$/.test(identity) || !path.isAbsolute(journal || '')) {
  console.error('缺少项目目录、目录标识或本轮记录目录。');
  process.exit(1);
}
const tool = {
  name: 'office_project',
  description: projectToolSpec.description,
  inputSchema: projectToolSpec.parameters
};
const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const controller = new AbortController();
const {signal} = controller;
let initialized = false;

function stop() {
  controller.abort();
  process.stdin.destroy();
}
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.stdout.on('error', stop);

function validArguments(args) {
  const {properties} = tool.inputSchema;
  if (!args || !properties.operation.enum.includes(args.operation)) return false;
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(properties, key)) return false;
    if (key === 'startLine') {
      if (!Number.isSafeInteger(value) || value < 1) return false;
    } else if (typeof value !== 'string') return false;
  }
  if (args.operation === 'write') return typeof args.text === 'string';
  if (args.operation === 'edit') return !!args.oldText && typeof args.newText === 'string';
  return true;
}

function error(id, code, message) {
  return {jsonrpc: '2.0', id, error: {code, message}};
}

async function request(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return error(null, -32700, 'Invalid JSON');
  }
  if (message?.jsonrpc !== '2.0' || typeof message.method !== 'string')
    return error(null, -32600, 'Invalid JSON-RPC request');
  const {id, method, params} = message;
  // Notifications (including notifications/initialized) never execute tools or receive replies.
  if (id === undefined) return;
  if (typeof id !== 'string' && !Number.isSafeInteger(id)) return error(null, -32600, 'Invalid request id');
  const reply = result => ({jsonrpc: '2.0', id, result});
  if (method === 'ping') return reply({});
  if (method === 'initialize') {
    initialized = true;
    return reply({
      protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
      capabilities: {tools: {}},
      serverInfo: {name: 'agent-office-project', version: '1.0.0'}
    });
  }
  if (!initialized) return error(id, -32002, 'Server not initialized');
  if (method === 'tools/list') return reply({tools: [tool]});
  if (method !== 'tools/call') return error(id, -32601, 'Method not found');
  if (params?.name !== tool.name || !validArguments(params.arguments))
    return error(id, -32602, 'Invalid project tool or arguments');
  try {
    const result = await projectOperation({...params.arguments, root, identity, journal}, {signal});
    return reply({content: [{type: 'text', text: JSON.stringify(result)}]});
  } catch (cause) {
    return reply({isError: true, content: [{type: 'text', text: cause.message}]});
  }
}

// Bound incomplete lines too. Waiting for each reply keeps reads and edits in wire order.
const maxLineBytes = 2 * 1024 * 1024;
let line = '',
  bytes = 0;
try {
  for await (const chunk of process.stdin.setEncoding('utf8')) {
    const parts = chunk.split('\n');
    for (const [index, part] of parts.entries()) {
      bytes += Buffer.byteLength(part);
      if (bytes <= maxLineBytes) line += part;
      if (index === parts.length - 1) break;
      const response = bytes > maxLineBytes ? error(null, -32600, 'Request too large') : await request(line);
      line = '';
      bytes = 0;
      if (signal.aborted) break;
      if (response) await new Promise(resolve => process.stdout.write(JSON.stringify(response) + '\n', resolve));
    }
  }
} catch (cause) {
  if (!signal.aborted) throw cause;
}
