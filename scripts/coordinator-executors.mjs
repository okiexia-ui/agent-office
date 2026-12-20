import {randomUUID} from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {findClaude, generateClaude} from './project-harness.mjs';
import {findCodex, runCodex} from './project-codex.mjs';
import {findAgy, generateAgy, agyModel} from './project-agy.mjs';
import {projectFingerprint} from './project-evidence.mjs';
import {beginWorktreeExecution, recordWorktreeExecution, worktreeAttempt} from './project-worktrees.mjs';
import {projectOperation} from './pi-documents.mjs';
import {generatePi} from './pi-process.mjs';
import {generateApiProject, stripThinking} from './studio-provider.mjs';

const MAX_ARTIFACT_CHARS = 85000;
const MAX_SUMMARY_CHARS = 24000;
const MAX_ACTIVITY_ITEMS = 40;
const MAX_TASK_TITLE = 80;
const MAX_TASK_DESCRIPTION = 400;

function bounded(text, limit) {
  const value = String(text ?? '');
  if (value.length <= limit) return value;
  if (limit <= 1) return value.slice(0, Math.max(0, limit));
  return value.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function compactText(text, limit) {
  return bounded(
    String(text ?? '')
      .replace(/\s+/g, ' ')
      .trim(),
    limit
  );
}

function errorWithUsage(error, usage = 0, estimated = false) {
  const wrapped = new Error(error?.message || '任务执行失败。');
  wrapped.usage = usage;
  wrapped.usageEstimated = estimated;
  if (Number.isInteger(error?.status)) wrapped.status = error.status;
  if (error?.confirmation) wrapped.confirmation = true;
  return wrapped;
}

async function readActivity(journal) {
  const data = await fs.readFile(path.join(journal, 'activity.jsonl'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  return data
    .split('\n')
    .filter(Boolean)
    .flatMap(line => {
      try {
        return [JSON.parse(line)];
      } catch {
        return [];
      }
    });
}

function formatProjectArtifact({reply, activity, changes}) {
  const sections = ['## 执行总结', bounded(reply.trim(), MAX_SUMMARY_CHARS), '', '## 已验证的文件操作'];
  if (changes.length) {
    sections.push(`### 改动文件（${changes.length} 个）`);
    for (const change of changes) {
      const label = change.status === 'added' ? '新增' : '修改';
      const note = change.truncated ? '，差异已截断' : '';
      sections.push(`- \`${change.path}\`（${label}${note}）`);
    }
  } else {
    sections.push('本轮未修改项目文件。');
  }
  if (activity.length) {
    sections.push('', `### 工具操作记录（${activity.length} 次）`);
    for (const item of activity.slice(0, MAX_ACTIVITY_ITEMS)) {
      const op = typeof item?.operation === 'string' ? item.operation : 'op';
      const target = compactText(item?.path || '.', 200);
      sections.push(`- ${op} \`${target}\``);
    }
    if (activity.length > MAX_ACTIVITY_ITEMS)
      sections.push(`- … 其余 ${activity.length - MAX_ACTIVITY_ITEMS} 次操作已省略`);
  } else {
    sections.push('', '本轮未记录项目文件工具操作。');
  }

  let output = sections.join('\n');
  if (changes.length) {
    const diffHeader = '\n\n## 文件差异（Diff）\n';
    if (output.length + diffHeader.length < MAX_ARTIFACT_CHARS - 200) {
      output += diffHeader;
      let omitted = 0;
      for (let i = 0; i < changes.length; i++) {
        const change = changes[i];
        const statusLabel = change.status === 'added' ? 'added' : 'modified';
        const blockHead = `\n### \`${change.path}\` (${statusLabel})\n\`\`\`diff\n`;
        const blockTail = '\n```\n';
        const diffBody = String(change.diff || '').trimEnd();
        const remaining = MAX_ARTIFACT_CHARS - output.length - blockHead.length - blockTail.length - 80;
        if (remaining < 64) {
          omitted = changes.length - i;
          break;
        }
        if (diffBody.length <= remaining) {
          output += blockHead + diffBody + blockTail;
        } else {
          const note = '\n... (差异输出已按交付长度上限截断)';
          const sliceLimit = Math.max(0, remaining - note.length);
          output += blockHead + diffBody.slice(0, sliceLimit).replace(/[\uD800-\uDBFF]$/, '') + note + blockTail;
          omitted = changes.length - i - 1;
          break;
        }
      }
      if (omitted > 0) output += `\n其余 ${omitted} 个文件差异已按长度上限省略。\n`;
    }
  }
  return bounded(output.trim(), MAX_ARTIFACT_CHARS);
}

function buildProjectPrompt({goal, task, dependencies, feedback}) {
  const payload = {
    goal,
    task: {
      id: task.id,
      title: task.title,
      acceptance_criteria: task.acceptance_criteria,
      checks: task.checks
    },
    dependencies: (dependencies || []).map(dep => ({
      id: dep.id,
      title: dep.title,
      artifact: typeof dep.artifact === 'string' ? bounded(dep.artifact, 16000) : dep.artifact
    })),
    previous_artifact: task.records?.findLast?.(r => r.artifact)?.artifact
      ? bounded(task.records.findLast(r => r.artifact).artifact, 8000)
      : undefined,
    feedback: feedback || ''
  };
  return [
    '请完成以下已批准计划中的项目任务节点。使用 office_project 工具实际查看、编辑或创建当前授权目录中的文件，不要修改与任务无关的文件。完成后简洁总结实际改动。',
    JSON.stringify(payload)
  ].join('\n');
}

function buildProjectInstructions(profile) {
  return [
    profile?.name && '你是' + profile.name + '。',
    profile?.role && '职责：' + profile.role,
    profile?.instructions,
    '你正在执行 Coordinator 批准的项目任务。请使用 office_project 工具在当前授权项目目录中实际读取、修改或创建文件，严格满足验收标准，只报告工具证实的结果。'
  ]
    .filter(Boolean)
    .join('\n');
}

export function createProjectTaskExecutor({validateFolder, generateProject, tempDir, send = fetch} = {}) {
  async function defaultGenerateProject(
    prompt,
    {signal, project, instructions, profile, connection, localSource, onUsage}
  ) {
    if (profile?.connectionId !== 'local' && connection) {
      return generateApiProject(connection, prompt, {signal, project, instructions, send, onUsage});
    }
    if (localSource?.env) {
      const signals = [signal, localSource.stopped].filter(Boolean);
      return generatePi(prompt, {
        signal: signals.length ? AbortSignal.any(signals) : undefined,
        project,
        instructions,
        env: localSource.env
      });
    }
    if (connection) {
      return generateApiProject(connection, prompt, {signal, project, instructions, send, onUsage});
    }
    throw new Error('当前成员没有可用的项目执行连接或本机模型。');
  }

  return {
    async execute({
      goal,
      goalId,
      dir,
      worktree,
      task,
      member,
      dependencies = [],
      feedback = '',
      limit,
      project_path,
      project_identity,
      signal,
      connection,
      profile,
      key,
      local,
      loopback,
      localSource,
      recordUsage
    }) {
      signal?.throwIfAborted();
      if (typeof project_path !== 'string' || !project_path.trim())
        throw errorWithUsage(new Error('项目任务缺少绑定的项目目录。'), 0);
      if (typeof validateFolder !== 'function') throw errorWithUsage(new Error('当前办公室未启用项目目录校验。'), 0);
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw errorWithUsage(new Error('本次 token 限额不足以执行项目任务。'), 0);

      let folder;
      try {
        folder = await validateFolder(project_path);
      } catch (error) {
        throw errorWithUsage(error, 0);
      }
      if (!project_identity || folder.projectPath !== project_path || folder.identity !== project_identity) {
        throw errorWithUsage(new Error('目标绑定的项目目录已被替换或移动，已中止项目执行。'), 0);
      }

      const baseTemp = tempDir || os.tmpdir();
      await fs.mkdir(baseTemp, {recursive: true, mode: 0o700});
      const journal = await fs.mkdtemp(path.join(baseTemp, 'coord-project-'));
      await fs.chmod(journal, 0o700);

      const instructions = buildProjectInstructions(profile || member);
      const prompt = buildProjectPrompt({goal, task, dependencies, feedback});
      let inputTokens = 0;
      let outputTokens = 0;
      let reported = false;
      const onUsage = used => {
        if (!used || typeof used !== 'object') return;
        const input = Math.max(0, Math.round(Number(used.input) || 0));
        const output = Math.max(0, Math.round(Number(used.output) || 0));
        if (!input && !output) return;
        reported = true;
        inputTokens += input;
        outputTokens += output;
        recordUsage?.(profile?.id || member?.id, {input, output});
      };

      const runGenerator = typeof generateProject === 'function' ? generateProject : defaultGenerateProject;
      const estimatedInput = Math.max(1, Math.ceil(Buffer.byteLength(instructions + '\n' + prompt) / 3));
      let context, before;

      try {
        if (worktree) {
          context = worktreeAttempt({dir, worktree, goalId, task, project_path, project_identity});
          before = await beginWorktreeExecution(context);
        }
        const rawReply = await runGenerator(prompt, {
          signal,
          project: {projectPath: folder.projectPath, identity: folder.identity, journal},
          instructions,
          member,
          profile,
          connection,
          local,
          loopback,
          localSource,
          onUsage,
          send
        });
        signal?.throwIfAborted();
        const parsed = stripThinking(typeof rawReply === 'string' ? rawReply : '');
        if (!parsed.content) {
          throw new Error(parsed.unclosed ? '模型未交付思考之后的项目执行总结。' : '成员未返回项目执行总结。');
        }

        // Seal the journal before reading changes so no stray tool write can race.
        await fs.writeFile(path.join(journal, 'closed'), '');
        const totalUsage = reported
          ? inputTokens + outputTokens
          : Math.min(limit, estimatedInput + Math.max(1, Math.ceil(Buffer.byteLength(parsed.content) / 3)));
        if (reported && totalUsage > limit) {
          throw errorWithUsage(new Error('模型服务报告的 token 超出请求限额，无法继续。'), totalUsage, false);
        }
        const modelKey = key || member?.modelKey || '';
        if (context) {
          const summary = bounded(parsed.content.trim(), MAX_SUMMARY_CHARS);
          const value = await recordWorktreeExecution(context, {summary, usage: totalUsage, modelKey});
          return {value, usage: totalUsage, modelKey};
        }
        const journalEntries = await fs.readdir(journal);
        let changes = [];
        if (journalEntries.includes('run.lock') || journalEntries.some(name => name.endsWith('.change'))) {
          ({changes} = await projectOperation(
            {
              root: folder.projectPath,
              identity: folder.identity,
              journal,
              operation: 'changes'
            },
            {signal}
          ));
        }
        const activity = await readActivity(journal);
        const artifact = formatProjectArtifact({reply: parsed.content, activity, changes});

        return {value: artifact, usage: totalUsage, modelKey};
      } catch (error) {
        const estimate = worktree && !before ? 0 : Math.min(limit, estimatedInput);
        const used = reported ? inputTokens + outputTokens : estimate;
        if (before && before !== (await projectFingerprint(project_path))) {
          const summary = '执行中断，工作树已有改动，请先核对文件。';
          let message = summary;
          try {
            await fs.writeFile(path.join(journal, 'closed'), '');
            await recordWorktreeExecution(context, {summary, usage: used, interrupted: true});
          } catch {
            message += '无法验证或保存中断回执。';
          }
          throw Object.assign(errorWithUsage(Error(message), used, !reported), {confirmation: true});
        }
        if (Number.isSafeInteger(error?.usage)) throw error;
        throw errorWithUsage(error, used, !reported);
      } finally {
        await fs.rm(journal, {recursive: true, force: true}).catch(() => {});
      }
    }
  };
}

function buildMcpDescription({goal, task, dependencies, feedback, project_path}) {
  const parts = [];
  if (project_path) parts.push('目录:' + compactText(project_path, 90));
  if (feedback) parts.push('修改:' + compactText(feedback, 85));
  const criteria = Array.isArray(task?.acceptance_criteria) ? task.acceptance_criteria.filter(Boolean) : [];
  if (criteria.length) parts.push('验收:' + compactText(criteria.join('; '), 130));
  if (Array.isArray(dependencies) && dependencies.length) {
    const depText = dependencies.map(dep => `${dep.id}:${compactText(dep.artifact, 45)}`).join('; ');
    parts.push('前置:' + compactText(depText, 95));
  }
  const assembled = parts.join(' | ');
  if (goal && assembled.length + 12 < MAX_TASK_DESCRIPTION) {
    const remaining = MAX_TASK_DESCRIPTION - assembled.length - (assembled ? 6 : 3);
    if (remaining >= 10) parts.push('目标:' + compactText(goal, remaining));
  }
  return bounded(
    parts.join(' | ') || compactText(goal || task?.title || '协作任务', MAX_TASK_DESCRIPTION),
    MAX_TASK_DESCRIPTION
  );
}

export function createMcpTaskExecutor({officeCall, subscribeWake, pollMs = 1500, timeoutMs = 300000} = {}) {
  return {
    async execute({goal, task, member, dependencies = [], feedback = '', limit, project_path, operationId, signal}) {
      if (typeof officeCall !== 'function')
        throw errorWithUsage(new Error('当前办公室未启用外部 MCP 任务派发通道。'), 0);
      if (!member?.id) throw errorWithUsage(new Error('缺少外部成员标识。'), 0);
      if (signal?.aborted) throw errorWithUsage(new Error('外部成员任务已取消。'), 0);

      const usageCost = Number.isSafeInteger(limit) && limit >= 1 ? Math.min(1, limit) : 1;
      const requestId =
        typeof operationId === 'string' && /^[A-Za-z0-9_-]{1,59}$/.test(operationId)
          ? operationId
          : 'coord_' + randomUUID();
      const title = compactText(task?.title || '协作任务', MAX_TASK_TITLE) || '协作任务';
      const description = buildMcpDescription({goal, task, dependencies, feedback, project_path});

      let createdTask;
      try {
        ({task: createdTask} = await officeCall('office_create_task', {
          agent_id: member.id,
          request_id: requestId,
          title,
          description,
          priority: 'high'
        }));
      } catch (error) {
        const list = await officeCall('office_list_tasks', {agent_id: member.id, task_id: 'task_' + requestId}).catch(
          () => null
        );
        createdTask = list?.tasks?.find(row => row.requestId === requestId);
        if (!createdTask)
          throw errorWithUsage(new Error('无法向外部成员派发任务：' + (error?.message || '未知错误')), 0);
      }

      const taskId = createdTask.id;
      const deadlineAt = Date.now() + Math.max(1, timeoutMs);
      let pendingWake = false;
      let wakeResolver = null;
      const unsubscribe =
        typeof subscribeWake === 'function'
          ? subscribeWake(() => {
              if (wakeResolver) {
                const wake = wakeResolver;
                wakeResolver = null;
                wake();
              } else {
                pendingWake = true;
              }
            })
          : null;

      async function pauseTask() {
        try {
          const {tasks = []} = await officeCall('office_list_tasks', {agent_id: member.id, task_id: taskId});
          const latest = tasks.find(t => t.id === taskId || t.requestId === requestId);
          if (latest && ['queued', 'active', 'reviewing', 'blocked'].includes(latest.status)) {
            await officeCall('office_update_task', {
              agent_id: member.id,
              task_id: latest.id,
              expected_status: latest.status,
              status: 'paused'
            });
          }
        } catch {
          // Best-effort pause during cancellation or timeout.
        }
      }

      function waitNext(waitMs) {
        return new Promise(resolve => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', finish);
            if (wakeResolver === finish) wakeResolver = null;
            resolve();
          };
          wakeResolver = finish;
          const timer = setTimeout(finish, Math.max(1, waitMs));
          timer.unref?.();
          if (signal) {
            if (signal.aborted) finish();
            else signal.addEventListener('abort', finish, {once: true});
          }
        });
      }

      try {
        for (;;) {
          if (signal?.aborted) {
            await pauseTask();
            throw errorWithUsage(new Error('外部成员任务已取消。'), usageCost);
          }
          if (Date.now() >= deadlineAt) {
            await pauseTask();
            throw errorWithUsage(new Error('等待外部成员完成任务超时。'), usageCost);
          }

          pendingWake = false;
          const {tasks = []} = await officeCall('office_list_tasks', {agent_id: member.id, task_id: taskId});
          const current = tasks.find(t => t.id === taskId || t.requestId === requestId);
          if (!current) throw errorWithUsage(new Error('外部成员的任务已被移除。'), usageCost);

          if (current.status === 'done' || current.status === 'reviewing') {
            const resultText = typeof current.result === 'string' ? current.result.trim() : '';
            if (!resultText) throw errorWithUsage(new Error('外部成员完成了任务，但未提交结果内容。'), usageCost);
            const visualsRes = await officeCall('office_list_visuals', {
              agent_id: member.id,
              task_id: current.id
            }).catch(() => null);
            const visuals = Array.isArray(visualsRes?.visuals) ? visualsRes.visuals : [];
            let value = resultText;
            if (visuals.length) {
              const lines = visuals.slice(0, 10).map(v => {
                const label = v.title || v.id || '可视化成果';
                const kind = v.kind ? ` [${v.kind}]` : '';
                const summary = v.summary ? `：${v.summary}` : '';
                return `- ${label}${kind}${summary}`;
              });
              value = `${resultText}\n\n### 关联可视化交付\n${lines.join('\n')}`;
            }
            return {
              value: bounded(value, MAX_ARTIFACT_CHARS),
              usage: usageCost,
              modelKey: member.modelKey
            };
          }

          if (current.status === 'failed') {
            throw errorWithUsage(
              new Error('外部成员执行任务失败：' + (current.result?.trim() || '未提供失败原因。')),
              usageCost
            );
          }
          if (current.status === 'blocked') {
            throw errorWithUsage(
              new Error('外部成员执行任务受阻：' + (current.result?.trim() || '未提供受阻原因。')),
              usageCost
            );
          }
          if (current.status === 'paused') {
            throw errorWithUsage(
              new Error('外部成员任务已暂停：' + (current.result?.trim() || '任务未完成。')),
              usageCost
            );
          }

          const remainingMs = deadlineAt - Date.now();
          if (remainingMs <= 0) {
            await pauseTask();
            throw errorWithUsage(new Error('等待外部成员完成任务超时。'), usageCost);
          }
          if (pendingWake) continue;
          await waitNext(Math.min(pollMs, remainingMs));
        }
      } catch (error) {
        if (Number.isSafeInteger(error?.usage)) throw error;
        throw errorWithUsage(error, usageCost);
      } finally {
        if (typeof unsubscribe === 'function') unsubscribe();
      }
    }
  };
}

const cliProviders = [
  {id: 'claude', name: 'Claude', role: '规划、撰写与审核', find: findClaude, run: generateClaude},
  {id: 'codex', name: 'Codex', role: '技术分析与审核', find: findCodex, run: runCodex},
  {id: 'agy', name: 'Antigravity', role: '整理材料与独立审核', find: findAgy, run: generateAgy}
];

// These text-only seats are virtual. They do not consume a permanent office desk.
export function createCliTaskExecutor({env = process.env, timeoutMs} = {}) {
  async function members() {
    const binaries = await Promise.all(cliProviders.map(p => p.find(env)));
    return cliProviders.flatMap((p, i) =>
      binaries[i]
        ? [
            {
              id: p.id,
              name: p.name,
              role: p.role,
              kind: 'cli',
              local: true,
              capabilities: ['text'],
              reviewable: true,
              modelKey: p.id === 'agy' ? agyModel : p.id
            }
          ]
        : []
    );
  }
  async function execute({member, messages, limit, signal, recordUsage}) {
    const provider = cliProviders.find(p => p.id === member.id);
    if (!provider) throw errorWithUsage(Error('不支持的本机 CLI 执行器。'));
    const binary = await provider.find(env);
    if (!binary)
      throw errorWithUsage(Error('未检测到 ' + provider.name + ' CLI（' + provider.id + '），请安装并登录后重试。'));
    const prompt = messages.map(m => m.content).join('\n\n');
    if (!Number.isSafeInteger(limit) || Buffer.byteLength(prompt) + 32 > limit)
      throw errorWithUsage(Error('本次 token 限额不足以容纳交接材料。'));
    let used;
    try {
      const result = await provider.run(binary, prompt, {env, signal, timeoutMs});
      if (!result.usage) throw Error(provider.name + ' 未返回完整 token 用量，已保留本次预算。');
      used = result.usage.input + result.usage.output;
      recordUsage?.(member.id, result.usage);
      if (used > limit) throw Error('本机 CLI 报告的 token 超出请求限额。');
      return {value: result.text, usage: used, modelKey: result.model || member.modelKey};
    } catch (error) {
      throw errorWithUsage(error, used ?? limit, used == null);
    }
  }
  return {members, execute, providers: cliProviders.map(({id, name}) => ({id, name}))};
}
