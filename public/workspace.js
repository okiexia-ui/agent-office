import {MODELS, TASK_STAGES, taskFinished, validState} from './data.js';
import {resultsForMessage, highlightedMessage} from './collaboration-view.js';
import {mentionedAgents} from './channel.js';
import {codingActivity, codingEngine, sceneRoster} from './coding-activity.js';
import {escapeHTML as esc, VISUAL_KINDS, visualBody, isolatedDocument, visualDownload} from './visual-renderer.js';
import {createBriefingPanel} from './briefings.js';
import {createMemberPanel} from './member-panel.js';
import {onLoopback, readLocalConfig} from './local-mode.js';
import {showLegacyServiceNotice} from './legacy-service-notice.js';
import {readPiSetup} from './pi-model-setup.js';
import {connectLocalEvents, createStreamStore, syncStreamingMessages} from './message-stream.js';
import {
  addTask,
  assigneeOptions,
  changeTask,
  memberTaskSummary,
  memberWork,
  openTask,
  taskCards,
  taskFilters,
  withCodingTasks
} from './task-board.js';
const $ = selector => document.querySelector(selector);
const localConfig = await readLocalConfig();
const localMode = localConfig?.mode;
if (localMode === 'local') {
  showLegacyServiceNotice(localConfig.legacyServices);
  if (localConfig.intakePause) {
    const warning = document.createElement('p');
    warning.className = 'legacy-services-notice';
    warning.setAttribute('role', 'alert');
    warning.textContent = '私聊接单已暂停。' + localConfig.intakePause + '。请确认旧服务已停用，再重启 Agent Office。';
    $('#legacy-services-notice').before(warning);
  }
}
if (localMode === 'local') {
  const trigger = $('#open-trace');
  trigger.hidden = false;
  let open;
  const openTrace = async rowId => {
    try {
      open ??= import('./trace-view.js').then(m => m.mountTraceView());
      (await open)(rowId);
    } catch {
      open = null;
      toast('无法打开链路与额度，请刷新后重试。');
    }
  };
  trigger.onclick = () => openTrace();
  // Live and archived tasks, searched through /api/local/tasks under the task list.
  import('./task-history.js')
    .then(m => m.mountTaskHistory($('#task-history'), {openTrace, members: () => state.agents}))
    .catch(() => {});
}
const draftKey = 'agent-office-workspace-drafts-live';
let state = {agents: [], tasks: [], activities: []},
  current = new URLSearchParams(location.search).get('agent') || 'group';
let visuals = [],
  steps = [],
  selectedVisual = new URLSearchParams(location.search).get('visual'),
  selectedTab = 'results',
  selectedWorkflow = 'briefings',
  taskFilter = 'all',
  savingTasks = false,
  quote = null,
  polling = false,
  pollAgain = false,
  syncTag = null,
  syncScope = null,
  fileScope = null,
  visualRequest = 0,
  toastTimer;
const conversations = new Map(),
  drafts = new Map(),
  sending = new Set(),
  details = new Map(),
  streamStore = createStreamStore(),
  openThinking = new Set();
const sseEnabled = localConfig?.events === true && typeof EventSource === 'function';
let sseConnected = false,
  sseEverReady = false,
  localEvents = null,
  donePollTimer = null,
  officePollTimer = null;
let targets = new Set(),
  hasConnected = false,
  visualSignature = '',
  messageSignature = '';
const frame = $('#office-frame');
const initialLink = new URL(location.href);
let profiles = [],
  projectRuns = [],
  codingTasks = [],
  coding = codingActivity([]),
  coordinatorRuns = [],
  coordinatorLinks = [],
  handoffState = null,
  handoffLinks = [],
  handoffSaving = false,
  seatObserver = null,
  seatTimer = null,
  linksSignature = '',
  projectRead = false,
  refreshAgain = false;
const handoffEnabled = localConfig?.handoff === true;
const people = () => [...state.agents, ...profiles.filter(p => !state.agents.some(a => a.id === p.id))];
const currentAgent = () => people().find(a => a.id === current);
const chatMembers = () => people().filter(a => a.kind !== 'coding');
const refreshOffice = async () => {
  await loadProfiles();
  syncTag = null;
  await poll();
};
const panel = createMemberPanel({
  config: localConfig,
  select: selectConversation,
  refresh: refreshOffice,
  connect: () => $('#connect-dialog').showModal(),
  prompt: appendFilePrompt,
  openVisual: chooseVisual,
  notify: toast
});
let profileTimer;
async function loadProfiles() {
  if (!localConfig?.studio) return;
  clearTimeout(profileTimer);
  try {
    const catalog = await api('/api/studio');
    profiles = [
      ...(catalog.agents || []),
      ...(catalog.builtin ? [catalog.builtin] : []),
      ...(catalog.codingMembers || [])
    ].map(p => ({
      ...p,
      model: p.kind === 'coding' ? p.model : p.connectionId === 'local' ? 'Pi' : 'API',
      managedDisabled: p.enabled === false,
      profileOnly: true
    }));
  } catch {
    /* Previously read profiles can still be selected while reconnecting. */
  }
  if (profiles.some(p => p.local?.state === 'starting'))
    profileTimer = setTimeout(async () => {
      await loadProfiles();
      render();
    }, 5000);
}
function appendFilePrompt(prompt) {
  const input = $('#composer-input');
  const text = (input.value.trimEnd() ? input.value.trimEnd() + '\n' : '') + prompt;
  if (text.length > input.maxLength) return toast('草稿已接近上限，缩短后再添加示例。');
  input.value = text;
  $('#delivery-kind').value = '';
  saveDraft();
  renderComposer();
  input.focus();
}
const operationNames = {
  thinking: '分析任务',
  queued: '等待领取',
  claimed: '已领取',
  reviewing: TASK_STAGES.reviewing,
  blocked: TASK_STAGES.blocked,
  report: '汇报进度',
  list: '查看目录',
  read: '读取文件',
  search: '搜索',
  edit: '编辑',
  write: '写入',
  test: '运行测试'
};
function activityFor(a) {
  if (coding.roles.has(a.id)) return coding.roles.get(a.id);
  const coordinated = coordinatorRuns.find(r => r.agentId === a.id);
  if (coordinated) return {title: coordinated.title, step: coordinated.step, detail: coordinated.detail};
  const run = projectRuns.find(r => r.agentId === a.id);
  if (run) {
    const p = run.progress || {};
    const project = run.projectPath?.split(/[/\\]/).filter(Boolean).pop() || run.title;
    return {
      id: run.id,
      engine: run.engine,
      title:
        run.engine === 'harness' ? 'Harness · ' + project : run.engine === 'codex' ? 'Codex · ' + project : project,
      step: p.step || 0,
      detail: run.authWait
        ? '等待 ' + run.authWait + ' 登录'
        : p.operation === 'report' && p.path
          ? p.path
          : operationNames[p.operation] || '处理任务',
      waiting: Boolean(run.authWait) || ['queued', 'reviewing', 'blocked'].includes(p.operation)
    };
  }
  const task = state.tasks.find(t => t.agentId === a.id && t.status === 'active');
  if (!task) return null;
  const activity = steps.filter(s => s.taskId === task.id);
  return {title: task.title, step: activity.length, detail: activity.at(-1)?.title || '执行中'};
}
async function loadProjectRuns() {
  if ((!localConfig?.workbench && !coordinatorPanel && !handoffEnabled) || document.hidden) return;
  if (projectRead) {
    refreshAgain = true;
    return;
  }
  projectRead = true;
  try {
    const [projects, coordinator, handoff] = await Promise.allSettled([
      localConfig?.workbench ? api('/api/studio/projects') : null,
      coordinatorPanel ? api('/api/coordinator/activity') : null,
      handoffEnabled ? api('/api/local/handoff') : null
    ]);
    projectRuns =
      projects.status === 'fulfilled'
        ? (projects.value?.sessions || []).filter(s => s.progress || s.status === 'running')
        : [];
    codingTasks =
      projects.status === 'fulfilled' && Array.isArray(projects.value?.codingTasks) ? projects.value.codingTasks : [];
    coding = codingActivity(codingTasks);
    coordinatorRuns = coordinator.status === 'fulfilled' ? coordinator.value?.activities || [] : [];
    coordinatorLinks =
      coordinator.status === 'fulfilled' && Array.isArray(coordinator.value?.links) ? coordinator.value.links : [];
    if (handoffEnabled && handoff.status === 'fulfilled' && handoff.value) {
      handoffState = handoff.value;
      handoffLinks = Array.isArray(handoff.value.links) ? handoff.value.links : [];
    }
  } finally {
    projectRead = false;
    sendOfficeState();
    renderOfficeContext();
    renderSidebar();
    renderHeader();
    renderHandoff();
    renderTasks();
    if (refreshAgain) {
      refreshAgain = false;
      void loadProjectRuns();
    }
  }
}

