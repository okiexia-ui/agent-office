const date = ms =>
  ms
    ? new Date(ms).toLocaleString('zh-CN', {month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit'})
    : '';
const amount = n => n.toLocaleString('zh-CN', {maximumFractionDigits: 1});
const statuses = {
  started: '进行中',
  running: '执行中',
  active: '进行中',
  completed: '已完成',
  succeeded: '已通过',
  done: '已完成',
  delivered: '已交付',
  failed: '失败',
  paused: '已暂停',
  stopped: '已停止',
  planning: '规划中',
  replanning: '重新规划',
  queued: '待领取',
  pending: '待执行',
  awaiting_approval: '待批准',
  awaiting_acceptance: '待验收',
  reviewing: '审核中',
  needs_attention: '待处理',
  blocked: '已阻塞'
};
const kinds = {goal: '协作目标', task: '看板任务', coding: '团队编程', handoff: '群聊接力'};
const names = {claude: 'Claude', codex: 'Codex', agy: 'Antigravity'};
function el(tag, text, cls) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

const slotLabels = {running: '执行中', queued: '排队', held: '暂缓', confirmation: '待确认'};
const priority = {confirmation: 0, held: 1, running: 2, queued: 3};
function quotaCard(p) {
  const card = el('article'),
    q = p.quota,
    t = p.today;
  const heading = el('div', null, 'trace-provider');
  const [first, ...windows] = q.windows || [];
  heading.append(el('h4', p.name), el('span', first ? '已用 ' + amount(first.usedPercent) + '%' : '暂无读数'));
  card.append(heading);
  function meter(w) {
    const bar = el('progress');
    bar.max = 100;
    bar.value = w.usedPercent;
    bar.setAttribute('aria-label', p.name + ' ' + w.label + ' 已用');
    return bar;
  }
  if (first) card.append(meter(first));
  const tokens = el('p', '今日 Token · ' + (t.total == null ? '暂无读数' : amount(t.total)), 'trace-tokens');
  card.append(tokens);
  const reading = (q.asOf ? (q.stale ? '上次成功 ' : '读数时间 ') : '查询时间 ') + date(q.asOf || q.checkedAt);
  if (q.stale || q.note || !first) {
    const warning = el('div', null, 'trace-warning');
    if (q.note) warning.append(el('small', q.note));
    if (q.asOf || q.checkedAt) warning.append(el('small', reading));
    if (warning.childNodes.length) card.append(warning);
  }
  if (t.stale) card.append(el('small', 'Token 上次成功 ' + date(t.asOf), 'trace-warning'));
  const more = el('details');
  more.dataset.provider = p.id;
  const caption = first ? first.label + (first.resetAt ? ' · ' + date(first.resetAt) + ' 重置' : '') : '数据来源';
  more.append(el('summary', caption), el('small', p.source));
  if (first && !q.stale && !q.note) more.append(el('small', reading));
  for (const w of windows) {
    more.append(el('p', w.label + ' · 已用 ' + amount(w.usedPercent) + '%'), meter(w));
    if (w.resetAt) more.append(el('small', date(w.resetAt) + ' 重置'));
  }
  if (t.note) more.append(el('small', t.note));
  card.append(more);
  return card;
}

export function mountTraceView() {
  const byId = id => document.getElementById(id);
  const dialog = byId('trace-view'),
    picker = byId('trace-select');
  const detail = byId('trace-detail'),
    note = byId('trace-note'),
    quotas = byId('trace-quota');
  const slotSettings = byId('trace-slot-settings');
  const management = byId('trace-management'),
    attention = byId('trace-attention');
  let edited = false,
    slotSignature,
    quotaSignature,
    urgent = '',
    manual = false;
  function renderQuotas(data) {
    const signature = JSON.stringify(data.providers);
    if (signature === quotaSignature) return;
    quotaSignature = signature;
    const expanded = new Set([...quotas.querySelectorAll('details[open]')].map(d => d.dataset.provider));
    const focused = document.activeElement.closest('details[data-provider]')?.dataset.provider;
    quotas.replaceChildren(...data.providers.map(quotaCard));
    for (const d of quotas.querySelectorAll('details')) {
      d.open = expanded.has(d.dataset.provider);
      if (d.dataset.provider === focused) d.querySelector('summary').focus({preventScroll: true});
    }
  }
  function slotItem(t, important = false) {
    const item = el(important ? 'div' : 'li', null, 'trace-job');
    const description = el('div');
    description.append(el('strong', slotLabels[t.state] + ' · ' + (t.title || '任务')));
    const reason =
      t.reason ||
      (t.state === 'confirmation' ? '请先核对成果和执行记录。' : t.quota === '额度用尽' ? t.quota : '额度' + t.quota);
    description.append(el('small', reason));
    item.append(description);
    if (t.traceId) {
      const button = el('button', important ? '查看执行步骤' : '查看链路');
      button.type = 'button';
      button.dataset.trace = t.traceId;
      button.onclick = () => selectRow(t.traceId, true);
      item.append(button);
    }
    return item;
  }
  function renderSlots(data) {
    byId('trace-slots').hidden = management.hidden = false;
    if (!edited) for (const [key, value] of Object.entries(data.settings)) slotSettings.elements[key].value = value;
    const signature = JSON.stringify(data);
    if (signature === slotSignature) return;
    slotSignature = signature;
    const running =
      '执行中 ' +
      data.running +
      ' / ' +
      data.settings.slots +
      '（重型编程 ' +
      data.coding +
      ' / ' +
      data.settings.codingSlots +
      '）';
    byId('trace-slot-count').replaceChildren(
      ...[
        running,
        '排队 ' + data.queued,
        ...(data.held ? ['暂缓 ' + data.held] : []),
        '待确认 ' + data.confirmation
      ].map(label => el('span', label))
    );
    const jobs = [...data.tasks].sort((a, b) => priority[a.state] - priority[b.state]);
    const first = jobs.find(t => t.state === 'confirmation' || t.state === 'held');
    const focus = document.activeElement;
    const list = byId('trace-slot-holds');
    const scope = attention.contains(focus) ? attention : list.contains(focus) ? list : null;
    attention.hidden = !first;
    attention.replaceChildren(...(first ? [slotItem(first, true)] : []));
    byId('trace-queue-label').textContent = '全部任务（' + jobs.length + '）';
    list.replaceChildren(...(jobs.length ? jobs.map(t => slotItem(t)) : [el('li', '当前没有在执行或等候的任务。')]));
    if (scope)
      [...scope.querySelectorAll('button')]
        .find(b => b.dataset.trace === focus.dataset.trace)
        ?.focus({preventScroll: true});
    urgent = first?.traceId || '';
    selectUrgent();
  }
  slotSettings.oninput = () => {
    edited = true;
  };
  slotSettings.onsubmit = async event => {
    event.preventDefault();
    const note = byId('trace-slot-note');
    const {slots, codingSlots} = slotSettings.elements;
    try {
      const res = await fetch('/api/local/scheduler', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({slots: slots.valueAsNumber, codingSlots: codingSlots.valueAsNumber})
      });
      const data = await res.json();
      if (!res.ok) throw Error(data.error);
      edited = false;
      renderSlots(data);
      note.textContent = '已保存';
    } catch (error) {
      note.textContent = error.message || '无法保存执行位设置。';
    }
  };
  let rows = [],
    wanted = '',
    jump = false,
    selected = '',
    frame = 0,
    playback,
    timer,
    live;
  function stopPlayback() {
    clearInterval(playback);
    playback = null;
  }
  function renderSteps() {
    const row = rows.find(r => r.id === selected);
    if (!row) return detail.replaceChildren();
    const steps = row.steps || [];
    frame = Math.max(0, Math.min(frame, steps.length - 1));
    const controls = el('div', null, 'trace-controls'),
      links = el('div', null, 'trace-links');
    const focused = detail.contains(document.activeElement) ? document.activeElement : null;
    const meta = el(
      'small',
      [
        row.archived ? '已归档' : '',
        steps[frame]?.status === row.status ? '' : statuses[row.status] || row.status,
        steps[frame]?.at === row.updatedAt ? '' : date(row.updatedAt)
      ]
        .filter(Boolean)
        .join(' · ')
    );
    function button(text, action, disabled = false) {
      const b = el('button', text);
      b.type = 'button';
      b.disabled = disabled;
      b.onclick = action;
      controls.append(b);
      return b;
    }
    function move(delta) {
      manual = true;
      stopPlayback();
      frame += delta;
      renderSteps();
    }
    const prev = button(
      '上一步',
      () => {
        move(-1);
        detail.querySelector('[data-previous]')?.focus();
      },
      frame === 0
    );
    prev.dataset.previous = '';
    const play = button(
      playback ? '暂停' : '回放',
      () => {
        manual = true;
        if (playback) stopPlayback();
        else {
          frame = 0;
          playback = setInterval(() => {
            if (++frame >= steps.length - 1) stopPlayback();
            renderSteps();
          }, 1500);
        }
        renderSteps();
        detail.querySelector('[data-play]')?.focus();
      },
      steps.length < 2
    );
    play.dataset.play = '';
    const next = button(
      '下一步',
      () => {
        move(1);
        detail.querySelector('[data-next]')?.focus();
      },
      frame >= steps.length - 1
    );
    next.dataset.next = '';
    const s = steps[frame];
    const current = el('div', null, 'trace-step');
    if (s) {
      const route = [...s.from, s.to]
        .filter(Boolean)
        .map(n => (Object.hasOwn(names, n) ? names[n] : n))
        .join(' → ');
      const line = el('div', null, 'trace-step-meta');
      line.append(
        el('small', '第 ' + (frame + 1) + ' / ' + steps.length + ' 步'),
        el('small', [statuses[s.status] || s.status, date(s.at)].filter(Boolean).join(' · '))
      );
      current.append(line, el('strong', s.label));
      if (route) current.append(el('span', route));
    } else current.append(el('p', '尚未记录执行步骤。'));
    function link(text, href) {
      const a = el('a', text);
      a.href = href;
      links.append(a);
    }
    if (row.sessionId) link('查看代码', '/?' + new URLSearchParams({task: row.sessionId, turn: row.turnId}));
    if (row.visualId) link('查看成果', '/?' + new URLSearchParams({visual: row.visualId}));
    else if (row.deliveryId)
      link('查看成果', '/api/coordinator/goals/' + encodeURIComponent(row.deliveryId) + '/delivery');
    if (row.kind === 'goal' && row.id.startsWith('goal-'))
      link('查看目标', '/?' + new URLSearchParams({coordinator: row.id.slice(5)}));
    const footer = el('div', null, 'trace-footer');
    footer.append(controls, links);
    if (meta.textContent) footer.append(meta);
    detail.replaceChildren(current, footer);
    if (focused && focused !== detail) {
      const equivalent = [...detail.querySelectorAll('button,a')].find(
        n => n.textContent === focused.textContent || (n.hasAttribute('data-play') && focused.hasAttribute('data-play'))
      );
      if (equivalent && !equivalent.disabled) equivalent.focus({preventScroll: true});
    }
  }
  function latestStep(row) {
    const steps = row.steps || [];
    const fault = steps.findLastIndex(s => ['blocked', 'needs_attention', 'failed', 'paused'].includes(s.status));
    return fault < 0 ? Math.max(0, steps.length - 1) : fault;
  }
  function selectUrgent() {
    if (manual || wanted || playback || !urgent || selected === urgent) return;
    const row = rows.find(r => r.id === urgent);
    if (!row) return;
    picker.value = selected = row.id;
    frame = latestStep(row);
    renderSteps();
  }
  function selectRow(id, showLatest = false) {
    stopPlayback();
    manual = true;
    const row = rows.find(r => r.id === id);
    if (!row) {
      wanted = id;
      jump = showLatest;
      note.textContent = '正在查找这条执行记录…';
      stop();
      refresh();
      return;
    }
    wanted = '';
    picker.value = selected = id;
    frame = showLatest ? latestStep(row) : 0;
    renderSteps();
    if (showLatest) detail.focus();
  }
  function renderTrace(data) {
    const previous = rows.find(r => r.id === selected);
    const changed = JSON.stringify(data.rows) !== JSON.stringify(rows);
    rows = data.rows;
    const messages = [...(data.notes || [])];
    if (!rows.length) messages.push('暂无执行链路。');
    const missing = wanted && !rows.some(r => r.id === wanted);
    if (missing) messages.push('没有找到指定的执行记录，请稍后重试。');
    note.textContent = messages.join(' ');
    byId('trace-select-label').hidden = !rows.length;
    if (changed || picker.options.length !== rows.length)
      picker.replaceChildren(...rows.map(r => new Option(kinds[r.kind] + ' · ' + r.title, r.id)));
    if (wanted) {
      if (!missing) return selectRow(wanted, jump);
      selected = picker.value = '';
      stopPlayback();
      return renderSteps();
    }
    if (!rows.some(r => r.id === selected)) {
      selected = rows[0]?.id || '';
      frame = 0;
      stopPlayback();
    }
    const row = rows.find(r => r.id === selected);
    if (!manual && !playback && selected === urgent && row) frame = latestStep(row);
    picker.value = selected;
    if (JSON.stringify(previous) !== JSON.stringify(row) || !detail.children.length) renderSteps();
    selectUrgent();
  }
  picker.onchange = () => selectRow(picker.value);
  function stop() {
    clearTimeout(timer);
    stopPlayback();
    live?.abort();
    live = null;
  }
  function refresh() {
    if (document.hidden || !dialog.open || live) return;
    const controller = new AbortController();
    live = controller;
    const pending = new Set();
    async function load(path, show, fail) {
      if (pending.has(path)) return;
      pending.add(path);
      try {
        const res = await fetch('/api/local/' + path, {signal: controller.signal, cache: 'no-store'});
        if (!res.ok) throw Error();
        const data = await res.json();
        if (!controller.signal.aborted) show(data);
      } catch {
        if (!controller.signal.aborted) fail();
      } finally {
        pending.delete(path);
      }
    }
    function poll() {
      if (!dialog.open || document.hidden || controller.signal.aborted) return;
      const target = wanted || selected;
      void Promise.all([
        load('scheduler', renderSlots, () => {
          byId('trace-slots').hidden = management.hidden = true;
          slotSignature = undefined;
          urgent = '';
        }),
        load(
          'trace' + (target.startsWith('task-') ? '?task=' + encodeURIComponent(target.slice('task-'.length)) : ''),
          renderTrace,
          () => {
            note.textContent = '暂时无法读取执行链路。';
          }
        ),
        load('quota', renderQuotas, () => {
          quotaSignature = undefined;
          quotas.replaceChildren(el('p', '暂时无法读取额度。'));
        })
      ]);
      timer = setTimeout(poll, 15000);
    }
    poll();
  }
  dialog.addEventListener('close', stop);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stop();
    } else if (dialog.open) {
      renderSteps();
      void refresh();
    }
  });
  // `rowId` (for example task-<id> from the task history) opens with that row selected.
  return rowId => {
    if (dialog.open) {
      if (rowId) selectRow(rowId);
      return;
    }
    wanted = typeof rowId === 'string' ? rowId : '';
    jump = false;
    manual = Boolean(wanted);
    selected = '';
    frame = 0;
    dialog.showModal();
    dialog.scrollTop = 0;
    if (wanted && rows.some(r => r.id === wanted)) selectRow(wanted);
    else if (!wanted) {
      selected = picker.value = rows[0]?.id || '';
      selectUrgent();
    } else picker.value = '';
    if (!quotas.children.length) quotas.append(el('p', '正在查询本机额度…'));
    if (!rows.length) note.textContent = '正在读取执行链路…';
    renderSteps();
    void refresh();
  };
}
