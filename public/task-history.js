// Task history: searches live and archived tasks (GET /api/local/tasks) under the task list.
// Finished tasks leave the 200-card board for the archive; here they can still be found, opened
// (「查看成果」) and replayed in 链路与额度.
const STATUS = {
  queued: '待领取',
  active: '执行中',
  paused: '已暂停',
  reviewing: '待验收',
  blocked: '已阻塞',
  done: '已完成',
  failed: '已失败',
  cancelled: '已取消'
};
const SOURCE = {private_chat: '私聊', board: '看板', coordinator: 'Coordinator', coding: '团队编程'};

function el(tag, {ariaLabel, ...props} = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  if (ariaLabel) node.setAttribute('aria-label', ariaLabel);
  node.append(...children.filter(child => child != null && child !== false));
  return node;
}
function select(name, label, options) {
  return el(
    'select',
    {name, ariaLabel: label},
    el('option', {value: '', textContent: label}),
    ...Object.entries(options).map(([value, text]) => el('option', {value, textContent: text}))
  );
}
const day = ms => (ms ? new Date(ms).toLocaleDateString('zh-CN', {month: 'long', day: 'numeric'}) : '');

export function mountTaskHistory(root, {openTrace, members = () => []} = {}) {
  if (!root) return;
  const form = el('form', {className: 'task-history-form', role: 'search'});
  const q = el('input', {
    type: 'search',
    name: 'q',
    placeholder: '搜索任务标题、目标或成果…',
    ariaLabel: '搜索任务（含已归档）'
  });
  const member = select('member', '全部成员', {});
  const from = el('input', {type: 'date', name: 'from', ariaLabel: '开始日期'});
  const to = el('input', {type: 'date', name: 'to', ariaLabel: '结束日期'});
  form.append(
    q,
    select('status', '全部状态', STATUS),
    select('source', '全部来源', SOURCE),
    member,
    el('label', {className: 'task-history-date'}, '从', from),
    el('label', {className: 'task-history-date'}, '到', to)
  );
  const summary = el('p', {className: 'task-history-summary', role: 'status'});
  const list = el('div', {className: 'task-history-list'});
  const more = el('button', {type: 'button', className: 'task-history-more', textContent: '加载更多', hidden: true});
  root.append(
    el('h3', {id: 'task-history-title', textContent: '任务历史与检索'}),
    el('p', {
      className: 'task-history-hint',
      textContent: '已结束的任务会在看板满 200 项时移入归档，这里可以继续查找和回放。'
    }),
    form,
    summary,
    list,
    more
  );
  root.hidden = false;

  let nextCursor = null,
    items = [],
    total = 0,
    controller,
    timer;
  function params(cursor) {
    const query = new URLSearchParams();
    for (const [key, value] of new FormData(form)) if (value) query.set(key, String(value));
    query.set('limit', '30');
    if (cursor) query.set('cursor', cursor);
    return query;
  }
  function card(t) {
    const actions = el('div', {className: 'task-history-actions'});
    const visual = t.links?.visuals?.at(-1);
    if (visual)
      actions.append(el('a', {href: '/?' + new URLSearchParams({visual: visual.id}), textContent: '查看成果'}));
    if (openTrace)
      actions.append(el('button', {type: 'button', textContent: '回放', onclick: () => openTrace('task-' + t.id)}));
    return el(
      'article',
      {className: 'task-history-item is-' + t.status},
      el(
        'div',
        {className: 'task-item-top'},
        el('span', {className: 'task-stage', textContent: STATUS[t.status] || t.status}),
        el('span', {textContent: SOURCE[t.source] || t.source}),
        t.archived && el('span', {className: 'task-history-archived', textContent: '已归档'}),
        el('time', {textContent: day(t.updatedAt)})
      ),
      el('h4', {textContent: t.title || '未命名任务'}),
      t.goal && el('p', {textContent: t.goal}),
      t.outputs && el('blockquote', {className: 'task-result', textContent: t.outputs}),
      el(
        'div',
        {className: 'task-item-bottom'},
        el('span', {className: 'task-owner', textContent: t.ownerName || t.owner || ''}),
        el('code', {textContent: t.id}),
        actions
      )
    );
  }
  async function load(cursor = null) {
    controller?.abort();
    const active = (controller = new AbortController());
    more.disabled = true;
    try {
      const res = await fetch('/api/local/tasks?' + params(cursor), {signal: active.signal, cache: 'no-store'});
      const data = await res.json().catch(() => ({}));
      if (active.signal.aborted) return;
      if (!res.ok) throw Error(data.error || '任务检索暂时不可用。');
      const known = new Set(cursor ? items.map(i => i.id) : []);
      const batch = data.items.filter(i => !known.has(i.id));
      items = cursor ? [...items, ...batch] : batch;
      nextCursor = data.nextCursor;
      total = data.total;
      summary.textContent =
        '共 ' +
        total +
        ' 项' +
        (data.archivedCount ? '（看板 ' + data.liveCount + ' 项，归档 ' + data.archivedCount + ' 项）' : '');
      if (!cursor) list.replaceChildren();
      if (!items.length) list.append(el('p', {className: 'v3-empty', textContent: '没有找到匹配的任务。'}));
      else list.append(...batch.map(card));
      more.hidden = !nextCursor;
    } catch (error) {
      if (active.signal.aborted || error.name === 'AbortError') return;
      summary.textContent = error.message;
    } finally {
      if (controller === active) more.disabled = false;
    }
  }
  function refreshMembers() {
    const value = member.value;
    member.replaceChildren(
      el('option', {value: '', textContent: '全部成员'}),
      ...members().map(a => el('option', {value: a.id, textContent: a.name || a.id}))
    );
    member.value = value;
  }
  form.onsubmit = event => {
    event.preventDefault();
    clearTimeout(timer);
    void load();
  };
  form.oninput = () => {
    clearTimeout(timer);
    controller?.abort();
    more.hidden = true;
    timer = setTimeout(load, 250);
  };
  member.onfocus = refreshMembers;
  more.onclick = () => load(nextCursor);
  refreshMembers();
  void load();
}