const time = value => new Date(value).toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit'});
const scopeList = items => (current === 'group' ? items : items.filter(item => item.agentId === current));
const currentMessages = () => conversations.get(current) || [];
const statusLabels = {working: '工作中', thinking: '处理中', resting: '在线待命'};
const PI_STATES = {off: '未配置本机模型', starting: '正在加载模型', failed: '模型未能启动', stopped: '模型已停止'};
const PI_SETUP = 'https://github.com/okiexia-ui/agent-office/blob/main/docs/LOCAL-PI.md#启动';
const isOnline = a => !a.managedDisabled && !!(a.lastSeen && Date.now() - a.lastSeen < 300000);
// Project CLIs can be working without a chat connection or an MCP heartbeat.
const isPresent = a => isOnline(a) || (!a.managedDisabled && codingEngine(activityFor(a)?.engine));
function status(a) {
  if (a.managedDisabled) return '已停用';
  const activity = activityFor(a);
  if (codingEngine(activity?.engine))
    return activity.waiting ? activity.detail : activity.engine === 'harness' ? '团队编程中' : 'Codex 编程中';
  if (a.kind === 'coding') return '团队编程';
  if (a.profileOnly && a.local) return PI_STATES[a.local.state] || '尚未连接';
  if (a.profileOnly) return a.status === 'error' ? '需要配置' : '尚未连接';
  if (activity) return activity.waiting ? activity.detail : '工作中';
  return isOnline(a) ? statusLabels[a.status] : '等待连接';
}
const avatarMeta = a => {
  const m = MODELS[a?.model] || MODELS.Hermes;
  return {bg: m.bg, ink: /^#[a-f\d]{6}$/i.test(a?.color) ? a.color : m.color, mark: m.mark};
};
const avatar = a => {
  const {bg, ink, mark} = avatarMeta(a);
  return `<span class="avatar" aria-hidden="true" style="--avatar-bg:${bg};--avatar-ink:${ink}">${mark}</span>`;
};
const streamAvatarFor = draft => avatarMeta(people().find(a => a.id === draft.agentId));
// Rewrite an element only when its markup changes, so focus, hover and text selection survive
// the regular sync. Browsers serialize markup their own way (attribute spacing, entities), so
// compare with the markup written last time, and with what the element held right after it.
const writtenMarkup = new WeakMap();
// When a rewrite does happen, keyboard focus moves to the matching new element: same tag and
// the same id, name and data-* attributes as the one that had focus.
function focusSelector(focused) {
  const attributes = [...focused.attributes].filter(
    a => a.name === 'id' || a.name === 'name' || a.name.startsWith('data-')
  );
  return attributes.length
    ? focused.localName + attributes.map(a => `[${a.name}="${CSS.escape(a.value)}"]`).join('')
    : null;
}
const setHTML = (element, html) => {
  const last = writtenMarkup.get(element);
  if (last?.source === html && last.result === element.innerHTML) return;
  const focused = document.activeElement;
  const selector = focused !== element && element.contains(focused) ? focusSelector(focused) : null;
  element.innerHTML = html;
  writtenMarkup.set(element, {source: html, result: element.innerHTML});
  if (selector) element.querySelector(selector)?.focus({preventScroll: true});
};
function toast(message) {
  clearTimeout(toastTimer);
  $('#toast').textContent = message;
  $('#toast').hidden = false;
  toastTimer = setTimeout(() => ($('#toast').hidden = true), 3500);
}
function errorAt(id, message) {
  $(id).textContent = message;
  $(id).hidden = !message;
}
async function api(path, body) {
  const response = await fetch(path, {
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
    ...(body ? {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {})
  });
  const data = await response.json();
  if (!response.ok) throw Error(data.error || '连接暂时不可用');
  return data;
}
function saveDraft() {
  drafts.set(current, $('#composer-input').value);
  try {
    localStorage.setItem(draftKey, JSON.stringify(Object.fromEntries(drafts)));
  } catch {}
}
function updateURL() {
  const url = new URL(location.href);
  current === 'group' ? url.searchParams.delete('agent') : url.searchParams.set('agent', current);
  selectedVisual && $('.workbench').matches('.results-expanded,.visual-overlay')
    ? url.searchParams.set('visual', selectedVisual)
    : url.searchParams.delete('visual');
  history.replaceState(null, '', url);
}
const compactScreen = matchMedia('(max-width:760px)');
function frameVisibility() {
  const board = $('.workbench'),
    visible =
      !document.hidden &&
      !board.classList.contains('visual-overlay') &&
      (!board.classList.contains('results-expanded') || compactScreen.matches);
  frame.contentWindow?.postMessage({type: 'office-visibility', visible}, location.origin);
}
function sendOfficeLinks(force = false) {
  if (!frame.contentWindow) return;
  const links = [...coding.links, ...coordinatorLinks, ...handoffLinks]
    .filter(l => l && typeof l === 'object')
    .map(({from, to, kind, label}) => ({from, to, kind, label}));
  const signature = JSON.stringify(links);
  if (!force && signature === linksSignature) return;
  linksSignature = signature;
  frame.contentWindow.postMessage({type: 'office-links', links}, location.origin);
}
// The embedded office has no connection of its own; it shows exactly what this page has.
function sendOfficeState(forceLinks = false) {
  const agents = sceneRoster(state.agents, coding.roles).map(a => {
    const activity = activityFor(a);
    return {
      ...a,
      officeActivity: activity,
      status: activity && !a.managedDisabled && !activity.waiting ? 'working' : a.status
    };
  });
  frame.contentWindow?.postMessage({type: 'office-state', state: {...state, agents}}, location.origin);
  sendOfficeLinks(forceLinks);
}
function syncOfficeFrame() {
  sendOfficeState(true);
  frame.contentWindow?.postMessage(
    {type: 'office-theme', night: document.body.classList.contains('night')},
    location.origin
  );
  frame.contentWindow?.postMessage(
    {type: 'office-focus-agent', agentId: current === 'group' ? null : current},
    location.origin
  );
  frameVisibility();
}
function toggleVisual(show) {
  const board = $('.workbench');
  const wasOpen = board.matches('.results-expanded,.visual-overlay');
  board.classList.toggle(compactScreen.matches ? 'visual-overlay' : 'results-expanded', show);
  $('#conversation').inert = compactScreen.matches && show;
  $('.office-live').inert = compactScreen.matches && show;
  $('#visual-toggle').setAttribute('aria-expanded', String(show));
  $('#expand-results').setAttribute('aria-expanded', String(show));
  $('#expand-results').textContent = show ? '返回办公室' : '查看全部';
  $('#expand-results').setAttribute('aria-label', show ? '返回办公室' : '展开成果区域');
  updateURL();
  if (show) void renderVisuals();
  frameVisibility();
  if (compactScreen.matches && (show || wasOpen))
    (show ? $('#close-visual') : $('#visual-toggle')).focus({preventScroll: true});
}
// First-run starting points for the local edition: each fills in the Agent studio, so the
// only remaining choice is a model.
const TEMPLATES = {
  editor: {
    name: '产品编辑',
    role: '整理产品文档、发布说明和交付清单',
    instructions:
      '把收到的材料整理成结构清楚的文档或表格。先给结论，再列要点；数字、名称和日期保持原样，不确定的内容标注「待确认」。需要交付时，按要求发布成共享文档或共享表格。'
  },
  reviewer: {
    name: '审校',
    role: '检查文稿的事实、表述和格式',
    instructions:
      '逐条指出问题并给出修改建议，按「问题 / 位置 / 建议」整理。保持作者原意；无法核实的事实单独列出，不要猜测。最后给一句总体评价。'
  },
  researcher: {
    name: '资料研究',
    role: '归纳资料并给出有依据的结论',
    instructions:
      '先确认问题范围，再分点归纳。区分事实、推断和建议，只依据提供的材料或可以核实的信息；资料不足时直接说明还缺什么。'
  }
};
const studioMode = () => localConfig?.studio === true;
// No members yet: the local edition invites you to create one; a remote office waits for one to connect.
const STARTERS = `<button data-kind="chart" data-prompt="请整理当前任务，并把进度发布成图表。">把当前任务变成图表 <span>↗</span></button><button data-kind="document" data-prompt="请梳理这个项目的下一步，把行动计划文档发布到成果区。">一起想清楚下一步 <span>↗</span></button><button data-kind="html" data-prompt="请做一个能交互的 HTML 小工具，发布到 Visual。">把想法变成可交互的作品 <span>↗</span></button>`;
// Ollama / LM Studio already running on this computer, read when nobody is online yet.
let localSetup = null;
async function loadLocalSetup() {
  if (!studioMode() || !localConfig?.workbench) return;
  try {
    localSetup = await readPiSetup();
  } catch {
    localSetup = null;
  }
}
const localChoices = () =>
  (localSetup?.services || [])
    .filter(s => s.models.length)
    .map(s => ({name: s.name, url: s.baseUrl, model: s.models[0], count: s.models.length}));
const localChoice = c => esc(JSON.stringify({name: c.name, url: c.url, model: c.model}));
function localMemberButtons() {
  return localChoices()
    .map(
      c =>
        `<button data-local-member="${localChoice(c)}"><span class="template-name">用本机 ${esc(c.name)} 创建成员<small>${esc(c.model)}${c.count > 1 ? ' 等 ' + c.count + ' 个模型' : ''} · 不需要 API Key</small></span><span>创建 ↗</span></button>`
    )
    .join('');
}
const MODEL_CHOICES = '本机 Pi，OpenAI、Kimi、DeepSeek、通义千问等模型服务，或本机的 Ollama、LM Studio';
function onboarding() {
  const waiting = chatMembers();
  if (studioMode())
    return `<div class="empty-chat onboarding"><span class="empty-symbol" aria-hidden="true">✳</span>${
      waiting.length
        ? `<h2>还没有成员在线</h2><p>${esc(waiting.map(a => a.name).join('、'))}还没有上线，点名单里的成员可以看原因。也可以再创建一位成员，选一个模型：${MODEL_CHOICES}。`
        : `<h2>先请来第一位成员</h2><p>给它名字、职责和工作方式，再选一个模型：${MODEL_CHOICES}。`
    }之后在群聊里点名它，或私聊交代工作。</p><div class="suggestions">${localMemberButtons()}${Object.entries(TEMPLATES)
      .map(
        ([key, t]) =>
          `<button data-template="${key}"><span class="template-name">${esc(t.name)}<small>${esc(t.role)}</small></span><span>创建 ↗</span></button>`
      )
      .join(
        ''
      )}</div><div class="onboarding-links"><button type="button" class="onboarding-blank" data-template="">从空白开始创建</button><button type="button" class="onboarding-blank" data-team-presets>一键建队</button><button type="button" class="onboarding-blank" data-case-replay>观看 30 秒协作回放</button></div></div>`;
  return `<div class="empty-chat onboarding"><span class="empty-symbol" aria-hidden="true">✳</span><h2>还没有伙伴加入</h2><p>让已经运行的 Agent 通过 MCP 连接这个办公室。它登记后会坐进左边的办公室，消息、任务和成果都在这里。</p><div class="suggestions"><button data-connect>查看连接方式 <span>↗</span></button><button type="button" data-case-replay>观看 30 秒协作回放 <span>↗</span></button></div></div>`;
}
// An empty private chat explains this member's state, with the next step when it cannot reply yet.
function directEmpty(a) {
  const name = esc(a?.name || '伙伴');
  const card = (title, text, actions = '') =>
    `<div class="empty-chat onboarding"><span class="empty-symbol" aria-hidden="true">✳</span><h2>${title}</h2><p>${text}</p>${actions && `<div class="suggestions">${actions}</div>`}</div>`;
  const usePi = localSetup?.pi?.version
    ? localChoices()
        .map(
          c =>
            `<button data-pi-model="${localChoice(c)}">让 Pi 使用本机 ${esc(c.name)}（${esc(c.model)}） <span>↗</span></button>`
        )
        .join('')
    : '';
  const setup =
    usePi +
    `<button data-member-settings>在设置里配置本机模型 <span>↗</span></button><a href="${PI_SETUP}" target="_blank" rel="noopener noreferrer">查看配置说明 <span>↗</span></a>`;
  const create = '<button data-template="">创建使用其他模型的成员 <span>↗</span></button>';
  if (a?.id === 'pi-local' && a.local && a.local.state !== 'ready' && !isOnline(a)) {
    if (a.local.state === 'starting')
      return card(`${name}正在加载本机模型`, '模型较大时需要一两分钟。可以先留言，加载完成后它会读取并回复。');
    if (a.local.state === 'failed')
      return card(
        `${name}的本机模型没有启动`,
        esc(a.local.error || '启动本机模型时出错。') + ' 修好后重新启动办公室即可。',
        setup + create
      );
    return card(
      `${name}还没有本机模型`,
      'Pi 在这台电脑上用 llama.cpp 运行 GGUF 模型。按步骤配置后重新启动办公室，它就会上线。也可以先创建一位使用 Ollama、LM Studio 或模型 API 的成员。',
      setup + create
    );
  }
  if (a?.profileOnly && a.status === 'error')
    return card(
      `${name}需要配置`,
      esc(a.error || '这位成员的模型连接不可用。') + ' 在「设置」里检查模型连接后保存。',
      '<button data-member-settings>打开设置 <span>↗</span></button>'
    );
  if (a?.managedDisabled)
    return card(
      `${name}已停用`,
      '可以先留言。在「设置」里重新启用后，它会继续处理。',
      '<button data-member-settings>打开设置 <span>↗</span></button>'
    );
  return card(
    `和${name}单独聊`,
    '在这里交代具体工作，或在「项目任务」里选一个文件夹让它动手。它发布的成果会出现在场景下方。',
    STARTERS
  );
}
function renderOfficeContext() {
  const members = people(),
    online = members.filter(isPresent).length;
  $('#office-presence').textContent = !hasConnected
    ? '正在同步'
    : members.length
      ? `${online} / ${members.length} 在线`
      : '还没有成员';
  const active = members
    .map(a => ({agent: a, task: activityFor(a)}))
    .filter(r => r.task && !(r.agent.id === 'harness-codex' && coding.roles.has(r.agent.id)));
  $('#office-caption').textContent =
    current === 'group'
      ? '点办公室里的伙伴，直接开始私聊'
      : currentAgent()?.kind === 'coding'
        ? 'Harness 团队编程 · 点「一起群聊」返回团队'
        : `正在与 ${currentAgent()?.name || '伙伴'} 对话 · 点「一起群聊」返回团队`;
  setHTML(
    $('#work-strip'),
    active
      .slice(0, 5)
      .map(
        ({agent, task}) =>
          '<button data-scene-agent="' +
          esc(agent.id) +
          '"' +
          (task.id ? ' data-project="' + esc(task.id) + '"' : '') +
          '>' +
          avatar(agent) +
          '<strong>' +
          esc(agent.name) +
          ' · ' +
          esc(task.title) +
          '</strong><small>' +
          esc(task.step ? '第 ' + task.step + ' 步 · ' : '') +
          esc(task.detail) +
          '</small></button>'
      )
      .join('')
  );
}
function renderSidebar() {
  $('#agent-count').textContent = people().length;
  $('#group-summary').textContent = `${chatMembers().length} 位伙伴`;
  const query = $('#agent-search').value.trim().toLowerCase(),
    visible = people().filter(a => (a.name + ' ' + a.role + ' ' + a.id).toLowerCase().includes(query));
  setHTML(
    $('#conversations'),
    visible
      .map(
        a =>
          `<button class="conversation-row ${current === a.id ? 'selected' : ''}" data-agent="${esc(a.id)}" title="${esc(a.role)}"${current === a.id ? ' aria-current="true"' : ''}>${avatar(a)}<span><strong>${esc(a.name)}</strong><small><i class="online-dot ${isPresent(a) ? '' : 'away'}"></i>${esc(status(a))}</small></span></button>`
      )
      .join('') ||
      `<p class="panel-caption">${query ? '没有匹配的伙伴' : studioMode() ? '还没有成员 · 点右上角「创建 Agent」' : '还没有伙伴连接'}</p>`
  );
  $('#group-chat').classList.toggle('selected', current === 'group');
  $('#group-chat').setAttribute('aria-current', String(current === 'group'));
}
function renderHeader() {
  const a = currentAgent(),
    group = current === 'group';
  $('#conversation-title').textContent = group ? '办公室群聊' : a?.name || '伙伴对话';
  $('#conversation-kind').textContent = group
    ? 'TEAM CONVERSATION'
    : a?.kind === 'coding'
      ? 'TEAM CODING'
      : 'DIRECT MESSAGE';
  setHTML($('#room-symbol'), group ? '#' : avatar(a));
  setHTML(
    $('#room-avatars'),
    group
      ? state.agents.slice(0, 4).map(avatar).join('') +
          (state.agents.length > 4 ? `<small>+${state.agents.length - 4}</small>` : '')
      : avatar(a)
  );
  $('#conversation-subtitle').textContent = group
    ? `${chatMembers().length} 位 AI 伙伴 + 你 · 同一群聊，共享上下文`
    : a?.kind === 'coding'
      ? 'Claude + Codex · ' + status(a)
      : a
        ? `${a.id === 'pi-local' ? a.role : a.model} · ${status(a)} · 独立私聊`
        : '正在读取伙伴信息';
  $('#connection-note').textContent = !hasConnected
    ? '正在连接办公室，暂时保留当前记录。'
    : group
      ? '群聊中可以互相点名、引用回复，并一起查看成果。'
      : a?.managedDisabled
        ? '此伙伴已停用。可以先留言，重新启用后它会继续处理。'
        : a?.local && a.local.state !== 'ready' && !isOnline(a)
          ? a.local.state === 'starting'
            ? '本机模型正在加载。可以先留言，加载完成后它会读取并回复。'
            : '本机模型还不可用，配置好之前它不会回复。'
          : !a || !isOnline(a)
            ? '伙伴尚未连接。可以先留言，连接后由它读取并回复。'
            : '伙伴已连接，回复和执行结果会自动同步。';
  $('#composer-foot').textContent = group
    ? '群聊共享上下文 · 真实回复由运行中的 Agent 提交'
    : '独立私聊 · 主动发布的成果对全办公室可见';
  $('#composer-input').placeholder = !group
    ? `和 ${a?.name || '伙伴'} 说点什么…`
    : state.agents.length
      ? '@伙伴分配工作，或和大家一起讨论…'
      : studioMode()
        ? '先请来一位成员，再在这里分配工作…'
        : '伙伴连接后，就可以在这里分配工作…';
  $('#visual-scope').textContent = '';
}
function renderRecipients() {
  targets = new Set([...targets].filter(id => state.agents.some(a => a.id === id)));
  $('#recipients').hidden = current !== 'group' || (!targets.size && !deliveryKind());
  setHTML(
    $('#recipients'),
    `<button type="button" data-target="all" aria-pressed="${targets.size === state.agents.length && targets.size > 0}">@all</button>` +
      state.agents
        .map(
          a =>
            `<button type="button" data-target="${esc(a.id)}" aria-pressed="${targets.has(a.id)}">@${esc(a.name)}</button>`
        )
        .join('')
  );
}
// Who is writing a reply to you now: members report "thinking" while they answer a message.
function replying(list) {
  const answering = state.agents.filter(
    a => isOnline(a) && a.status === 'thinking' && !streamStore.hasActive(current, a.id)
  );
  const fromYou = m => (m.role || m.authorType) === 'user';
  if (current !== 'group') {
    const last = list.at(-1);
    return last && fromYou(last) && !last.replyId ? answering.filter(a => a.id === current) : [];
  }
  // In the group: members named in your latest messages that have not answered them yet.
  const asked = list.filter(fromYou).slice(-3);
  return answering.filter(a =>
    asked.some(
      m => m.mentions?.includes(a.id) && !list.some(r => r.replyTo === m.id && (r.authorId || r.agentId) === a.id)
    )
  );
}
const typingRow = members =>
  members.length
    ? `<div class="typing-row" role="status"><span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>${esc(members.map(a => a.name).join('、'))} 正在回复…</div>`
    : '';
function pruneStreamScope(scope, messages) {
  for (const key of streamStore.pruneCommitted(scope, messages)) openThinking.delete(key);
}
function syncTypingRow(log) {
  const pending = replying(currentMessages());
  const existing = [...log.children].find(el => el.classList.contains('typing-row'));
  if (!pending.length) {
    existing?.remove();
    return;
  }
  const names = pending.map(a => a.name).join('、') + ' 正在回复…';
  if (existing) {
    const label = existing.lastChild;
    if (label?.nodeType === 3) {
      if (label.textContent !== names) label.textContent = names;
    } else {
      existing.innerHTML = `<span class="typing-dots" aria-hidden="true"><i></i><i></i><i></i></span>${esc(names)}`;
    }
  } else {
    log.insertAdjacentHTML('beforeend', typingRow(pending));
  }
}
const streamOptions = () => ({
  openThinking,
  avatarFor: streamAvatarFor,
  onStop: handoffState?.active ? stopHandoff : undefined
});
function updateStreamingView(scope) {
  if (scope !== current) return;
  const log = $('#message-log');
  if (!log) return;
  const activeDrafts = streamStore.listForScope(current);
  const nearEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  if (!currentMessages().length && activeDrafts.length && log.querySelector('.empty-chat')) {
    log.textContent = '';
    messageSignature = '';
  }
  syncStreamingMessages(log, activeDrafts, streamOptions());
  syncTypingRow(log);
  if (nearEnd) log.scrollTop = log.scrollHeight;
}
function messageMarkup(m, list, linked) {
  const user = (m.role || m.authorType) === 'user',
    a = state.agents.find(a => a.id === (m.agentId || m.authorId));
  const name = user ? '你' : m.authorName || a?.name || 'Agent',
    results = resultsForMessage(m, list, linked);
  const stateText =
    m.localStatus === 'sending'
      ? '正在发送'
      : m.localStatus === 'failed'
        ? '发送未确认'
        : user
          ? current === 'group'
            ? '已送达频道'
            : m.replyId
              ? '已回复'
              : '已保存 · 等待回复'
          : 'Agent 回复';
  const id = esc(m.id);
  const goal = current !== 'group' && !user && m.privateGoal;
  const goalId = goal && /^[A-Za-z0-9_-]{1,80}$/.test(goal.id) ? goal.id : '';
  const orderActions = goalId
    ? `<a class="result-link" href="/?coordinator=${goalId}">${goal.status === 'awaiting_approval' ? '查看计划并批准' : '查看协作目标'}</a>` +
      (['delivered', 'awaiting_acceptance'].includes(goal.status)
        ? `<a class="result-link" href="/api/coordinator/goals/${goalId}/delivery" download>下载私聊成果</a>`
        : '')
    : '';
  const btn = (attr, text, extra = '') =>
    `<button type="button" class="message-action-btn${extra}" ${attr}="${id}">${text}</button>`;
  const actions =
    !user && !m.localStatus
      ? `<div class="message-actions" role="group" aria-label="消息操作">${current === 'group' ? btn('data-quote', '引用') : ''}${btn('data-copy-msg', '复制')}${btn('data-retry-prompt', '重试')}${localConfig?.memory ? btn('data-remember', '记住', ' message-remember') : ''}</div>`
      : '';
  return `<article class="message ${user ? 'user' : 'agent'} ${current === 'group' ? 'group-message' : ''}" data-message="${id}"><div class="message-meta">${user ? '<strong>你</strong>' : `<button class="message-person" data-private="${esc(a?.id || m.authorId || m.agentId || '')}" aria-label="与 ${esc(name)} 私聊">${avatar(a)}<strong>${esc(name)}</strong></button><span class="speaker-role">你的伙伴</span>`}<time>${time(m.createdAt)}</time>${user && !m.localStatus && localConfig?.memory ? `<button class="message-remember" data-remember="${id}" aria-label="存入团队记忆">记住</button>` : ''}${user && current === 'group' && !m.localStatus ? `<button class="message-reply" data-quote="${id}" aria-label="回复 ${esc(name)}">↩</button>` : ''}</div>${m.replyPreview ? `<blockquote>${esc(m.replyPreview.authorName)}：${esc(m.replyPreview.content)}</blockquote>` : ''}<div class="message-body">${highlightedMessage(goalId ? m.content.replace(/\n+(?:请在工作台批准|完整交付)：https?:\/\/[^\s]+$/, '') : m.content, state.agents)}</div>${orderActions}${results.map(v => `<button class="result-link" data-visual="${esc(v.id)}">${esc(v.title)}<span>查看${VISUAL_KINDS[v.kind]} ↗</span></button>`).join('')}${actions}<div class="message-state"><span>${stateText}</span>${m.localStatus === 'failed' ? `<button data-retry="${esc(m.requestId)}">重试</button>` : ''}</div></article>`;
}
// Bring the log's messages in line with the list, keyed by message id. Messages whose markup is
// unchanged keep their elements, so reading position, selection and focus survive a new message.
const messageSource = new WeakMap();
function patchMessageLog(log, entries) {
  const existing = new Map();
  for (const child of [...log.children]) {
    if (child.classList.contains('streaming') || child.classList.contains('typing-row')) continue;
    const key = child.dataset.message;
    if (key && messageSource.has(child) && !existing.has(key)) existing.set(key, child);
    else child.remove();
  }
  let previous = null;
  for (const {key, html} of entries) {
    let node = existing.get(key);
    existing.delete(key);
    if (messageSource.get(node) !== html) {
      const template = document.createElement('template');
      template.innerHTML = html;
      const fresh = template.content.firstElementChild;
      messageSource.set(fresh, html);
      node?.remove();
      node = fresh;
    }
    const expected = previous ? previous.nextElementSibling : log.firstElementChild;
    if (node !== expected) log.insertBefore(node, expected);
    previous = node;
  }
  for (const node of existing.values()) node.remove();
}
function renderMessages() {
  const list = currentMessages(),
    linked = scopeList(visuals);
  pruneStreamScope(current, list);
  const activeDrafts = streamStore.listForScope(current);
  // Messages depend on who wrote them, not on whether members are online or busy: those only
  // change the "replying" row, which syncTypingRow keeps current without touching the messages.
  const signature = JSON.stringify(
    list.length || activeDrafts.length
      ? [
          current,
          list,
          linked.map(v => [v.id, v.messageId]),
          state.agents.map(a => [a.id, a.name, a.model, a.color]),
          Boolean(localConfig?.memory)
        ]
      : [
          current,
          people().map(a => [a.id, a.name, a.status, a.local?.state, a.managedDisabled, isOnline(a)]),
          localChoices(),
          Boolean(localSetup?.pi?.version),
          hasConnected
        ]
  );
  const log = $('#message-log');
  const changed = signature !== messageSignature;
  const nearEnd = log.scrollHeight - log.scrollTop - log.clientHeight < (changed ? 100 : 80) || !messageSignature;
  if (changed) {
    messageSignature = signature;
    if (!list.length && !activeDrafts.length) {
      if (hasConnected && current !== 'group') log.innerHTML = directEmpty(currentAgent());
      else if (hasConnected && !state.agents.length) log.innerHTML = onboarding();
      else
        log.innerHTML = `<div class="empty-chat"><span class="empty-symbol" aria-hidden="true">✳</span><h2>一个想法，<br>和伙伴一起做出来。</h2><p>左边是伙伴们的办公室，右边一起讨论。点名分工、互相回应，完成的图表与文档直接交付到协作区。</p><div class="suggestions">${STARTERS}</div></div>`;
      return;
    }
    patchMessageLog(
      log,
      list.map(m => ({key: String(m.id), html: messageMarkup(m, list, linked)}))
    );
  } else if (!list.length && !activeDrafts.length && !log.querySelector('.message.streaming')) return;
  syncStreamingMessages(log, activeDrafts, streamOptions());
  syncTypingRow(log);
  if (nearEnd && (changed || activeDrafts.length)) log.scrollTop = log.scrollHeight;
}
const visualCommand = /^\s*(?:@\S+\s+)*\/visual\s+(document|chart|table|html)\b/i;
function deliveryKind() {
  if (!localConfig?.studio) return '';
  return $('#composer-input').value.match(visualCommand)?.[1] || $('#delivery-kind').value;
}
function outgoingContent() {
  const content = $('#composer-input').value.trim(),
    kind = deliveryKind();
  return kind && content && !visualCommand.test(content) ? `/visual ${kind} ${content}` : content;
}
const agentLabel = id => people().find(a => a.id === id)?.name || id;
function applyHandoffState(next) {
  if (!next || typeof next !== 'object') return;
  handoffState = next;
  handoffLinks = Array.isArray(next.links) ? next.links : [];
  renderHandoff();
}
function renderHandoff() {
  const control = $('#handoff-control');
  const select = $('#handoff-max-hops');
  const banner = $('#handoff-banner');
  if (!control || !select || !banner) return;
  control.hidden = !handoffEnabled || current !== 'group';
  if (handoffEnabled && handoffState && Number.isInteger(handoffState.maxHops)) {
    const value = String(handoffState.maxHops);
    if ([...select.options].some(o => o.value === value) && select.value !== value) select.value = value;
  }
  select.disabled = handoffSaving;
  const active = handoffEnabled ? handoffState?.active : null;
  banner.hidden = !active;
  if (active) {
    $('#handoff-banner-text').textContent =
      `协作接力中（第 ${active.hop}/${active.maxHops} 轮：${agentLabel(active.from)} → ${agentLabel(active.to)}）`;
    $('#handoff-stop').disabled = handoffSaving;
  }
}
function renderComposer() {
  const content = outgoingContent(),
    kind = deliveryKind();
  renderRecipients();
  renderHandoff();
  const needsRecipient = kind && current === 'group' && !mentions(content).length;
  $('#delivery-kind').hidden = !localConfig?.studio;
  $('#send-button').disabled =
    !content ||
    content.length > 2000 ||
    needsRecipient ||
    sending.has(current) ||
    !hasConnected ||
    (current !== 'group' && !state.agents.some(a => a.id === current));
  $('#send-button').textContent = sending.has(current) ? '…' : '↑';
  $('#composer-hint').textContent =
    content.length > 1800
      ? `${content.length} / 2000`
      : needsRecipient
        ? '选一位负责交付的伙伴'
        : kind
          ? '成果对全办公室可见'
          : '↵ 发送';
  $('#quote-draft').hidden = !quote;
  $('#quote-text').textContent = quote ? `回复 ${quote.authorName || '你'}：${quote.content}` : '';
}
function renderSteps() {
  const items = scopeList(steps);
  $('#step-tab-count').textContent = items.length || '';
  setHTML(
    $('#step-list'),
    items.length
      ? items
          .slice()
          .reverse()
          .map(
            s =>
              `<article class="step ${esc(s.status)}"><h3>${esc(s.title)}</h3>${s.detail ? `<p>${esc(s.detail)}</p>` : ''}<small>${esc(s.agentName)} · ${{started: '进行中', completed: '完成', failed: '失败', info: '记录'}[s.status]} · ${time(s.createdAt)}</small>${s.toolName ? `<br><code>${esc(s.toolName)}</code>` : ''}</article>`
          )
          .join('')
      : '<div class="visual-empty"><span aria-hidden="true">↳</span><h3>过程也值得看见</h3><p>伙伴开始工作后，这里会显示它汇报的工具使用、阶段结果和需要处理的问题。</p></div>'
  );
}
async function renderVisuals() {
  // A live link can open before the first sync has supplied the list.
  if (syncScope === null) {
    $('#visual-content').textContent = '正在同步成果…';
    return;
  }
  const items = visuals;
  $('#result-tab-count').textContent = items.length || '';
  $('#mobile-result-count').textContent = items.length || '';
  $('#visual-count').textContent = items.length ? String(items.length) : '';
  if (selectedVisual && !items.some(v => v.id === selectedVisual)) {
    selectedVisual = null;
    updateURL();
  }
  selectedVisual ??= items[0]?.id ?? null;
  setHTML(
    $('#visual-picker'),
    items
      .map(
        v =>
          `<button data-visual="${esc(v.id)}" aria-pressed="${v.id === selectedVisual}"><small>${esc(VISUAL_KINDS[v.kind] || v.kind)}</small><strong>${esc(v.title)}</strong></button>`
      )
      .join('')
  );
  $('#visual-picker').hidden = !items.length;
  $('#result-empty').hidden = !!items.length;
  if (!$('.workbench').matches('.results-expanded,.visual-overlay')) return;
  if (!selectedVisual) {
    visualSignature = '';
    // Asking for a chart only makes sense once someone is there to make it.
    $('#visual-content').innerHTML =
      '<div class="visual-empty"><span aria-hidden="true">◫</span><div><h3>讨论之后，留下可以使用的成果。</h3><p>图表、文档、表格与交互作品，会由伙伴直接交付到这里。</p></div>' +
      (state.agents.length ? '<button id="try-visual">请伙伴做张图表 ↗</button>' : '') +
      '</div>';
    return;
  }
  const id = selectedVisual,
    request = ++visualRequest;
  try {
    let visual = details.get(id);
    if (!visual) {
      $('#visual-content').innerHTML = '<p class="panel-caption">正在打开成果…</p>';
      visual = (await api('/api/visuals/' + encodeURIComponent(id))).visual;
      details.set(id, visual);
    }
    if (request !== visualRequest || selectedVisual !== id) return;
    const signature = JSON.stringify(visual);
    if (signature === visualSignature) return;
    visualSignature = signature;
    const download = visualDownload(visual);
    $('#visual-content').innerHTML =
      `<article class="artifact"><header class="artifact-header"><span class="artifact-type">${VISUAL_KINDS[visual.kind]}</span><h3>${esc(visual.title)}</h3>${visual.summary ? `<p class="artifact-summary">${esc(visual.summary)}</p>` : ''}</header>${visual.kind === 'html' ? '<div id="html-host"></div>' : `<div class="artifact-content">${visualBody(visual)}</div>`}<footer class="artifact-footer"><span>${esc(visual.agentName)} · ${time(visual.createdAt)}</span><div class="artifact-actions"><button id="download-result" type="button">${download.label}</button><button id="copy-result">复制${visual.kind === 'html' ? '源码' : '内容'}</button></div></footer></article>`;
    if (visual.kind === 'html') {
      const preview = document.createElement('iframe');
      preview.className = 'artifact-frame';
      preview.title = visual.title;
      preview.setAttribute('sandbox', 'allow-scripts');
      preview.referrerPolicy = 'no-referrer';
      preview.srcdoc = isolatedDocument(visual.content);
      $('#html-host').append(preview);
    }
    $('#download-result').onclick = () => {
      const url = URL.createObjectURL(new Blob([download.text], {type: download.type}));
      const link = document.createElement('a');
      link.href = url;
      link.download = download.name;
      document.body.append(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    };
    $('#copy-result').onclick = () => copyText(visual.content, '已复制成果内容');
  } catch {
    if (selectedVisual === id) {
      visualSignature = '';
      $('#visual-content').innerHTML =
        '<div class="visual-empty"><h3>成果暂时无法打开</h3><p>记录可能已超出保留范围，或连接暂时中断。</p><button id="retry-visual">重新加载</button></div>';
    }
  }
}
function render() {
  renderOfficeContext();
  renderSidebar();
  renderHeader();
  panel.update(
    currentAgent(),
    people(),
    fileScope,
    visuals,
    profiles.some(p => p.kind === 'coding')
  );
  renderMessages();
  renderComposer();
  renderSteps();
  renderTasks();
  renderVisuals();
}
function renderTasks() {
  const board = withCodingTasks(state, codingTasks);
  const open = board.tasks.filter(t => !taskFinished(t) && !(t.coding && t.status === 'paused')).length;
  $('#task-tab-count').textContent = open || '';
  $('#task-chip-count').textContent = open || '';
  setHTML($('#task-filters'), taskFilters(board, taskFilter));
  setHTML($('#task-list'), taskCards(board, {filter: taskFilter, avatar, esc}));
  $('#new-task').disabled = savingTasks;
  const member = state.agents.find(a => a.id === current);
  const hasWork = member && openTask(state, member.id);
  $('#assign-task').textContent = hasWork ? '继续派单' : '派任务';
  $('#assign-task').disabled = savingTasks || Boolean(member?.managedDisabled);
  $('#member-view-tasks').hidden = !hasWork;
  setHTML($('#member-task-summary'), member ? memberTaskSummary(memberWork(state, member.id), esc) : '');
}
// Tasks are saved with the whole office state; the revision guards against a concurrent change.
async function saveTasks(next, done) {
  if (savingTasks) return false;
  savingTasks = true;
  renderTasks();
  try {
    const response = await fetch('/api/state', {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(next),
      signal: AbortSignal.timeout(10000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok)
      throw Error(
        response.status === 409 ? '办公室刚刚有了新变化，已刷新，请再操作一次。' : data.error || '保存失败，请重试。'
      );
    toast(done);
    pollSoon();
    return true;
  } catch (error) {
    toast(error.message);
    return false;
  } finally {
    savingTasks = false;
    syncTag = null;
    await poll();
    render();
  }
}
function openTaskDialog(agentId) {
  const members = state.agents;
  if (!members.length) return toast(studioMode() ? '先创建一位成员，再给它派任务。' : '成员连接办公室后才能派任务。');
  const available = members.filter(a => !a.managedDisabled);
  if (!available.length) return toast('请先在成员设置中启用一位成员。');
  $('#task-form').reset();
  $('#task-agent').replaceChildren(...assigneeOptions(state));
  $('#task-agent').value = available.some(a => a.id === agentId) ? agentId : available[0].id;
  $('#task-dialog').showModal();
  $('#task-title').focus();
}
async function selectConversation(id) {
  if (id === current) {
    panel.reset();
    return;
  }
  panel.reset();
  saveDraft();
  current = id;
  quote = null;
  $('#delivery-kind').value = '';
  targets.clear();
  selectedVisual = null;
  visualSignature = '';
  messageSignature = '';
  $('#composer-input').value = drafts.get(id) || '';
  errorAt('#chat-error', '');
  updateURL();
  toggleVisual(false);
  frame.contentWindow?.postMessage({type: 'office-focus-agent', agentId: id === 'group' ? null : id}, location.origin);
  render();
  await poll();
}
// Keep messages that are still being sent (or failed) after the server's copy arrives.
function applyConversation(conversation) {
  const {scope, messages} = conversation,
    ids = new Set(messages.map(m => m.requestId)),
    local = (conversations.get(scope) || []).filter(m => m.localStatus && !ids.has(m.requestId));
  conversations.set(scope, [...messages, ...local]);
}
// One request every few seconds brings everything the workspace shows. The server answers
// 304 while nothing has changed, so an idle office costs almost nothing to watch.
async function poll() {
  if (document.hidden) return;
  if (polling) {
    pollAgain = true;
    return;
  }
  polling = true;
  const scope = current;
  if (selectedTab === 'workflows' && selectedWorkflow === 'coordinator') void coordinatorPanel?.refresh();
  try {
    const response = await fetch('/api/sync?scope=' + encodeURIComponent(scope), {
      cache: 'no-store',
      signal: AbortSignal.timeout(12000),
      headers: syncTag && syncScope === scope ? {'If-None-Match': syncTag} : {}
    });
    if (response.status !== 304) {
      const data = await response.json();
      if (!response.ok || !validState(data.state)) throw Error(data.error || '连接暂时不可用');
      syncTag = response.headers.get('etag');
      syncScope = scope;
      if ((data.revision ?? -1) >= (state.revision ?? -1)) state = data.state;
      visuals = data.visuals;
      const retained = new Set(visuals.map(v => v.id));
      for (const key of details.keys()) if (!retained.has(key)) details.delete(key);
      steps = data.steps;
      if (!data.conversation.missing) applyConversation(data.conversation);
    }
    fileScope = response.headers.get('X-Office-Member-Files') === '1' ? scope : null;
    if (selectedTab === 'workflows' && selectedWorkflow === 'briefings')
      void briefingPanel.refresh(false, state.revision);
    // Presence ages even when nothing changed (an Agent goes quiet), so refresh the scene.
    sendOfficeState();
    hasConnected = true;
    $('#sync-status').textContent =
      localMode === 'local' ? '● 本地办公室' : localMode === 'remote' ? '● 远程共享办公室' : '● 实时连接';
    errorAt('#chat-error', '');
    errorAt('#visual-error', '');
    if (scope === current && current !== 'group' && !currentAgent()) {
      current = 'group';
      $('#delivery-kind').value = '';
      targets.clear();
      quote = null;
      selectedVisual = null;
      $('#composer-input').value = drafts.get(current) || '';
      updateURL();
      pollAgain = true;
    }
  } catch {
    hasConnected = false;
    $('#sync-status').textContent = '连接中断 · 正在重试';
    errorAt('#chat-error', '聊天记录暂时无法同步。当前内容仍保留，将自动重试。');
  } finally {
    polling = false;
    render();
    // The conversation changed while the request was in flight: fetch the new one now.
    if (pollAgain || current !== scope) {
      pollAgain = false;
      poll();
    }
  }
}
function mentions(content) {
  const all = /(^|\s)@all\b/i.test(content);
  return all ? state.agents.map(a => a.id) : [...new Set([...targets, ...mentionedAgents(content, state.agents)])];
}
async function send() {
  renderComposer();
  if ($('#send-button').disabled) return;
  const content = outgoingContent();
  const requestId = crypto.randomUUID(),
    scope = current;
  const message = {
    id: requestId,
    requestId,
    content,
    createdAt: Date.now(),
    localStatus: 'sending',
    ...(scope === 'group'
      ? {
          authorType: 'user',
          authorId: null,
          authorName: '你',
          mentions: mentions(content),
          replyTo: quote?.id || null,
          replyPreview: quote ? {authorName: quote.authorName, content: quote.content.slice(0, 180)} : null,
          taskId: quote?.taskId || null
        }
      : {agentId: scope, role: 'user', replyId: null})
  };
  conversations.set(scope, [...(conversations.get(scope) || []), message]);
  $('#composer-input').value = '';
  $('#delivery-kind').value = '';
  saveDraft();
  quote = null;
  targets.clear();
  await deliver(message, scope);
}
async function deliver(message, scope) {
  if (sending.has(scope)) return;
  sending.add(scope);
  message.localStatus = 'sending';
  errorAt('#chat-error', '');
  render();
  try {
    const body =
      scope === 'group'
        ? {
            requestId: message.requestId,
            content: message.content,
            mentions: message.mentions,
            replyTo: message.replyTo,
            taskId: message.taskId
          }
        : {agentId: scope, requestId: message.requestId, content: message.content};
    const data = await api(scope === 'group' ? '/api/channel' : '/api/chat', body);
    pollSoon();
    conversations.set(
      scope,
      (conversations.get(scope) || []).map(m => (m.requestId === message.requestId ? data.message : m))
    );
  } catch (error) {
    const item = (conversations.get(scope) || []).find(m => m.requestId === message.requestId);
    if (item?.localStatus) {
      item.localStatus = 'failed';
      if (current === scope)
        errorAt(
          '#chat-error',
          error.message.includes('pending')
            ? '未回复的留言已满，请等待 Agent 处理后再发送。'
            : '消息发送未确认。点「重试」会复用原请求，避免重复发送。'
        );
    }
  } finally {
    sending.delete(scope);
    render();
  }
}
const officeTabs = ['results', 'tasks', 'workflows'];
// Keep the planner and its templates out of the chat/office entry bundle.
let planner;
const coordinatorPanel =
  localMode === 'local' && localConfig.coordinator === true
    ? {
        async refresh() {
          let panel;
          try {
            planner ??= import('./coordinator.js').then(m =>
              m.createCoordinatorPanel(api, initialLink.searchParams.get('coordinator'))
            );
            panel = await planner;
          } catch {
            planner = null;
            toast('无法加载工作流，请重新打开。');
            return;
          }
          return panel.refresh();
        }
      }
    : null;
const workflowViews = coordinatorPanel ? ['coordinator', 'briefings'] : ['briefings'];
selectedWorkflow = workflowViews[0];
function openOfficeTab(tab) {
  if (tab === 'tasks') return showTasks();
  toggleVisual(true);
  return selectTab(tab, tab === 'workflows' ? (coordinatorPanel ? 'coordinator' : 'briefings') : undefined);
}
if (coordinatorPanel) {
  $('#subtab-coordinator').hidden = false;
  $('#open-coordinator').hidden = false;
  $('#open-coordinator').onclick = () => {
    openOfficeTab('workflows');
    $('#tab-workflows').focus();
  };
}
const briefingPanel = createBriefingPanel({api, agents: () => state.agents});
function selectWorkflowView(view) {
  const target = view === 'coordinator' && coordinatorPanel ? 'coordinator' : 'briefings';
  selectedWorkflow = target;
  for (const key of ['coordinator', 'briefings']) {
    const on = key === target;
    const button = $('#subtab-' + key);
    button.setAttribute('aria-selected', String(on));
    button.tabIndex = on ? 0 : -1;
    $('#panel-' + key).hidden = !on;
  }
  if (selectedTab !== 'workflows') return;
  if (target === 'briefings') return briefingPanel.refresh();
  return coordinatorPanel?.refresh();
}
function selectTab(tab, workflowView) {
  selectedTab = officeTabs.includes(tab) ? tab : 'results';
  for (const key of officeTabs) {
    const on = key === selectedTab;
    $('#tab-' + key).setAttribute('aria-selected', String(on));
    $('#tab-' + key).tabIndex = on ? 0 : -1;
    $('#panel-' + key).hidden = !on;
  }
  if (selectedTab === 'workflows') return selectWorkflowView(workflowView || selectedWorkflow);
}
selectWorkflowView(selectedWorkflow);
async function showBriefing(date) {
  toggleVisual(true);
  await selectTab('workflows', 'briefings');
  if (selectedTab !== 'workflows' || selectedWorkflow !== 'briefings' || !date) return;
  const record = $('#briefing-list').querySelector('details[data-date="' + CSS.escape(date) + '"]');
  if (record) {
    record.open = true;
    record.closest('article').scrollIntoView({block: 'nearest'});
    record.querySelector('summary').focus({preventScroll: true});
  }
}
async function copyText(text, message) {
  try {
    if (!navigator.clipboard?.writeText) throw Error();
    await navigator.clipboard.writeText(text);
    toast(message);
  } catch {
    toast('无法自动复制，请手动选择复制');
  }
}
function chooseVisual(id) {
  selectedVisual = id;
  visualSignature = '';
  toggleVisual(true);
  updateURL();
  selectTab('results');
  renderVisuals();
}
try {
  const saved = JSON.parse(localStorage.getItem(draftKey) || '{}');
  for (const [key, value] of Object.entries(saved))
    if (typeof value === 'string') drafts.set(key, value.slice(0, 2000));
} catch {}
const colorScheme = matchMedia('(prefers-color-scheme: dark)');
const desktopMac = () =>
  localConfig?.desktopRuntime === 'mac' ||
  document.documentElement.classList.contains('desktop-mac') ||
  document.body.classList.contains('desktop-mac');
const storedTheme = () => {
  try {
    return localStorage.getItem('agent-office-night');
  } catch {
    return null;
  }
};
function applyTheme(night) {
  document.body.classList.toggle('night', night);
  $('meta[name="theme-color"]').content = night ? '#171e19' : '#f1f2eb';
  const btn = $('#theme-toggle');
  btn.title = night ? '切换浅色模式' : '切换深色模式';
  btn.setAttribute('aria-label', btn.title);
  frame.contentWindow?.postMessage({type: 'office-theme', night}, location.origin);
}
if (desktopMac()) {
  document.body.classList.add('desktop-mac');
  $('#theme-toggle').hidden = true;
}
const initTheme = storedTheme();
applyTheme(desktopMac() ? colorScheme.matches : initTheme === '1' || (initTheme !== '0' && colorScheme.matches));
colorScheme.addEventListener('change', () => {
  if (desktopMac() || storedTheme() === null) applyTheme(colorScheme.matches);
});
$('#composer-input').value = drafts.get(current) || '';
$('#connection-code').textContent = 'mcp_servers:\n  agent_office:\n    url: "' + location.origin + '/mcp"';
let v3Mod,
  memoryDrawer = null;
const loadV3 = () => (v3Mod ??= import('./v3-extras.js'));
const closeMenu = () => ($('.office-options').open = false);
const openPresets = () =>
  loadV3().then(m =>
    m.openTeamPresetsModal({
      dialog: $('#v3-dialog'),
      api,
      refresh: refreshOffice,
      notify: toast,
      onCreateConnection: () => openStudio()
    })
  );
const openReplay = () => loadV3().then(m => m.openCaseReplayModal({dialog: $('#v3-dialog')}));
const toggleMemoryDrawer = async force => {
  if (!localConfig?.memory) return;
  const host = $('#memory-drawer');
  if (!(force ?? host.hidden)) return (memoryDrawer?.close(), (host.hidden = true));
  // The menu item that opened the drawer is hidden once the menu closes, so focus returns to the
  // menu's own button when the drawer closes.
  const active = document.activeElement;
  const opener =
    !active || active === document.body || active.closest('.office-options') ? $('.office-options summary') : active;
  if (compactScreen.matches) toggleVisual(false);
  memoryDrawer = (await loadV3()).mountMemoryDrawer({
    container: host,
    api,
    notify: toast,
    onClose: () => {
      memoryDrawer = null;
      const lost = document.activeElement === document.body || host.contains(document.activeElement);
      if (lost && opener?.isConnected) opener.focus();
    }
  });
  memoryDrawer.focusSearch();
};
const openMcpSettings = () =>
  localConfig?.mcpClient && loadV3().then(m => m.openMcpSettingsModal({dialog: $('#v3-dialog'), api, notify: toast}));
$('#open-team-presets').hidden = !studioMode();
$('#open-memory-drawer').hidden = !localConfig?.memory;
$('#open-mcp-settings').hidden = !localConfig?.mcpClient;
if (localConfig?.workbench) {
  const coding = document.createElement('button');
  coding.type = 'button';
  coding.textContent = '编程';
  coding.title = '新建项目任务';
  coding.onclick = () => {
    toggleVisual(false);
    document.dispatchEvent(new CustomEvent('office-project-command', {detail: 'new', cancelable: true}));
  };
  $('.office-quick-nav').prepend(coding);
}
$('.office-quick-nav').onclick = e => {
  const b = e.target.closest('[data-quick-tab]');
  if (b) openOfficeTab(b.dataset.quickTab);
};
for (const [sel, fn] of [
  ['#open-team-presets', openPresets],
  ['#open-memory-drawer', toggleMemoryDrawer],
  ['#open-mcp-settings', openMcpSettings],
  ['#open-case-replay', openReplay],
  ['#open-connection-guide', () => $('#connect-dialog').showModal()]
])
  $(sel).onclick = () => (closeMenu(), void fn());
$('#mcp-address').value = location.origin + '/mcp';
if (onLoopback) {
  $('#connect-dialog > p').textContent =
    localMode === 'remote'
      ? '本机 Pi 可以和远程 Hermes 在这个办公室收发消息、领取任务。'
      : '用 npm run local 启动 Pi。它上线后，点「Pi（本机）」私聊，或在群聊点名它。';
  $('#connect-dialog li').textContent = '同一台电脑上的其他 Agent 也可以使用上面的 MCP 地址。';
}
frame.src = './embed.html';
frame.addEventListener('load', () => {
  $('#office-loading').hidden = true;
  syncOfficeFrame();
});
$('#theme-toggle').onclick = () => {
  const night = !document.body.classList.contains('night');
  try {
    localStorage.setItem('agent-office-night', night ? '1' : '0');
  } catch {}
  applyTheme(night);
};
$('#visual-toggle').onclick = () => {
  selectTab('results');
  toggleVisual(true);
};
$('#close-visual').onclick = () => toggleVisual(false);
$('#expand-results').onclick = () => toggleVisual(!$('.workbench').classList.contains('results-expanded'));
$('#start-chat').onclick = async () => {
  await selectConversation('group');
  targets = new Set(state.agents.map(a => a.id));
  renderComposer();
  $('#composer-input').focus();
};
$('#work-strip').onclick = e => {
  const button = e.target.closest('[data-scene-agent]');
  if (button)
    selectConversation(button.dataset.sceneAgent).then(() => {
      if (button.dataset.project) panel.project({taskId: button.dataset.project});
    });
};
$('#agent-search').oninput = renderSidebar;
$('#group-chat').onclick = () => selectConversation('group');
$('#conversations').onclick = e => {
  const b = e.target.closest('[data-agent]');
  if (b) selectConversation(b.dataset.agent);
};
$('#recipients').onclick = e => {
  const b = e.target.closest('[data-target]');
  if (!b) return;
  const id = b.dataset.target;
  if (id === 'all') targets = targets.size === state.agents.length ? new Set() : new Set(state.agents.map(a => a.id));
  else targets.has(id) ? targets.delete(id) : targets.add(id);
  renderComposer();
};
$('#delivery-kind').onchange = renderComposer;
$('#handoff-max-hops').onchange = async e => {
  if (!handoffEnabled || handoffSaving) return;
  const maxHops = Number(e.target.value);
  handoffSaving = true;
  renderHandoff();
  try {
    applyHandoffState(await api('/api/local/handoff', {maxHops}));
    sendOfficeLinks();
    toast(maxHops === 0 ? '已关闭群聊成员接力' : `已设置群聊成员接力最多 ${maxHops} 轮`);
  } catch (err) {
    toast(err.message || '更新成员接力设置失败');
  } finally {
    handoffSaving = false;
    renderHandoff();
  }
};
async function stopHandoff() {
  if (!handoffEnabled || handoffSaving) return;
  handoffSaving = true;
  renderHandoff();
  try {
    applyHandoffState(await api('/api/local/handoff', {action: 'stop'}));
    sendOfficeLinks();
    toast('已停止当前协作接力');
  } catch (err) {
    toast(err.message || '停止协作接力失败');
  } finally {
    handoffSaving = false;
    renderHandoff();
  }
}
$('#handoff-stop').onclick = stopHandoff;
$('#composer').onsubmit = e => {
  e.preventDefault();
  send();
};
$('#composer-input').oninput = () => {
  saveDraft();
  renderComposer();
};
$('#composer-input').onkeydown = e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    send();
  }
};
$('#quote-cancel').onclick = () => {
  quote = null;
  renderComposer();
};
$('#message-log').onclick = e => {
  const template = e.target.closest('[data-template]');
  if (template) {
    openStudio(TEMPLATES[template.dataset.template]);
    return;
  }
  if (e.target.closest('[data-connect]')) {
    $('#connect-dialog').showModal();
    return;
  }
  if (e.target.closest('[data-team-presets]')) {
    void openPresets();
    return;
  }
  if (e.target.closest('[data-case-replay]')) {
    void openReplay();
    return;
  }
  const rem = e.target.closest('[data-remember]');
  if (rem) {
    const message = currentMessages().find(item => item.id === rem.dataset.remember);
    if (!message?.content) return;
    rem.disabled = true;
    loadV3()
      .then(v3 =>
        v3.saveMessageMemory({api, message, scope: current, notify: toast, onSaved: () => memoryDrawer?.refresh()})
      )
      .finally(() => (rem.disabled = false));
    return;
  }
  const copyMsg = e.target.closest('[data-copy-msg]');
  if (copyMsg) {
    const m = currentMessages().find(item => item.id === copyMsg.dataset.copyMsg);
    if (m?.content) void copyText(m.content, '已复制');
    return;
  }
  const retryPrompt = e.target.closest('[data-retry-prompt]');
  if (retryPrompt) {
    const list = currentMessages(),
      idx = list.findIndex(item => item.id === retryPrompt.dataset.retryPrompt),
      m = list[idx];
    if (!m) return;
    const isUser = item => (item.role || item.authorType) === 'user';
    const src =
      (m.replyTo && list.find(item => item.id === m.replyTo && isUser(item))) ||
      list.find(item => item.replyId === m.id && isUser(item)) ||
      list.slice(0, idx).reverse().find(isUser);
    const text = (src?.content || m.replyPreview?.content || '').trim();
    if (!text) return toast('未找到原提问');
    $('#composer-input').value = text.slice(0, 2000);
    if (current === 'group' && (m.authorId || m.agentId)) targets.add(m.authorId || m.agentId);
    saveDraft();
    renderComposer();
    $('#composer-input').focus();
    return;
  }
  if (e.target.closest('[data-member-settings]')) {
    panel.settings();
    return;
  }
  const localMember = e.target.closest('[data-local-member]');
  if (localMember) {
    void loadV3().then(v3 =>
      v3.createLocalMember(JSON.parse(localMember.dataset.localMember), localMember, {
        people,
        refresh: refreshOffice,
        select: selectConversation,
        notify: toast
      })
    );
    return;
  }
  const piModel = e.target.closest('[data-pi-model]');
  if (piModel) {
    void loadV3().then(v3 =>
      v3.usePiModel(JSON.parse(piModel.dataset.piModel), piModel, {
        loadProfiles,
        getProfiles: () => profiles,
        refresh: refreshOffice,
        render,
        notify: toast
      })
    );
    return;
  }
  const person = e.target.closest('[data-private]');
  if (person && state.agents.some(a => a.id === person.dataset.private)) {
    selectConversation(person.dataset.private);
    return;
  }
  const prompt = e.target.closest('[data-prompt]'),
    retry = e.target.closest('[data-retry]'),
    quoted = e.target.closest('[data-quote]'),
    visual = e.target.closest('[data-visual]');
  if (prompt) {
    if (localConfig?.studio) $('#delivery-kind').value = prompt.dataset.kind;
    $('#composer-input').value = prompt.dataset.prompt;
    saveDraft();
    renderComposer();
    $('#composer-input').focus();
  }
  if (retry) {
    const m = currentMessages().find(m => m.requestId === retry.dataset.retry);
    if (m) deliver(m, current);
  }
  if (quoted) {
    quote = currentMessages().find(m => m.id === quoted.dataset.quote);
    if (quote?.authorId) targets.add(quote.authorId);
    renderComposer();
    $('#composer-input').focus();
  }
  if (visual) chooseVisual(visual.dataset.visual);
};
$('#visual-picker').onclick = e => {
  const b = e.target.closest('[data-visual]');
  if (b) chooseVisual(b.dataset.visual);
};
$('#visual-content').onclick = e => {
  if (e.target.closest('#try-visual')) {
    if (localConfig?.studio) $('#delivery-kind').value = 'chart';
    $('#composer-input').value = '请把当前任务整理成图表，发布到 Visual。';
    saveDraft();
    renderComposer();
    if (compactScreen.matches) toggleVisual(false);
    $('#composer-input').focus();
  }
  if (e.target.closest('#retry-visual')) {
    visualSignature = '';
    renderVisuals();
  }
};
$('.visual-tabs').onclick = e => {
  const b = e.target.closest('[data-tab]');
  if (b) selectTab(b.dataset.tab);
};
$('.visual-tabs').onkeydown = e => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  e.preventDefault();
  const tabs = officeTabs,
    i = tabs.indexOf(selectedTab),
    n = tabs.length,
    next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowLeft' ? n - 1 : 1)) % n;
  selectTab(tabs[next]);
  $('#tab-' + tabs[next]).focus();
};
$('.workflow-subtabs').onclick = e => {
  const b = e.target.closest('[data-workflow-view]');
  if (b && !b.hidden) void selectWorkflowView(b.dataset.workflowView);
};
$('.workflow-subtabs').onkeydown = e => {
  if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
  if (!workflowViews.length) return;
  e.preventDefault();
  const i = Math.max(0, workflowViews.indexOf(selectedWorkflow)),
    n = workflowViews.length,
    next = e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : (i + (e.key === 'ArrowLeft' ? n - 1 : 1)) % n;
  void selectWorkflowView(workflowViews[next]);
  $('#subtab-' + workflowViews[next]).focus();
};
$('#panel-tasks').onclick = async e => {
  const taskId = e.target.closest('[data-coding-session]')?.dataset.codingSession;
  if (taskId) {
    if (!people().some(a => a.id === 'harness')) return toast('请重新连接 Harness 团队后查看编程会话。');
    toggleVisual(false);
    await selectConversation('harness');
    if (current === 'harness') await panel.project({taskId});
    return;
  }
  const briefing = e.target.closest('[data-briefing-date]');
  if (briefing && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    void showBriefing(briefing.dataset.briefingDate);
    return;
  }
  const filter = e.target.closest('[data-task-filter]');
  if (filter) {
    taskFilter = filter.dataset.taskFilter;
    renderTasks();
    return;
  }
  const action = e.target.closest('[data-task-action]');
  if (action) {
    const next = changeTask(state, action.dataset.taskId, action.dataset.taskAction);
    const done = {complete: '任务已完成', pause: '任务已暂停', resume: '任务已继续'}[action.dataset.taskAction];
    if (next) void saveTasks(next, done);
    return;
  }
  const owner = e.target.closest('[data-scene-agent]');
  if (owner) {
    void selectConversation(owner.dataset.sceneAgent);
    return;
  }
  if (e.target.closest('#new-task')) openTaskDialog(current === 'group' ? '' : current);
};
function showTasks() {
  taskFilter = 'all';
  toggleVisual(true);
  selectTab('tasks');
  renderTasks();
}
$('#open-tasks').onclick = showTasks;
$('#assign-task').onclick = () => openTaskDialog(current);
$('#member-view-tasks').onclick = showTasks;
$('#task-dialog-close').onclick = () => $('#task-dialog').close();
$('#task-form').onsubmit = async e => {
  e.preventDefault();
  const title = $('#task-title').value.trim();
  if (!title) return $('#task-title').reportValidity();
  let next;
  try {
    next = addTask(state, {
      title,
      description: $('#task-description').value.trim(),
      agentId: $('#task-agent').value,
      priority: $('#task-priority').value
    });
  } catch (error) {
    return toast(error.message);
  }
  const name = state.agents.find(a => a.id === $('#task-agent').value)?.name || '成员';
  $('#task-submit').disabled = true;
  const saved = await saveTasks(next, '任务已派发，等待 ' + name + ' 领取');
  $('#task-submit').disabled = false;
  if (saved) {
    $('#task-dialog').close();
    if ($('.workbench').matches('.results-expanded,.visual-overlay')) showTasks();
  }
};
function clearSeatPreselect() {
  seatObserver?.disconnect();
  seatObserver = null;
  clearTimeout(seatTimer);
  seatTimer = null;
}
function preselectStudioSeat(deskId) {
  clearSeatPreselect();
  const host = $('#member-settings');
  const apply = () => {
    if (!panel.isCreating()) return true;
    const seat = host.querySelector('#studio-seat');
    const controls = host.querySelector('#studio-controls');
    if (seat && [...seat.options].some(o => o.value === deskId && !o.disabled)) {
      seat.value = deskId;
      return true;
    }
    return Boolean(controls && !controls.disabled);
  };
  if (apply()) return;
  seatObserver = new MutationObserver(() => {
    if (apply()) clearSeatPreselect();
  });
  seatObserver.observe(host, {childList: true, subtree: true, attributes: true, attributeFilter: ['disabled']});
  seatTimer = setTimeout(clearSeatPreselect, 4000);
}
function openStudio(template) {
  clearSeatPreselect();
  const nav = $('#create-navigation');
  if (nav) {
    if (template?.seatId) nav.dataset.deskId = template.seatId;
    else delete nav.dataset.deskId;
  }
  if (!studioMode()) return $('#connect-dialog').showModal();
  panel.create(template);
  if (template?.seatId) preselectStudioSeat(template.seatId);
}
function handleSpaceAction(data) {
  if (!data || typeof data.action !== 'string') return;
  if (data.action === 'open-workflows') return openOfficeTab('workflows');
  if (data.action === 'open-results') return openOfficeTab('results');
  if (data.action === 'create-agent') {
    const deskId = typeof data.deskId === 'string' && data.deskId.trim() ? data.deskId.trim() : '';
    if ($('.workbench').classList.contains('visual-overlay')) toggleVisual(false);
    openStudio(deskId ? {seatId: deskId} : undefined);
  }
}
const connectButton = $('#connect-button');
if (studioMode()) {
  $('#connect-dialog > p').textContent = '其他 Agent 客户端可以通过本机 MCP 地址加入这个办公室。';
  $('#connect-dialog .muted').textContent = '外部伙伴在自己的客户端运行。连接后可在成员设置中管理它的办公室资料。';
  connectButton.innerHTML = '<span aria-hidden="true">＋</span> 创建 Agent';
  connectButton.onclick = () => openStudio();
} else connectButton.onclick = () => $('#connect-dialog').showModal();
$('#close-connect').onclick = () => $('#connect-dialog').close();
$('#copy-mcp').onclick = () => copyText($('#mcp-address').value, '已复制 MCP 地址');
window.addEventListener('message', e => {
  if (e.origin !== location.origin || e.source !== frame.contentWindow) return;
  if (e.data?.type === 'office-ready') syncOfficeFrame();
  if (e.data?.type === 'office-select-agent') {
    const id = e.data.agentId;
    if (state.agents.some(a => a.id === id)) void selectConversation(id);
    else if (coding.roles.has(id)) {
      const taskId = coding.roles.get(id).id;
      void selectConversation('harness').then(() => {
        if (current === 'harness') void panel.project({taskId});
      });
    }
  }
  if (e.data?.type === 'office-space-action') handleSpaceAction(e.data);
});
function runDesktopCommand(cmd) {
  if (officeTabs.includes(cmd)) return openOfficeTab(cmd);
  if (cmd === 'group-chat') return (toggleVisual(false), void selectConversation('group'));
  if (cmd === 'search-agents') {
    if (compactScreen.matches) toggleVisual(false);
    const s = $('#agent-search');
    return (s.focus(), s.select?.());
  }
  if (cmd === 'mcp-settings') return void openMcpSettings();
  if (cmd === 'memory-drawer') return void toggleMemoryDrawer();
  if (cmd === 'team-presets') return studioMode() && void openPresets();
  if (cmd === 'case-replay') return void openReplay();
}
document.addEventListener('office-desktop-command', e => runDesktopCommand(e.detail));
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') {
    if (e.defaultPrevented || document.querySelector('dialog[open]')) return;
    return !$('#memory-drawer').hidden ? void toggleMemoryDrawer(false) : toggleVisual(false);
  }
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return;
  const key = e.key.toLowerCase();
  if (key === 'k') (e.preventDefault(), runDesktopCommand('search-agents'));
  else if (key === ',' && localConfig?.mcpClient) (e.preventDefault(), runDesktopCommand('mcp-settings'));
});
document.addEventListener('visibilitychange', () => {
  frameVisibility();
  if (!document.hidden) poll();
});
compactScreen.addEventListener('change', () => {
  $('.workbench').classList.remove('visual-overlay', 'results-expanded');
  $('#conversation').inert = false;
  $('.office-live').inert = false;
  toggleVisual(false);
});
// Installing as an app. Chromium browsers offer a prompt (beforeinstallprompt); Safari has
// none, so there the button opens a short guide. Nothing shows inside the installed app.
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
const safari =
  /safari/i.test(navigator.userAgent) && !/chrome|chromium|crios|fxios|edg|android/i.test(navigator.userAgent);
