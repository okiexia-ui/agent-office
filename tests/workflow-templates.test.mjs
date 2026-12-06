import assert from 'node:assert/strict';
import test from 'node:test';
import {WORKFLOW_TEMPLATES, applyWorkflowTemplate} from '../public/workflow-templates.js';

test('WORKFLOW_TEMPLATES exports the four curated workflows with required fields', () => {
  assert.deepEqual(
    WORKFLOW_TEMPLATES.map(t => t.id),
    ['free', 'code-review', 'research-brief', 'release-notes']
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
