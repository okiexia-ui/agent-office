const roles = [
  ['researcher', '选题与来源', /kimi/i],
  ['writer', '编排成稿', /日报|编辑|writer/i],
  ['reviewer', '独立审核', /chatgpt|审校|review/i],
  ['dispatcher', '调度与投递', /hermes/i]
];
const phases = {
  researching: '选题中',
  drafting: '编排中',
  reviewing: '待审核',
  ready_to_deliver: '待投递',
  failed: '失败',
  delivered: '已送达'
};
const stages = {research: '选题', draft: '编排', review: '审核', delivery: '投递'};
const time = ms =>
  new Date(ms).toLocaleString('zh-CN', {month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'});
function inputTime(date) {
  return new Date(date - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}
function el(tag, value) {
  const node = document.createElement(tag);
  if (value !== undefined) node.textContent = value;
  return node;
}
function section(label) {
  const details = el('details');
  details.append(el('summary', label));
  return details;
}
export function createBriefingPanel({api, agents}) {
  const get = id => document.getElementById(id);
  const form = get('briefing-form'),
    list = get('briefing-list'),
    add = get('new-briefing'),
    error = get('briefing-error');
  const panel = get('panel-briefings');
  if (panel && !panel.querySelector('.briefing-capability-note')) {
    const note = el(
      'p',
      '能力边界：选题检索、原文核对与渠道投递需由具备对应工具的 MCP 成员执行；本机与 API 模型成员负责编排成稿与初审。'
    );
    note.className = 'briefing-capability-note';
    note.setAttribute('role', 'note');
    panel.querySelector('.briefing-head')?.after(note);
  }
  let pending,
    previous,
    displayedRevision,
    nextDeadline = Infinity,
    submitting = false,
    createKey,
    lastForm;
  function showError(message = '') {
    error.hidden = !message;
    error.textContent = message;
  }
  function roleName(id) {
    return agents().find(a => a.id === id)?.name || id;
  }
  function card(b) {
    const article = el('article');
    article.className = 'briefing-card';
    const head = el('header');
    head.append(el('h3', b.date + ' 晨报'), el('strong', phases[b.status] || b.status));
    article.append(
      head,
      el('p', '投递截止 ' + time(b.deadline)),
      el('p', roles.map(([key, title]) => title + ' · ' + roleName(b.roles[key])).join('　'))
    );
    if (b.failure) {
      article.append(el('p', stages[b.failure.stage] + '失败 · ' + b.failure.reason));
      const executor = el('select');
      executor.setAttribute('aria-label', '重试执行成员');
      for (const a of agents()) executor.add(new Option(a.name, a.id));
      executor.value = b.failure.agentId;
      const retry = el('button', '重新分派' + stages[b.failure.stage]);
      let retryKey, retryAssignee;
      retry.type = 'button';
      retry.onclick = async () => {
        retry.disabled = true;
        try {
          if (retryAssignee !== executor.value || !retryKey) {
            retryAssignee = executor.value;
            retryKey = crypto.randomUUID();
          }
          await api('/api/briefings', {
            action: 'retry',
            date: b.date,
            task_id: b.taskId,
            assignee: retryAssignee,
            request_id: retryKey
          });
          showError();
          await refresh(true);
        } catch (err) {
          showError(err.message);
        } finally {
          retry.disabled = false;
        }
      };
      article.append(executor, retry);
    }
    if (b.approvedVersion) article.append(el('p', '审核通过 · 第 ' + b.approvedVersion + ' 版'));
    if (b.receipt) article.append(el('p', '投递回执 · ' + b.receipt + ' · ' + time(b.deliveredAt)));
    const record = section('来源、稿件与执行记录');
    record.dataset.date = b.date;
    for (const s of b.sources) {
      const p = el('p', '来源 · ');
      try {
        const url = new URL(s.url);
        if (!['https:', 'http:'].includes(url.protocol)) throw Error();
        const link = el('a', s.title);
        link.href = url.href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        p.append(link);
      } catch {
        p.append(s.title);
      }
      record.append(p);
    }
    for (const d of b.drafts) {
      const revision = section('第 ' + d.version + ' 版 · ' + roleName(d.authorId) + ' · ' + time(d.at));
      revision.dataset.date = b.date + '/' + d.version;
      revision.append(el('pre', d.content));
      record.append(revision);
    }
    for (const r of b.reviews)
      record.append(
        el(
          'p',
          '第 ' +
            r.version +
            ' 版 · ' +
            roleName(r.reviewerId) +
            ' · ' +
            (['approved', 'approve'].includes(r.decision) ? '通过' : '退回') +
            (r.note ? ' · ' + r.note : '')
        )
      );
    for (const a of b.attempts)
      record.append(
        el(
          'p',
          time(a.at) +
            ' · ' +
            roleName(a.agentId) +
            ' · ' +
            stages[a.stage] +
            (a.status === 'failed' ? '失败 · ' + a.reason : '完成')
        )
      );
    if (record.childElementCount === 1) record.append(el('p', '等待选题成员提交来源。'));
    article.append(record);
    return article;
  }
  async function refresh(force = false, officeRevision) {
    if (
      !force &&
      officeRevision != null &&
      officeRevision === displayedRevision &&
      Date.now() < nextDeadline &&
      !error.dataset.connection
    )
      return;
    if (pending) {
      await pending;
      if (!force) return;
    }
    pending = (async () => {
      try {
        const started = Date.now();
        const {briefings, metrics, revision} = await api('/api/briefings');
        displayedRevision = revision;
        nextDeadline = briefings.reduce(
          (next, b) => (b.deadline > started ? Math.min(next, b.deadline) : next),
          Infinity
        );
        const signature = JSON.stringify([briefings, agents().map(a => [a.id, a.name])]);
        get('briefing-rate').textContent =
          '按时送达率 ' + (metrics.rate == null ? '—' : Math.round(100 * metrics.rate) + '%');
        get('briefing-counts').textContent =
          '已到截止时间 ' + metrics.due + ' 期，其中 ' + metrics.onTime + ' 期按时取得回执';
        if (previous !== signature) {
          const expanded = new Set(Array.from(list.querySelectorAll('details[open]'), d => d.dataset.date));
          list.replaceChildren(...briefings.map(card));
          if (!briefings.length) list.append(el('p', '还没有已排期的晨报。'));
          for (const d of list.querySelectorAll('details')) d.open = expanded.has(d.dataset.date);
          previous = signature;
        }
        if (error.dataset.connection) {
          delete error.dataset.connection;
          showError();
        }
      } catch (err) {
        error.dataset.connection = '1';
        showError('晨报暂时无法同步，请确认办公室已升级到 2.13 或更新版本。' + err.message);
      }
    })().finally(() => {
      pending = null;
    });
    return pending;
  }
  form.elements.date.onchange = () => {
    if (form.elements.date.value && form.elements.deadline.value)
      form.elements.deadline.value = form.elements.date.value + form.elements.deadline.value.slice(10);
  };
  add.onclick = () => {
    showError();
    const next = new Date();
    next.setHours(8, 0, 0, 0);
    if (+next <= Date.now()) next.setDate(next.getDate() + 1);
    form.elements.deadline.value = inputTime(next);
    form.elements.date.value = inputTime(next).slice(0, 10);
    get('briefing-roles').replaceChildren(
      ...roles.map(([key, title, preferred]) => {
        const label = el('label', title),
          select = el('select');
        select.name = key;
        select.required = true;
        select.add(new Option('选择成员', ''));
        for (const a of agents()) select.add(new Option(a.name, a.id));
        select.value = agents().find(a => preferred.test(a.id + ' ' + a.name))?.id || '';
        label.append(select);
        return label;
      })
    );
    lastForm = null;
    form.hidden = false;
    add.hidden = true;
    form.elements.date.focus();
  };
  const close = () => {
    form.hidden = true;
    add.hidden = false;
  };
  get('cancel-briefing').onclick = close;
  form.onsubmit = async event => {
    event.preventDefault();
    if (submitting) return;
    const fields = Object.fromEntries(new FormData(form)),
      roleMap = Object.fromEntries(roles.map(([k]) => [k, fields[k]]));
    const payload = {
      action: 'create',
      date: fields.date,
      deadline: new Date(fields.deadline).getTime(),
      roles: roleMap
    };
    if (roleMap.writer === roleMap.reviewer) {
      showError('请选择另一位成员独立审核稿件。');
      return;
    }
    if (lastForm !== JSON.stringify(payload)) {
      lastForm = JSON.stringify(payload);
      createKey = crypto.randomUUID();
    }
    submitting = true;
    form.querySelector('[type="submit"]').disabled = true;
    try {
      await api('/api/briefings', {...payload, request_id: createKey});
      close();
      showError();
      await refresh(true);
    } catch (err) {
      showError(err.message);
    } finally {
      submitting = false;
      form.querySelector('[type="submit"]').disabled = false;
    }
  };
  return {refresh};
}
