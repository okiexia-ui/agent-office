import {TENDER_GOAL, tenderSource} from './tender.js';

export const WORKFLOW_TEMPLATES = Object.freeze([
  Object.freeze({
    id: 'free',
    name: '自由目标',
    summary: '一句话描述交付物，自动拆解并独立验收',
    goal: '',
    token_budget: 64000,
    needsProject: false,
    hint: ''
  }),
  Object.freeze({
    id: 'code-review',
    name: '代码改造与自测',
    summary: '绑定项目目录，改代码 + 跑 npm test + 跨模型审校',
    goal: '按需求完成本项目的代码修改与单元测试补充，确保修改后自动运行 npm test 通过，并提交清晰改动说明与逐文件差异供独立验收。',
    token_budget: 96000,
    needsProject: true,
    hint: '建议在下方填写工作区内的项目目录路径，Coordinator 会自动启用代码工具与测试检查。'
  }),
  Object.freeze({
    id: 'research-brief',
    name: '结构化调研简报',
    summary: '拆解调研要点、校验关键结论与结构化 JSON/Markdown 输出',
    goal: '围绕指定主题输出结构化调研简报：包含核心结论、对比表格、风险点与可执行建议（Markdown 终稿）。',
    token_budget: 64000,
    needsProject: false,
    hint: '适合多模型交叉验证事实与论点完整性。'
  }),
  Object.freeze({
    id: 'release-notes',
    name: '版本发布说明',
    summary: '整理改动清单、核对一致性并由审校成员独立把关',
    goal: '根据提供的改动记录编写面向用户的版本发布说明：按新功能、体验优化、问题修复分组，语言克制清晰并经独立审校通过。',
    token_budget: 48000,
    needsProject: false,
    hint: '可直接把提交记录或变更要点粘贴到目标描述中。'
  }),
  Object.freeze({
    id: 'tender',
    name: '招标整理',
    summary: '对照原文核对截止时间、资格和缺件，整理清单、待确认项和邮件草稿',
    goal: TENDER_GOAL,
    token_budget: 64000,
    needsProject: false,
    hint: '请在目标下方粘贴招标原文，每行一条，例如「第 2 页 投标截止时间为 2027 年 3 月 5 日 10:00」。未标页码时按摘录行号定位。邮件只起草，不发送。'
  }),
  Object.freeze({
    id: 'parallel-code',
    name: '并行编程',
    summary: '用独立 Git 工作树并行修改和补测试，分别保留差异和评审记录',
    goal: '请在两个独立 Git 工作树中并行完成代码修复与回归测试，分别提交变更说明、代码差异、测试退出码和独立评审意见。遇到冲突请我裁决，不自动合并。',
    token_budget: 96000,
    needsProject: true,
    hint: '请补充要修复的问题和预期行为，并选择工作区内的 Git 项目目录。'
  })
]);

const PRESET_GOALS = new Set(WORKFLOW_TEMPLATES.map(t => t.goal).filter(Boolean));

export function applyWorkflowTemplate(templateId, currentDraft = {}) {
  const template = WORKFLOW_TEMPLATES.find(t => t.id === templateId) || WORKFLOW_TEMPLATES[0];
  const draft = currentDraft && typeof currentDraft === 'object' ? currentDraft : {};
  const existingGoal = typeof draft.goal === 'string' ? draft.goal : '';
  const goal = template.goal ? template.goal : PRESET_GOALS.has(existingGoal.trim()) ? '' : existingGoal;
  return {
    template,
    goal,
    token_budget: template.token_budget,
    needsProject: template.needsProject,
    hint: template.hint
  };
}

// Only the two routed workflows need a template ID. Keep the original four requests unchanged.
export function workflowRequest(templateId, {goal, token_budget, project_path}) {
  const request = {goal: goal.trim(), token_budget: Number(token_budget)};
  if (templateId === 'tender') {
    const source = tenderSource(request.goal);
    if (!source) throw Error('请粘贴招标原文摘录。');
    request.goal = TENDER_GOAL + '\n\n' + source;
    if (request.goal.length > 8000) throw Error('目标与招标摘录合计不能超过 8000 个字符，请精简原文。');
    return {...request, template_id: templateId};
  }
  const project = project_path?.trim();
  if (templateId === 'parallel-code') {
    if (!project) throw Error('并行编程需要选择 Git 项目目录。');
    request.template_id = templateId;
  }
  if (project) request.project_path = project;
  return request;
}