let installPrompt = null;
$('#install-app').hidden = installed || !safari;
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event;
  $('#install-app').hidden = installed;
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  $('#install-app').hidden = true;
  toast('已安装 Agent Office，可以从主屏幕、程序坞或开始菜单打开。');
});
$('#install-app').onclick = async () => {
  if (!installPrompt) return $('#install-dialog').showModal();
  installPrompt.prompt();
  const {outcome} = await installPrompt.userChoice;
  installPrompt = null;
  if (outcome === 'accepted') $('#install-app').hidden = true;
};
$('#close-install').onclick = () => $('#install-dialog').close();

async function enterOffice() {
  await loadLocalSetup();
  await loadProfiles();
  render();
  await poll();
  const query = initialLink.searchParams;
  if (query.has('visual')) chooseVisual(query.get('visual'));
  if (query.has('task') && localConfig?.workbench) {
    try {
      const {session} = await api('/api/studio/projects/' + encodeURIComponent(query.get('task')));
      const owner = session.agentId || 'pi-local';
      if (!people().some(a => a.id === owner)) throw Error();
      await selectConversation(owner);
      await panel.project({taskId: session.id});
      const turnId = query.get('turn');
      if (session.turns?.some(t => t.id === turnId))
        document.getElementById('tb-turn-' + turnId)?.scrollIntoView({block: 'center'});
    } catch {
      toast('这个项目会话暂时无法打开。');
    }
  } else if (query.has('create') || query.has('studio')) {
    if (currentAgent() && !query.has('create')) panel.settings();
    else openStudio();
  } else if (query.get('panel') === 'settings') panel.settings();
  if (query.has('briefing')) await showBriefing(query.get('briefing'));
  else if (query.has('briefings')) {
    toggleVisual(true);
    await selectTab('workflows', 'briefings');
  } else if (query.has('coordinator') || query.has('workflows')) await openOfficeTab('workflows');
  else if (query.has('tasks')) showTasks();
  else if (query.get('panel') === 'files') panel.files();
  if (query.get('connect') === '1') $('#connect-dialog').showModal();
  const url = new URL(location.href);
  url.searchParams.delete('studio');
  history.replaceState(null, '', url);
  void loadProjectRuns();
}
void enterOffice();
document.addEventListener('office-project-change', loadProjectRuns);
// Right after you send something, check every 1.5 seconds for half a minute, so a member's
// "正在回复…" and its answer show up without waiting for the regular 4-second sync.
let fastUntil = 0,
  fastTimer = null,
  projectTimer = null,
  pollTimer = null;
