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
