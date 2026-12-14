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

function quotaCard(p) {
  const card = el('article'),
    q = p.quota,
    t = p.today;
  card.append(el('h3', p.name), el('small', p.source));
  for (const w of q.windows || []) {
    const bar = el('progress');
    bar.max = 100;
    bar.value = w.usedPercent;
    bar.setAttribute('aria-label', p.name + ' ' + w.label + ' 已用');
    card.append(el('p', w.label + ' · 已用 ' + amount(w.usedPercent) + '%'), bar);
    if (w.resetAt) card.append(el('small', date(w.resetAt) + ' 重置'));
  }
  if (q.note) card.append(el('p', q.note, 'trace-note'));
  card.append(
    el('small', (q.asOf ? (q.stale ? '上次成功 ' : '读数时间 ') : '查询时间 ') + date(q.asOf || q.checkedAt))
  );
  card.append(el('p', '今日 Token · ' + (t.total == null ? '暂无读数' : amount(t.total)), 'trace-tokens'));
  if (t.note) card.append(el('small', t.note));
  if (t.stale) card.append(el('small', '上次成功 ' + date(t.asOf)));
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
  let edited = false;
  function renderSlots(data) {
    byId('trace-slots').hidden = false;
    byId('trace-slot-count').textContent =
      '执行中 ' +
      data.running +
      ' / ' +
      data.settings.slots +
      '（重型编程 ' +
      data.coding +
      ' / ' +
      data.settings.codingSlots +
      '） · 排队 ' +
      data.queued +
      ' · 暂缓 ' +
      data.held +
      ' · 待确认 ' +
      data.confirmation;
    const labels = {running: '执行中', queued: '排队', held: '暂缓', confirmation: '待确认'};
    byId('trace-slot-holds').replaceChildren(
      ...data.tasks.map(t => el('li', t.title + ' · ' + labels[t.state] + ' · 额度' + t.quota))
    );
    if (!edited) for (const [key, value] of Object.entries(data.settings)) slotSettings.elements[key].value = value;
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
    const title = el('h4', row.title);
    const meta = el(
      'small',
      [kinds[row.kind], statuses[row.status] || row.status, date(row.updatedAt)].filter(Boolean).join(' · ')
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
      current.append(
        el('small', '第 ' + (frame + 1) + ' / ' + steps.length + ' 步'),
        el('strong', s.label),
        el('span', route),
        el('small', [statuses[s.status] || s.status, date(s.at)].filter(Boolean).join(' · '))
      );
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
    detail.replaceChildren(title, meta, current, controls, links);
  }
  function renderTrace(data) {
    const changed = JSON.stringify(data.rows) !== JSON.stringify(rows);
    rows = data.rows;
    note.textContent = [...(data.notes || []), ...(!rows.length ? ['暂无执行链路。'] : [])].join(' ');
    byId('trace-select-label').hidden = !rows.length;
    if (!changed && picker.options.length === rows.length) return;
    if (wanted && rows.some(r => r.id === wanted)) {
      selected = wanted;
      wanted = '';
      frame = 0;
    }
    if (!rows.some(r => r.id === selected)) {
      selected = rows[0]?.id || '';
      frame = 0;
      stopPlayback();
    }
    picker.replaceChildren(...rows.map(r => new Option(kinds[r.kind] + ' · ' + r.title, r.id)));
    picker.value = selected;
    renderSteps();
  }
  picker.onchange = () => {
    selected = picker.value;
    frame = 0;
    stopPlayback();
    renderSteps();
  };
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
      void Promise.all([
        load('scheduler', renderSlots, () => {
          byId('trace-slots').hidden = true;
        }),
        load('trace' + (wanted ? '?task=' + encodeURIComponent(wanted.slice('task-'.length)) : ''), renderTrace, () => {
          note.textContent = '暂时无法读取执行链路。';
        }),
        load(
          'quota',
          d => quotas.replaceChildren(...d.providers.map(quotaCard)),
          () => {
            quotas.replaceChildren(el('p', '暂时无法读取额度。'));
          }
        )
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
    if (typeof rowId === 'string' && rowId) {
      wanted = rowId;
      if (rows.some(r => r.id === rowId)) {
        selected = rowId;
        wanted = '';
        frame = 0;
      }
    }
    if (dialog.open) return renderSteps();
    dialog.showModal();
    if (!quotas.children.length) quotas.append(el('p', '正在查询本机额度…'));
    if (!rows.length) note.textContent = '正在读取执行链路…';
    renderSteps();
    void refresh();
  };
}