function schedulePolling() {
  clearInterval(projectTimer);
  clearInterval(pollTimer);
  projectTimer = setInterval(loadProjectRuns, sseConnected ? 15000 : 2500);
  pollTimer = setInterval(poll, sseConnected ? 15000 : 4000);
}
function startFastPolling() {
  if (fastTimer || sseConnected || Date.now() > fastUntil) return;
  const tick = async () => {
    if (sseConnected || Date.now() > fastUntil) {
      fastTimer = null;
      return;
    }
    await poll();
    if (sseConnected || Date.now() > fastUntil) {
      fastTimer = null;
      return;
    }
    fastTimer = setTimeout(tick, 1500);
  };
  fastTimer = setTimeout(tick, 1500);
}
function pollSoon() {
  fastUntil = Date.now() + 30000;
  startFastPolling();
}
function scheduleDonePoll() {
  clearTimeout(donePollTimer);
  donePollTimer = setTimeout(() => {
    donePollTimer = null;
    void poll();
  }, 100);
}
function scheduleOfficeSync() {
  clearTimeout(officePollTimer);
  officePollTimer = setTimeout(() => {
    officePollTimer = null;
    void poll();
    void loadProjectRuns();
  }, 120);
}
function openLocalEvents() {
  if (!sseEnabled || localEvents) return;
  localEvents = connectLocalEvents({
    onStatus(next) {
      const connected = next === 'connected';
      if (sseConnected === connected) return;
      sseConnected = connected;
      schedulePolling();
      if (connected) {
        clearTimeout(fastTimer);
        fastTimer = null;
      } else {
        startFastPolling();
      }
    },
    onReady() {
      if (sseEverReady) scheduleOfficeSync();
      sseEverReady = true;
    },
    onOfficeChanged(evt) {
      scheduleOfficeSync();
      if (
        selectedTab === 'workflows' &&
        selectedWorkflow === 'coordinator' &&
        typeof evt?.path === 'string' &&
        evt.path.startsWith('/api/coordinator/')
      )
        void coordinatorPanel?.refresh();
      if (handoffEnabled && evt?.path === '/api/local/handoff') void loadProjectRuns();
    },
    onDelta(evt) {
      streamStore.applyDelta(evt);
      pruneStreamScope(evt.scope, conversations.get(evt.scope) || []);
      updateStreamingView(evt.scope);
    },
    onDone(evt) {
      if (streamStore.markDone(evt)) updateStreamingView(evt.scope);
      scheduleDonePoll();
    }
  });
}
function closeLocalEvents() {
  clearTimeout(donePollTimer);
  clearTimeout(officePollTimer);
  donePollTimer = null;
  officePollTimer = null;
  localEvents?.close();
  localEvents = null;
}
if (sseEnabled) {
  openLocalEvents();
  window.addEventListener('pagehide', closeLocalEvents);
  window.addEventListener('beforeunload', closeLocalEvents);
  window.addEventListener('pageshow', e => {
    if (e.persisted) openLocalEvents();
  });
}
schedulePolling();
