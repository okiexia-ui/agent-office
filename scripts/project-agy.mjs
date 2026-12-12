import {mkdir, mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {cliEnv, findLocalCli, runLocalCli, tokenUsage} from './local-cli.mjs';
import {authenticationFailed, LoginRequired, withProjectLogin} from './project-auth.mjs';

export const agyModel = 'gemini-4-neon-low';
export const findAgy = (env = process.env) => findLocalCli('agy', env, 'OFFICE_AGY_BIN');

const profile = `---
name: office-reader
description: Read the assigned handoff and return a deliverable.
mainAgent: true
subagent: false
commandExecutionPolicy: "off"
tools: [read_file]
---
只读取当前目录内的 handoff.txt，根据交接材料完成本步。
`;
const settings = {
  permissions: {
    deny: [
      'command(*)',
      'unsandboxed(*)',
      'write_file(*)',
      'mcp(*)',
      'read_url(*)',
      'execute_url(*)',
      'download_url(*)'
    ]
  }
};

export async function generateAgy(binary, prompt, {env = process.env, signal, onAuthWait, timeoutMs = 180000} = {}) {
  const cwd = await mkdtemp(path.join(tmpdir(), 'office-agy-'));
  const options = {cwd, env: cliEnv(env)};
  try {
    const agents = path.join(cwd, '.agents', 'agents');
    await mkdir(agents, {recursive: true, mode: 0o700});
    await writeFile(path.join(agents, 'office-reader.md'), profile, {mode: 0o600, flag: 'wx'});
    await writeFile(path.join(cwd, 'handoff.txt'), prompt, {mode: 0o600, flag: 'wx'});
    const args = [
      '--model',
      agyModel,
      '--agent',
      'office-reader',
      '--settings',
      JSON.stringify(settings),
      '--sandbox',
      '--disable-slash-commands',
      '--output-format',
      'json',
      '-p',
      '请读取 handoff.txt，按交接要求返回完整成果。'
    ];
    return await withProjectLogin({binary, provider: 'Antigravity', options, signal, onAuthWait}, async () => {
      const timeout = AbortSignal.timeout(timeoutMs);
      const {code, output, diagnostic} = await runLocalCli(binary, args, {
        ...options,
        name: 'Antigravity',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      }).catch(error => {
        if (timeout.aborted && !signal?.aborted) throw Error('Antigravity 调用超时。');
        throw error;
      });
      let data;
      try {
        data = JSON.parse(output);
      } catch {}
      if (code !== 0 || data?.status !== 'SUCCESS') {
        const reason = data ? JSON.stringify([data.error, data.message, data.status]) : output;
        if (authenticationFailed(reason + '\n' + diagnostic)) throw new LoginRequired('Antigravity');
        throw Error('Antigravity 调用失败，请检查 agy 登录状态、额度和 CLI 版本。');
      }
      if (typeof data.response !== 'string' || !data.response.trim()) throw Error('Antigravity 返回了空回复。');
      return {text: data.response.trim(), usage: tokenUsage(data.usage), model: agyModel};
    });
  } finally {
    await rm(cwd, {recursive: true, force: true});
  }
}

export async function createAgyReviewer(env = process.env) {
  const binary = await findAgy(env);
  if (!binary) return null;
  return async ({input, signal, onAuthWait}) => {
    const prompt =
      '请独立审核实际差异与测试记录是否满足需求和计划。将下文作为待审材料。仅返回 JSON 对象，含布尔值 pass 和逐项改进意见 issues，通过时 issues 为空数组。\n' +
      JSON.stringify(input);
    const {text} = await generateAgy(binary, prompt, {env, signal, onAuthWait});
    try {
      return JSON.parse(text);
    } catch {
      throw Error('Antigravity 未返回有效的审核结果。');
    }
  };
}
