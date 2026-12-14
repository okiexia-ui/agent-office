import {WORKFLOW_TEMPLATES, applyWorkflowTemplate} from './workflow-templates.js';

const endpoint = '/api/coordinator/goals';
const states = {
  planning: '正在规划',
  awaiting_approval: '待批准计划',
  running: '执行中',
  replanning: '正在重新规划',
  awaiting_acceptance: '待终验',
  delivered: '已交付',
  needs_attention: '需要人工处理',
  pending: '待调度',
  ready: '待执行',
  reviewing: '独立验收中',
  succeeded: '已通过验收',
  failed: '未通过'
};
const number = value => Number(value || 0).toLocaleString('zh-CN');
const stamp = value =>
  new Date(value).toLocaleString('zh-CN', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'});
const display = value => (typeof value === 'string' ? value : JSON.stringify(value, null, 2));
const modes = {project: '项目任务', mcp: '外部 MCP'};
function shortPath(full = '') {
  const value = String(full).replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
  if (value.length <= 56) return value;
  const parts = value.split(/[\\/]/).filter(Boolean);
  if (parts.length <= 3) return value;
  const prefix = value.startsWith('/') ? '/' : '';
  return prefix + parts[0] + '/…/' + parts.slice(-2).join('/');
}
function formatCheck(check) {
  if (!check || typeof check !== 'object') return display(check);
  if (check.type === 'file_exists') return '文件存在 · ' + check.path;
  if (check.type === 'file_contains') return '文件内容 · ' + check.path + ' 包含「' + check.value + '」';
  if (check.type === 'auto_project_test') return '自动运行项目测试（npm test）';
  if (check.type === 'project_test') return '项目测试记录通过 · ' + String(check.run_id || '').slice(0, 8);
  if (check.type === 'contains') return '产出包含 · 「' + check.value + '」';
  if (check.type === 'json') return '产出为有效 JSON';
  if (check.type === 'json_equals')
    return 'JSON 断言 · ' + (check.pointer || '/') + ' = ' + JSON.stringify(check.value);
  if (check.type === 'link') return '链接可访问 · ' + check.url;
  return display(check);
}
function node(tag, content, className) {
  const item = document.createElement(tag);
  if (content != null) item.textContent = content;
  if (className) item.className = className;
  return item;
}
function details(key, label) {
  const box = node('details');
  box.dataset.key = key;
  box.append(node('summary', label));
  return box;
}
function button(label, action) {
  const item = node('button', label);
  item.type = 'button';
  item.addEventListener('click', action);
  return item;
}
function badge(status) {
  const span = node('span', states[status] || status, 'coordinator-status');
  span.dataset.state = status;
  return span;
}
function modeBadge(mode) {
  if (!modes[mode]) return null;
  const span = node('span', modes[mode], 'coordinator-mode-badge');
  span.dataset.mode = mode;
  return span;
}
function asPlan(tasks) {
  return {
    tasks: tasks.map(
      ({id, title, agent, mode, depends_on, acceptance_criteria, max_attempts, token_budget, checks}) => ({
        id,
        title,
        agent,
        ...(mode && mode !== 'text' ? {mode} : {}),
        depends_on,
        acceptance_criteria,
        max_attempts,
        token_budget,
        checks
      })
    )
  };
}
function taskDetails(task, memberName) {
  const box = details('task:' + task.id, task.id + ' · ' + task.title);
  box.className = 'coordinator-task';
  const modeTag = modeBadge(task.mode);
  box.firstChild.append(...(modeTag ? [modeTag] : []), node('small', memberName(task.agent)), badge(task.status));
  box.append(
    node(
      'p',
      '执行人 ' +
        memberName(task.agent) +
        ' · 尝试 ' +
        task.attempts +
        '/' +
        task.max_attempts +
        ' · token ' +
        number(task.tokens_used) +
        '/' +
        number(task.token_budget)
    )
  );
  box.append(node('strong', '验收标准'));
  const criteria = node('ul');
  for (const text of task.acceptance_criteria) criteria.append(node('li', text));
  box.append(criteria);
  if (task.checks?.length) {
    const checks = details('checks:' + task.id, '程序检查规则（' + task.checks.length + '）');
    const list = node('ul', null, 'coordinator-checks');
    for (const check of task.checks) list.append(node('li', formatCheck(check)));
    checks.append(list);
    box.append(checks);
  }
  if (task.execution_model) box.append(node('p', '执行模型 ' + task.execution_model));
  if (task.reviewer || task.review_model)
    box.append(node('p', '审核 ' + [memberName(task.reviewer), task.review_model].filter(Boolean).join(' · ')));
  if (task.feedback) box.append(node('p', '验收反馈 · ' + task.feedback));
  if (task.artifact) {
    const result = details('artifact:' + task.id, '查看任务产出');
    result.append(node('pre', display(task.artifact)));
    box.append(result);
  }
  if (task.records?.length) {
    const records = details('records:' + task.id, '尝试与验收记录（' + task.records.length + '）');
    for (const [index, attempt] of task.records.entries()) {
      const entry = details(
        'record:' + task.id + ':' + index,
        '第 ' +
          attempt.attempt +
          ' 次 · ' +
          stamp(attempt.at) +
          (typeof attempt.passed === 'boolean' ? ' · ' + (attempt.passed ? '通过' : '退回') : '')
      );
      for (const [label, value] of [
        ['产出', attempt.artifact],
        ['执行人', memberName(attempt.agent)],
        ['执行模型', attempt.execution_model],
        ['程序检查', attempt.checks && (attempt.checks.passed ? '通过 · ' : '退回 · ') + attempt.checks.reason],
        ['审核人', memberName(attempt.reviewer)],
        ['验收模型', attempt.review_model],
        ['意见', attempt.reason]
      ]) {
        if (value != null && value !== '') entry.append(node('strong', label), node('pre', display(value)));
      }
      records.append(entry);
    }
    box.append(records);
  }
  return box;
}
function graph(tasks, memberName) {
  const section = node('section', null, 'coordinator-graph');
  section.append(node('h4', '任务图'));
  const nodes = new Map(tasks.map(t => [t.id, taskDetails(t, memberName)]));
  const list = node('ol');
  // Give each task a clickable edge to every predecessor, including across branches.
  for (const task of tasks) {
    const row = node('li');
    row.append(nodes.get(task.id));
    if (task.depends_on.length) {
      const edges = node('div', '依赖', 'coordinator-edges');
      for (const id of task.depends_on)
        edges.append(
          button(id, () => {
            const parent = nodes.get(id);
            if (!parent) return;
            parent.open = true;
            parent.firstChild.focus();
            parent.scrollIntoView({block: 'nearest'});
          })
        );
      row.append(edges);
    }
    list.append(row);
  }
  const json = details('json', '查看计划 JSON');
  json.append(node('pre', display(asPlan(tasks))));
  section.append(list, json);
  return section;
}
export function createCoordinatorPanel(api, initialId = '') {
  const get = suffix => document.getElementById('coordinator-' + suffix);
  const form = get('form'),
    picker = get('picker'),
    view = get('goal'),
    empty = get('empty');
  const newGoal = get('new');
  const projectField = form.querySelector('.coordinator-project-field');
  const projectInput = form.elements.project_path;
  const pickFolder = get('pick-folder');
  const workspaceHint = get('workspace-hint');
  const submit = form.querySelector('button[type="submit"]');
  let selectedTemplate = WORKFLOW_TEMPLATES[0].id;
  const templateBar = node('div', null, 'workflow-templates');
  templateBar.setAttribute('role', 'group');
  templateBar.setAttribute('aria-label', '流程模板');
  const templateHint = node('p', null, 'coordinator-template-hint');
  templateHint.id = 'coordinator-template-hint';
  templateHint.setAttribute('role', 'note');
  templateHint.hidden = true;
  const templateChips = WORKFLOW_TEMPLATES.map(tpl => {
    const chip = node('button', tpl.name, 'workflow-template-chip');
    chip.type = 'button';
    chip.dataset.templateId = tpl.id;
    chip.title = tpl.summary;
    chip.setAttribute('aria-pressed', String(tpl.id === selectedTemplate));
    chip.onclick = () => {
      if (busy) return;
      const applied = applyWorkflowTemplate(tpl.id, {
        goal: form.elements.goal.value,
        token_budget: Number(form.elements.token_budget.value)
      });
      selectedTemplate = applied.template.id;
      syncTemplateState(applied);
      form.elements.goal.value = applied.goal;
      form.elements.token_budget.value = String(applied.token_budget);
      if (applied.needsProject && projectInput && !projectInput.value.trim()) projectInput.focus();
      else form.elements.goal.focus();
    };
    templateBar.append(chip);
    return chip;
  });
  function syncTemplateState(applied) {
    for (const chip of templateChips)
      chip.setAttribute('aria-pressed', String(chip.dataset.templateId === selectedTemplate));
    const hintText = applied?.hint || '';
    templateHint.textContent = hintText;
    templateHint.hidden = !hintText;
    projectField?.classList.toggle('is-recommended', Boolean(applied?.needsProject));
  }
  form.prepend(templateBar, templateHint);
  // Explains why 生成计划 is unavailable; the goal text stays editable so a draft is never lost.
  const notice = node('p', null, 'coordinator-reason');
  notice.id = 'coordinator-readiness';
  notice.setAttribute('role', 'status');
  notice.hidden = true;
  form.querySelector('.coordinator-form-row').before(notice);
  let goals = [],
    members = [],
    readiness = null,
    workspaceRoot = '',
    selected = initialId || '',
    readSequence = 0,
    loading = false,
    busy = false,
    rendered = '',
    createDraft = null,
    rejectDraft = null,
    loaded = false;
  const desktopPicker = () =>
    typeof window.webkit?.messageHandlers?.chooseProjectFolder?.postMessage === 'function'
      ? () => window.webkit.messageHandlers.chooseProjectFolder.postMessage(null)
      : typeof window.agentOfficeDesktop?.chooseProjectFolder === 'function'
        ? () => window.agentOfficeDesktop.chooseProjectFolder()
        : null;
  if (pickFolder) {
    pickFolder.hidden = !desktopPicker();
    pickFolder.onclick = async () => {
      const choose = desktopPicker();
      if (!choose || busy || !projectInput) return;
      try {
        const chosen = await choose();
        if (typeof chosen === 'string' && chosen.trim()) {
          projectInput.value = chosen.trim();
          projectInput.focus();
        }
      } catch {}
    };
  }
  function message(id, text) {
    const p = get(id);
    p.textContent = text;
    p.hidden = !text;
  }
  const memberName = id => members.find(m => m.id === id)?.name || id;
  function actions(goal) {
    const area = node('div', null, 'coordinator-actions');
    const initial = goal.status === 'awaiting_approval';
    const final = goal.status === 'awaiting_acceptance';
    if (!initial && !final && goal.status !== 'needs_attention') return area;
    if (initial || final) {
      const accept = button(
        initial ? '批准计划并执行' : '验收并交付',
        () => void change(goal, initial ? 'approve' : 'accept')
      );
      accept.className = 'coordinator-primary';
      area.append(accept);
    }
    const formKey = goal.id + '/' + goal.revision;
    const editor = details('reject:' + formKey, goal.status === 'needs_attention' ? '补充意见并重新规划' : '退回修改');
    const form = node('form');
    const label = node('label', '修改意见');
    const input = node('textarea');
    input.name = 'note';
    input.required = true;
    input.rows = 2;
    input.maxLength = 2000;
    if (rejectDraft?.key === formKey) input.value = rejectDraft.note;
    input.oninput = () => {
      rejectDraft = {key: formKey, note: input.value};
    };
    label.append(input);
    const submit = node('button', '提交意见');
    submit.type = 'submit';
    form.onsubmit = event => {
      event.preventDefault();
      const note = input.value.trim();
      if (!note) return input.focus();
      void change(goal, 'reject', note);
    };
    form.append(label, submit);
    editor.append(form);
    area.append(editor);
    return area;
  }
  function goalContent(g) {
    const header = node('header', null, 'coordinator-goal-head');
    header.append(node('h3', g.goal), badge(g.status));
    const out = [
      header,
      node(
        'p',
        (g.plan_version ? '计划 v' + g.plan_version : '尚未生成有效计划') +
          ' · 已用 ' +
          number(g.tokens_used) +
          ' / ' +
          number(g.token_budget) +
          ' token' +
          (g.tokens_reserved ? ' · 本轮预留 ' + number(g.tokens_reserved) : ''),
        'coordinator-meta'
      )
    ];
    if (typeof g.project_path === 'string' && g.project_path.trim()) {
      const pill = node('p', null, 'coordinator-project-pill');
      pill.title = g.project_path;
      pill.append(node('span', '绑定项目'), node('code', shortPath(g.project_path)));
      out.push(pill);
      if (g.status === 'awaiting_approval') {
        const warn = node(
          'p',
          '批准后，计划中的项目任务将有权在已授权目录「' +
            shortPath(g.project_path) +
            '」内修改文件并运行测试，请先核对任务图与检查规则。',
          'coordinator-approval-warn'
        );
        warn.title = g.project_path;
        warn.setAttribute('role', 'note');
        out.push(warn);
      }
    }
    if (g.reason) out.push(node('p', g.reason, 'coordinator-reason'));
    if (g.tasks.length) out.push(graph(g.tasks, memberName));
    if (['awaiting_acceptance', 'delivered'].includes(g.status)) {
      const delivery = node('section', null, 'coordinator-delivery');
      const next = new Set(g.tasks.flatMap(t => t.depends_on));
      delivery.append(node('h4', '最终交付物'));
      for (const t of g.tasks.filter(t => !next.has(t.id))) {
        delivery.append(node('strong', t.title), node('pre', display(t.artifact)));
      }
      const link = node('a', '下载交付文件（Markdown）');
      link.href = endpoint + '/' + encodeURIComponent(g.id) + '/delivery';
      link.download = '';
      delivery.append(link);
      out.push(delivery);
    }
    out.push(actions(g));
    if (g.history?.length) {
      const log = details('history', '运行记录（' + g.history.length + '）');
      const events = node('ol');
      for (const ev of g.history) events.append(node('li', stamp(ev.at) + ' · ' + ev.message));
      log.append(events);
      out.push(log);
    }
    if (g.plans?.length) {
      const versions = details('plans', '计划版本记录');
      versions.append(node('pre', display(g.plans)));
      out.push(versions);
    }
    return out;
  }
  function render() {
    const selectedGoal = selected ? goals.find(g => g.id === selected) : goals[0];
    if (!selectedGoal) {
      rendered = '';
      view.replaceChildren();
    }
    const sig = JSON.stringify(goals.map(g => [g.id, g.goal, g.status]));
    if (picker.dataset.signature !== sig) {
      picker.replaceChildren(...goals.map(g => new Option(g.goal + ' · ' + (states[g.status] || g.status), g.id)));
      picker.dataset.signature = sig;
    }
    get('select').hidden = !goals.length;
    empty.hidden = !!selectedGoal;
    empty.textContent =
      selected && !selectedGoal
        ? '没有找到指定目标，请从目标记录中重新选择。'
        : '还没有协作目标。提交后，Coordinator 会先生成计划供你批准。';
    if (!selectedGoal) {
      picker.selectedIndex = -1;
      return;
    }
    const same = selected === selectedGoal.id;
    selected = selectedGoal.id;
    picker.value = selected;
    const signature = JSON.stringify([
      selected,
      selectedGoal.revision,
      selectedGoal.project_path || '',
      members.map(m => [m.id, m.name])
    ]);
    if (signature === rendered) return;
    const opened = new Set(same ? [...view.querySelectorAll('details[open]')].map(d => d.dataset.key) : []);
    view.replaceChildren(...goalContent(selectedGoal));
    for (const box of view.querySelectorAll('details')) if (opened.has(box.dataset.key)) box.open = true;
    rendered = signature;
  }
  const blocked = () => readiness?.ready === false;
  function showWorkspaceHint() {
    if (!workspaceHint) return;
    const text = workspaceRoot ? '已授权工作区根目录：' + shortPath(workspaceRoot) : '';
    if (workspaceHint.textContent !== text) workspaceHint.textContent = text;
    workspaceHint.title = workspaceRoot || '';
    workspaceHint.hidden = !text;
  }
  function showReadiness() {
    const missing = readiness?.missingClis || [];
    const text = [
      blocked() ? (readiness.message || '') + '可点右上角「创建 Agent」添加成员。' : '',
      missing.length ? '未检测到可派单的 ' + missing.join('、') + ' CLI，请检查本机安装路径。' : ''
    ]
      .filter(Boolean)
      .join(' ');
    if (notice.textContent !== text) notice.textContent = text;
    notice.hidden = !text;
    submit.disabled = busy || blocked();
    if (text) submit.setAttribute('aria-describedby', notice.id);
    else submit.removeAttribute('aria-describedby');
  }
  function setBusy(value) {
    busy = value;
    for (const item of [...form.elements, picker, ...view.querySelectorAll('button,textarea')]) item.disabled = value;
    showReadiness();
  }
  // The creation nonce survives a failed response. A successful action always uses the revision that the user saw.
  function apply(g) {
    goals = [g, ...goals.filter(other => other.id !== g.id)];
    render();
  }
  async function change(goal, action, note) {
    if (busy || goal.id !== selected) return;
    setBusy(true);
    readSequence++;
    try {
      const {goal: updated} = await api(endpoint + '/' + encodeURIComponent(goal.id), {
        action,
        plan_version: goal.plan_version,
        revision: goal.revision,
        ...(note ? {note} : {})
      });
      rejectDraft = null;
      message('action-error', '');
      apply(updated);
    } catch (err) {
      message('action-error', err.message);
    } finally {
      setBusy(false);
      void refresh();
    }
  }
  async function refresh() {
    if (loading || busy) return;
    const request = ++readSequence;
    loading = true;
    try {
      const data = await api(endpoint);
      if (request !== readSequence) return;
      goals = data.goals.slice().sort((a, b) => b.created_at - a.created_at);
      members = data.members;
      readiness = data.readiness || null;
      workspaceRoot = typeof data.workspaceRoot === 'string' ? data.workspaceRoot.trim() : '';
      if (!goals.length && !loaded) newGoal.open = true;
      loaded = true;
      render();
      showWorkspaceHint();
      showReadiness();
      message('sync-error', '');
    } catch (err) {
      if (request === readSequence) {
        if (!loaded) empty.hidden = true;
        message('sync-error', '无法读取目标 · ' + err.message);
      }
    } finally {
      loading = false;
    }
  }
  picker.onchange = () => {
    selected = picker.value;
    rendered = '';
    rejectDraft = null;
    view.replaceChildren();
    message('action-error', '');
    render();
  };
  form.onsubmit = async e => {
    e.preventDefault();
    const goal = form.elements.goal.value.trim(),
      token_budget = Number(form.elements.token_budget.value),
      project_path = form.elements.project_path?.value.trim() || '';
    if (busy || blocked() || !goal || !form.reportValidity()) return;
    const signature = JSON.stringify([goal, token_budget, project_path]);
    if (createDraft?.signature !== signature) createDraft = {signature, request_id: crypto.randomUUID()};
    setBusy(true);
    readSequence++;
    try {
      const data = await api(endpoint, {
        goal,
        token_budget,
        request_id: createDraft.request_id,
        ...(project_path ? {project_path} : {})
      });
      selected = data.goal.id;
      createDraft = null;
      rejectDraft = null;
      view.replaceChildren();
      rendered = '';
      form.elements.goal.value = '';
      form.elements.token_budget.value = String(WORKFLOW_TEMPLATES[0].token_budget);
      if (form.elements.project_path) form.elements.project_path.value = '';
      selectedTemplate = WORKFLOW_TEMPLATES[0].id;
      syncTemplateState(null);
      newGoal.open = false;
      message('action-error', '');
      apply(data.goal);
    } catch (err) {
      message('action-error', err.message);
    } finally {
      setBusy(false);
      void refresh();
    }
  };
  return {refresh};
}
