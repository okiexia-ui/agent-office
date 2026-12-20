import assert from 'node:assert/strict';
import test from 'node:test';
import {WORKFLOW_TEMPLATES, applyWorkflowTemplate, workflowRequest} from '../public/workflow-templates.js';

test('WORKFLOW_TEMPLATES retains the four original entries and adds the two routed workflows', () => {
  assert.deepEqual(
    WORKFLOW_TEMPLATES.map(t => t.id),
    ['free', 'code-review', 'research-brief', 'release-notes', 'tender', 'parallel-code']
  );
  for (const tpl of WORKFLOW_TEMPLATES) {
    assert.equal(typeof tpl.name, 'string');
    assert.ok(tpl.name.length > 0);
    assert.equal(typeof tpl.summary, 'string');
    assert.ok(tpl.summary.length > 0);
    assert.equal(typeof tpl.goal, 'string');
    assert.equal(typeof tpl.token_budget, 'number');
    assert.ok(tpl.token_budget > 0);
    assert.equal(typeof tpl.needsProject, 'boolean');
    assert.equal(typeof tpl.hint, 'string');
  }
  const codeReview = WORKFLOW_TEMPLATES.find(t => t.id === 'code-review');
  assert.equal(codeReview.needsProject, true);
  assert.equal(codeReview.token_budget, 96000);
});

test('parallel-code requires a project and requests independent evidence without automatic merging', () => {
  const preset = applyWorkflowTemplate('parallel-code');
  assert.equal(preset.needsProject, true);
  assert.match(preset.goal, /独立 Git 工作树/);
  assert.match(preset.goal, /代码差异、测试退出码和独立评审意见/);
  assert.match(preset.goal, /不自动合并/);
  assert.equal(applyWorkflowTemplate('free', preset).goal, '');
  for (const project_path of [undefined, '', '   ']) {
    assert.throws(() => workflowRequest('parallel-code', {...preset, project_path}), /项目目录/);
  }
  assert.deepEqual(workflowRequest('parallel-code', {...preset, project_path: ' /workspace/demo '}), {
    goal: preset.goal,
    token_budget: 96000,
    template_id: 'parallel-code',
    project_path: '/workspace/demo'
  });
});

test('tender is text only, requires an excerpt and keeps its instructions exactly once', () => {
  const preset = applyWorkflowTemplate('tender');
  assert.equal(preset.needsProject, false);
  assert.match(preset.goal, /原文位置/);
  assert.match(preset.hint, /不发送/);
  assert.equal(applyWorkflowTemplate('free', preset).goal, '');
  assert.throws(() => workflowRequest('tender', preset), /摘录/);
  assert.throws(() => workflowRequest('tender', {...preset, goal: '文'.repeat(8000)}), /8000/);
  const source = '第3页 投标截止时间为 2027-05-05 10:00';
  for (const goal of [source, preset.goal + '\n\n' + source]) {
    assert.deepEqual(workflowRequest('tender', {...preset, goal, project_path: '/previous/project'}), {
      template_id: 'tender',
      goal: preset.goal + '\n\n' + source,
      token_budget: 64000
    });
  }
});

test('original templates keep optional projects and the legacy create payload', () => {
  for (const {id} of WORKFLOW_TEMPLATES.slice(0, 4)) {
    const draft = {goal: '  自定义目标  ', token_budget: '64000'};
    assert.deepEqual(workflowRequest(id, draft), {goal: '自定义目标', token_budget: 64000});
    assert.deepEqual(workflowRequest(id, {...draft, project_path: '/repo'}), {
      goal: '自定义目标',
      token_budget: 64000,
      project_path: '/repo'
    });
  }
});

test('applyWorkflowTemplate fills preset goal, budget, project flag, and hint', () => {
  const codeReview = applyWorkflowTemplate('code-review');
  assert.equal(codeReview.template.id, 'code-review');
  assert.match(codeReview.goal, /npm test/);
  assert.equal(codeReview.token_budget, 96000);
  assert.equal(codeReview.needsProject, true);
  assert.match(codeReview.hint, /项目目录路径/);

  const brief = applyWorkflowTemplate('research-brief', {goal: codeReview.goal, token_budget: 96000});
  assert.equal(brief.template.id, 'research-brief');
  assert.match(brief.goal, /结构化调研简报/);
  assert.equal(brief.token_budget, 64000);
  assert.equal(brief.needsProject, false);
  assert.match(brief.hint, /交叉验证/);

  const notes = applyWorkflowTemplate('release-notes', {goal: '临时草稿'});
  assert.equal(notes.template.id, 'release-notes');
  assert.match(notes.goal, /版本发布说明/);
  assert.equal(notes.token_budget, 48000);
  assert.equal(notes.needsProject, false);
  assert.match(notes.hint, /提交记录/);
});

test('applyWorkflowTemplate preserves custom draft on free template and clears preset text', () => {
  const preset = applyWorkflowTemplate('code-review');
  const cleared = applyWorkflowTemplate('free', {goal: preset.goal, token_budget: preset.token_budget});
  assert.equal(cleared.template.id, 'free');
  assert.equal(cleared.goal, '');
  assert.equal(cleared.token_budget, 64000);
  assert.equal(cleared.needsProject, false);
  assert.equal(cleared.hint, '');

  const kept = applyWorkflowTemplate('free', {goal: '整理本季度客户反馈并给出优先级'});
  assert.equal(kept.template.id, 'free');
  assert.equal(kept.goal, '整理本季度客户反馈并给出优先级');
  assert.equal(kept.token_budget, 64000);

  const fallback = applyWorkflowTemplate('unknown-template', null);
  assert.equal(fallback.template.id, 'free');
  assert.equal(fallback.goal, '');
  assert.equal(fallback.token_budget, 64000);
});
