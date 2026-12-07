import {DESKS} from './layout.js';
import {savePiSetup} from './pi-model-setup.js';

export const TEAM_PRESETS = Object.freeze([
  Object.freeze({
    id: 'duo-verify',
    name: '极简 2 人组 · 执行 + 审校',
    badge: '推荐入门',
    summary: '全栈执行负责落地交付，独立审校把关质量；指定 2 个不同模型连接可自动解锁 Coordinator 跨模型验收。',
    members: Object.freeze([
      Object.freeze({
        name: '全栈执行',
        role: '拆解需求、实现交付并自查关键结果',
        instructions:
          '收到目标后先确认范围和交付形式，直接给出可落地的实现、文档或代码改动；遇到假设和边界条件明确标注，并在交付前做一轮自检。',
        isReviewer: false,
        appearance: Object.freeze({headwear: 'headphones', eyewear: 'none', neckwear: 'badge', face: 'cream'})
      }),
      Object.freeze({
        name: '独立审校',
        role: '独立复核事实、逻辑漏洞与验收标准',
        instructions:
          '以独立审校视角逐条核对产出是否满足目标与验收条件，按「结论 / 问题清单 / 修改建议」反馈；发现关键缺陷直接指出，不敷衍放行。',
        isReviewer: true,
        appearance: Object.freeze({headwear: 'beanie', eyewear: 'round', neckwear: 'scarf', face: 'peach'})
      })
    ])
  }),
  Object.freeze({
    id: 'content-trio',
    name: '内容创作 3 人组',
    badge: '研究 · 编辑 · 审校',
    summary: '资料研究、产品编辑与事实审校各司其职，适合行业研报、发布说明与每日晨报流水线。',
    members: Object.freeze([
      Object.freeze({
        name: '资料研究',
        role: '归纳信息来源并提炼有依据的要点',
        instructions:
          '先明确问题范围，再分点整理事实、数据与来源依据；严格区分已核实事实与推断，资料不足时直接列出缺口。',
        isReviewer: false,
        appearance: Object.freeze({headwear: 'cap', eyewear: 'round', neckwear: 'none', face: 'sand'})
      }),
      Object.freeze({
        name: '产品编辑',
        role: '撰写结构清晰的文档、公告与交付清单',
        instructions:
          '先给核心结论再展开细节，保持语言克制准确；保留原始数字、名称与日期，不确定的信息标注「待确认」。',
        isReviewer: false,
        appearance: Object.freeze({headwear: 'bow', eyewear: 'none', neckwear: 'scarf', face: 'cream'})
      }),
      Object.freeze({
        name: '事实审校',
        role: '核对数据、逻辑一致性与表达准确度',
        instructions:
          '逐条检查文稿中的数字、引用、前后矛盾与表述风险，按「位置 / 问题 / 建议」整理意见并给出是否可直接发布的判断。',
        isReviewer: true,
        appearance: Object.freeze({headwear: 'antenna', eyewear: 'sunglasses', neckwear: 'tie', face: 'peach'})
      })
    ])
  }),
  Object.freeze({
    id: 'eng-trio',
    name: '研发交付 3 人组',
    badge: '架构 · 实现 · 验收',
    summary: '架构师定方案、全栈工程改代码跑测试、质量审校独立把关，配合项目目录绑定交付。',
    members: Object.freeze([
      Object.freeze({
        name: '架构师',
        role: '制定技术方案、接口边界与拆解计划',
        instructions: '先分析现有代码约束与接口契约，给出最小改动、可验证的分步实现方案与风险清单，避免过度设计。',
        isReviewer: false,
        appearance: Object.freeze({headwear: 'crown', eyewear: 'round', neckwear: 'tie', face: 'cream'})
      }),
      Object.freeze({
        name: '全栈工程',
        role: '编写实现、补充测试并验证本地命令',
        instructions:
          '严格按接口约定完成实现，优先复用现有工具与样式，改动后运行对应测试与构建检查，如实汇报命令结果。',
        isReviewer: false,
        appearance: Object.freeze({headwear: 'headphones', eyewear: 'none', neckwear: 'badge', face: 'sand'})
      }),
      Object.freeze({
        name: '质量审校',
        role: '独立复核 Diff、边界条件与回归测试',
        instructions:
          '聚焦安全边界、错误处理、回归风险与验收标准逐项审校，未验证的声明一律指出，给出明确通过或退回返工意见。',
        isReviewer: true,
        appearance: Object.freeze({headwear: 'beanie', eyewear: 'sunglasses', neckwear: 'scarf', face: 'cocoa'})
      })
    ])
  })
]);

const FRONT_DESKS = DESKS.slice(0, 8).map(d => d.id);
const ALL_DESKS = DESKS.map(d => d.id);

export function buildPresetRequests(presetId, {primaryConnectionId, reviewerConnectionId, usedSeats = []} = {}) {
  const preset = TEAM_PRESETS.find(item => item.id === presetId);
  if (!preset) throw new Error('未找到对应的预设团队：' + String(presetId || ''));
  const primary = typeof primaryConnectionId === 'string' ? primaryConnectionId.trim() : '';
  if (!primary) throw new Error('请先选择主模型连接。');
  const reviewer =
    typeof reviewerConnectionId === 'string' && reviewerConnectionId.trim() ? reviewerConnectionId.trim() : primary;
  const occupied = new Set((Array.isArray(usedSeats) ? usedSeats : []).filter(Boolean));
  const seatPool = [...FRONT_DESKS, ...ALL_DESKS.slice(8)];
  return preset.members.map(member => {
    const seatId = seatPool.find(id => !occupied.has(id)) || null;
    if (seatId) occupied.add(seatId);
    return {
      name: member.name,
      role: member.role,
      instructions: member.instructions,
      connectionId: member.isReviewer ? reviewer : primary,
      seatId,
      appearance: {...member.appearance},
      isReviewer: Boolean(member.isReviewer)
    };
  });
}

export const CASE_REPLAY_STEPS = Object.freeze([
  Object.freeze({
    step: 1,
    timeRange: '00:00 – 00:05',
    phase: '目标与目录绑定',
    title: '一句话目标与目录绑定',
    summary: '在「目标与流程」输入需求并绑定项目目录，Coordinator 自动匹配预算、项目沙盒权限与团队成员。',
    handoff: Object.freeze({from: '你', to: '架构师', kind: 'handoff', label: '绑定目录 /workspace/order-export'}),
    thinking: '已识别项目含 package.json 与测试脚本，将启用受限项目读写工具与自动测试校验。',
    previewTitle: '新建协作目标 · 只读演示',
    stamp: '目录已绑定',
    previewLines: Object.freeze([
      {tone: 'meta', text: '目标：为订单导出模块补充 CSV 公式注入防护并增加单元测试'},
      {tone: 'plain', text: '绑定目录：/workspace/order-export（仅限工作区沙盒内读写）'},
      {tone: 'ok', text: '预算：64,000 tokens · 执行：全栈工程（Model A） · 审校：质量审校（Model B）'}
    ])
  }),
  Object.freeze({
    step: 2,
    timeRange: '00:05 – 00:10',
    phase: 'DAG 计划审批',
    title: 'DAG 计划审批',
    summary: 'Coordinator 拆解出 3 节点有向无环计划并挂载检查项，你确认依赖关系后一键批准执行。',
    handoff: Object.freeze({from: '架构师', to: '全栈工程', kind: 'handoff', label: 'DAG 计划已批准 · 3 个节点'}),
    thinking: '节点 2 依赖节点 1 的安全规则清单，节点 3 为独立异构模型验收节点，需在测试通过后触发。',
    previewTitle: 'DAG 协作计划（等待批准 → 已批准）',
    stamp: '计划已批准 ✓',
    previewLines: Object.freeze([
      {tone: 'plain', text: '[N1 架构师] 梳理导出字段与危险前缀 (=, +, -, @, \\t, \\r)'},
      {tone: 'plain', text: '[N2 全栈工程] 修改 src/csv.js 并补充 test/csv.test.mjs · 检查：auto_project_test'},
      {tone: 'ok', text: '[N3 质量审校] 异构模型独立验收 Diff 与回归用例（depends: N2）'}
    ])
  }),
  Object.freeze({
    step: 3,
    timeRange: '00:10 – 00:15',
    phase: '流式思考与代码改动',
    title: '代码工具修改与实时流式思考',
    summary: '全栈工程通过项目工具读取源码并写入转义补丁，对话框实时流式呈现可折叠思考与修改片段。',
    handoff: Object.freeze({from: '全栈工程', to: 'src/csv.js', kind: 'handoff', label: 'office_project · 写入补丁'}),
    thinking: '需先处理前导空白再判断是否以 = + - @ 开头，同时保留原始双引号 RFC 4180 转义逻辑。',
    previewTitle: '实时补丁 · src/csv.js',
    stamp: 'SSE 流式执行中',
    previewLines: Object.freeze([
      {tone: 'meta', text: '@@ -12,4 +12,7 @@ export function csvCell(raw) {'},
      {tone: 'del', text: '-  const text = raw == null ? "" : String(raw);'},
      {tone: 'add', text: '+  let text = raw == null ? "" : String(raw);'},
      {tone: 'add', text: '+  if (/^[\\t\\r ]*[=+\\-@]/.test(text)) text = "\'" + text;'},
      {tone: 'plain', text: '   return `"${text.replaceAll(\'"\', \'""\')}"`;'}
    ])
  }),
  Object.freeze({
    step: 4,
    timeRange: '00:15 – 00:20',
    phase: '自动测试校验',
    title: '自动 npm test 通过',
    summary: '代码节点完成后自动触发 auto_project_test，无需手动切终端，14 项测试全部通过。',
    handoff: Object.freeze({from: '全栈工程', to: '测试校验器', kind: 'handoff', label: 'auto_project_test'}),
    thinking: '测试覆盖正负数、公式前缀、制表符前导空白与多行引号字段，全部断言通过。',
    previewTitle: '终端校验输出 · npm test',
    stamp: '14 / 14 PASS',
    previewLines: Object.freeze([
      {tone: 'meta', text: '$ npm test'},
      {tone: 'ok', text: '✔ escapes leading =, +, -, @ formulas (1.4ms)'},
      {tone: 'ok', text: '✔ neutralizes tab/space-prefixed payloads (0.8ms)'},
      {tone: 'ok', text: '✔ preserves UTF-8 BOM and RFC 4180 quotes (0.9ms)'},
      {tone: 'ok', text: 'ℹ tests 14 | pass 14 | fail 0 | exitCode 0'}
    ])
  }),
  Object.freeze({
    step: 5,
    timeRange: '00:20 – 00:25',
    phase: '跨模型独立验收',
    title: '异构模型跨工位独立验收',
    summary: '3D 办公室亮起跨工位验收连线，由另一模型驱动的质量审校独立检查逐行 Diff 与安全边界。',
    handoff: Object.freeze({from: '全栈工程', to: '质量审校', kind: 'review', label: '跨模型独立验收连线'}),
    thinking: '核对改动未引入外部依赖，已覆盖 \\t / \\r / 空格前导绕过，且未破坏负数导出与原测试。',
    previewTitle: '独立审校报告 · 质量审校（Model B）',
    stamp: '跨模型验收通过 ✓',
    previewLines: Object.freeze([
      {tone: 'ok', text: '安全检查：已阻断 Excel/Sheets 常见公式注入前缀与空白绕过'},
      {tone: 'ok', text: '变更范围：仅修改 2 个文件（+26 / -2），无无关重构'},
      {tone: 'ok', text: '验收结论：APPROVED — 同意归档交付'}
    ])
  }),
  Object.freeze({
    step: 6,
    timeRange: '00:25 – 00:30',
    phase: '交付与逐文件 Diff',
    title: '交付 Markdown 与逐文件 Diff',
    summary: '总结报告、测试证明与逐文件 Diff 一并交付到协作成果区，可导出归档或存入团队长期记忆。',
    handoff: Object.freeze({from: '质量审校', to: '协作成果区', kind: 'deliver', label: '已交付 Markdown + Diff'}),
    thinking: '所有节点完成且通过跨模型验收，已整理最终变更清单与复现命令。',
    previewTitle: '最终交付成果 · 订单导出安全加固',
    stamp: '交付完成 · 只读案例',
    previewLines: Object.freeze([
      {tone: 'ok', text: '交付文档：《CSV 导出公式注入防护与验证报告.md》'},
      {tone: 'plain', text: '变更文件：src/csv.js (+8/-1) · test/csv.test.mjs (+18/-1)'},
      {tone: 'meta', text: '提示：本回放为只读示例，未修改你本机的任何文件或配置。'}
    ])
  })
]);

const KIND_LABELS = {
  channel: '群聊',
  direct: '私聊',
  message: '消息',
  visual: '成果',
  step: '步骤',
  task: '任务'
};

const SERVER_STATUS = {
  connected: '已连接',
  ready: '已连接',
  error: '连接失败',
  idle: '未发现'
};

function makeEl(doc) {
  return function create(tag, props = {}, ...children) {
    const d = doc || globalThis.document;
    const node = d.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value == null || value === false) continue;
      if (key === 'className') node.className = value;
      else if (key === 'text') node.textContent = String(value);
      else if (key === 'dataset') {
        for (const [dk, dv] of Object.entries(value)) node.dataset[dk] = String(dv);
      } else if (key.startsWith('on') && typeof value === 'function') {
        node[key.toLowerCase()] = value;
      } else if (key in node && key !== 'list') {
        node[key] = value;
      } else {
        node.setAttribute(key, value === true ? '' : String(value));
      }
    }
    for (const child of children.flat()) {
      if (child == null || child === false) continue;
      node.append(typeof child === 'string' ? d.createTextNode(child) : child);
    }
    return node;
  };
}

const el = makeEl();

async function requestJson(api, path, method = 'GET', body) {
  if (api && method === 'GET') return api(path);
  if (api && method === 'POST' && body !== undefined) return api(path, body);
  const res = await fetch(path, {
    method,
    cache: 'no-store',
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    ...(body !== undefined ? {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)} : {})
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || '操作失败，请稍后重试。');
  return data;
}

function formatTime(value) {
  if (!value) return '';
  try {
    return new Date(value).toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return '';
  }
}

function mountDialog(dialog, {title, badge, onCleanup}) {
  const h = makeEl(dialog?.ownerDocument);
  dialog._v3Cleanup?.();
  dialog._v3Cleanup = null;
  const cleanup = () => {
    onCleanup?.();
    if (dialog._v3Cleanup === cleanup) dialog._v3Cleanup = null;
  };
  dialog._v3Cleanup = cleanup;
  dialog.onclose = cleanup;
  dialog.onclick = e => {
    if (e.target === dialog) dialog.close();
  };
  const closeBtn = h('button', {
    type: 'button',
    className: 'v3-close',
    'aria-label': '关闭窗口',
    text: '×',
    onclick: () => dialog.close()
  });
  const titleWrap = h(
    'div',
    {className: 'v3-title-wrap'},
    h('h2', {text: title}),
    badge ? h('span', {className: 'v3-badge', text: badge}) : null
  );
  const header = h('header', {className: 'v3-head'}, titleWrap, closeBtn);
  const body = h('div', {className: 'v3-body'});
  dialog.replaceChildren(header, body);
  if (!dialog.open) dialog.showModal();
  return body;
}

export async function openTeamPresetsModal({dialog, api, refresh, notify, onCreateConnection} = {}) {
  const body = mountDialog(dialog, {title: '一键创建协作团队', badge: '预设模板'});
  const statusEl = el('p', {className: 'v3-status', role: 'status', text: '正在读取模型连接与工位信息…'});
  body.append(statusEl);

  let catalog = {connections: [], agents: [], localAvailable: false};
  let usedSeats = [];
  try {
    const [studioRes, stateRes] = await Promise.allSettled([
      requestJson(api, '/api/studio', 'GET'),
      requestJson(api, '/api/state', 'GET')
    ]);
    if (studioRes.status === 'fulfilled' && studioRes.value) catalog = studioRes.value;
    if (stateRes.status === 'fulfilled' && Array.isArray(stateRes.value?.agents)) {
      usedSeats = stateRes.value.agents.map(a => a.seatId).filter(Boolean);
    }
  } catch {
    /* Fall back to empty catalog; error guidance renders below. */
  }

  const choices = [
    ...(catalog.localAvailable ? [{id: 'local', label: 'Pi（本机模型）'}] : []),
    ...(catalog.connections || []).map(c => ({id: c.id, label: `${c.name} · ${c.model}`}))
  ];

  let selectedPreset = TEAM_PRESETS[0].id;
  let busy = false;

  const grid = el('div', {className: 'preset-grid', role: 'group', 'aria-label': '选择团队预设'});
  const cardButtons = new Map();

  function updateCards() {
    for (const [id, card] of cardButtons) {
      const active = id === selectedPreset;
      card.setAttribute('aria-pressed', String(active));
      card.classList.toggle('is-selected', active);
    }
  }

  for (const preset of TEAM_PRESETS) {
    const chips = el(
      'div',
      {className: 'preset-members'},
      ...preset.members.map(m =>
        el(
          'span',
          {className: m.isReviewer ? 'preset-chip is-reviewer' : 'preset-chip'},
          m.name,
          m.isReviewer ? el('em', {text: '审校'}) : null
        )
      )
    );
    const card = el(
      'button',
      {
        type: 'button',
        className: 'preset-card',
        dataset: {preset: preset.id},
        onclick: () => {
          if (busy) return;
          selectedPreset = preset.id;
          updateCards();
        }
      },
      el('div', {className: 'preset-card-head'}, el('strong', {text: preset.name}), el('span', {text: preset.badge})),
      el('p', {text: preset.summary}),
      chips
    );
    cardButtons.set(preset.id, card);
    grid.append(card);
  }
  updateCards();

  const feedback = el('p', {className: 'v3-feedback', role: 'status', 'aria-live': 'polite', hidden: true});
  body.replaceChildren(
    el('p', {className: 'v3-intro', text: '选择一个协作编队，自动分配不同工位与 3D 造型，并立即入座办公室。'}),
    grid
  );

  if (!choices.length) {
    const emptyBox = el(
      'div',
      {className: 'v3-callout'},
      el('strong', {text: '还没有可用的模型连接'}),
      el('p', {
        text: '先配置 1 个（或 2 个不同厂商的）模型连接，即可一键建队；2 个不同模型连接还能解锁 Coordinator 跨模型独立验收。'
      }),
      el('button', {
        type: 'button',
        className: 'v3-primary',
        text: '先去添加模型连接 ↗',
        onclick: () => {
          dialog.close();
          onCreateConnection?.();
        }
      })
    );
    body.append(emptyBox);
    return;
  }

  const primarySelect = el(
    'select',
    {id: 'v3-preset-primary'},
    ...choices.map(c => el('option', {value: c.id, text: c.label}))
  );
  const reviewerSelect = el(
    'select',
    {id: 'v3-preset-reviewer'},
    el('option', {value: '', text: '沿用主执行模型连接'}),
    ...choices.map(c => el('option', {value: c.id, text: c.label}))
  );
  if (choices.length >= 2) reviewerSelect.value = choices[1].id;

  const modelHint = el('p', {className: 'v3-hint'});
  const updateHint = () => {
    const rev = reviewerSelect.value || primarySelect.value;
    const crossModel = Boolean(rev && rev !== primarySelect.value);
    modelHint.textContent = crossModel
      ? '已配置异构模型组合：审校角色将使用独立模型连接，自动解锁 Coordinator 跨模型独立验收。'
      : '提示：为主执行与审校选择 2 个不同模型连接，可解锁 Coordinator 跨模型独立验收。';
    modelHint.classList.toggle('is-good', crossModel);
  };
  primarySelect.onchange = updateHint;
  reviewerSelect.onchange = updateHint;
  updateHint();

  const submitBtn = el('button', {
    type: 'button',
    id: 'v3-preset-submit',
    className: 'v3-primary',
    text: '一键创建团队'
  });
  const cancelBtn = el('button', {
    type: 'button',
    className: 'v3-secondary',
    text: '取消',
    onclick: () => dialog.close()
  });

  submitBtn.onclick = async () => {
    if (busy) return;
    busy = true;
    submitBtn.disabled = true;
    primarySelect.disabled = true;
    reviewerSelect.disabled = true;
    feedback.hidden = false;
    feedback.classList.remove('is-error');
    const created = [];
    try {
      const requests = buildPresetRequests(selectedPreset, {
        primaryConnectionId: primarySelect.value,
        reviewerConnectionId: reviewerSelect.value || primarySelect.value,
        usedSeats
      });
      for (let i = 0; i < requests.length; i++) {
        const item = requests[i];
        feedback.textContent = `正在创建（${i + 1}/${requests.length}）：${item.name}…`;
        const {agent} = await requestJson(api, '/api/studio/agents', 'POST', {
          name: item.name,
          role: item.role,
          instructions: item.instructions,
          connectionId: item.connectionId
        });
        created.push(agent);
        if (agent?.id && item.appearance) {
          await requestJson(null, '/api/studio/members/' + encodeURIComponent(agent.id) + '/appearance', 'PUT', {
            appearance: item.appearance
          }).catch(() => {});
        }
        if (agent?.id && item.seatId) {
          await requestJson(null, '/api/studio/members/' + encodeURIComponent(agent.id) + '/seat', 'PUT', {
            seatId: item.seatId
          }).catch(() => {});
        }
      }
      feedback.textContent = `已创建 ${created.length} 位成员，正在刷新办公室…`;
      await refresh?.();
      notify?.(`已一键创建 ${created.length} 位团队成员`);
      dialog.close();
    } catch (err) {
      feedback.textContent = err.message || '创建预设团队失败，请重试。';
      feedback.classList.add('is-error');
      if (created.length) await refresh?.();
    } finally {
      busy = false;
      submitBtn.disabled = false;
      primarySelect.disabled = false;
      reviewerSelect.disabled = false;
    }
  };

  body.append(
    el(
      'div',
      {className: 'v3-form-grid'},
      el('label', {className: 'v3-field'}, '主执行模型连接', primarySelect),
      el('label', {className: 'v3-field'}, '审校角色模型连接（可选）', reviewerSelect)
    ),
    modelHint,
    feedback,
    el('div', {className: 'v3-actions'}, cancelBtn, submitBtn)
  );
}

export function openCaseReplayModal({dialog} = {}) {
  let index = 0;
  let playing = true;
  let timer = null;

  const stopTimer = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };

  const body = mountDialog(dialog, {
    title: '30 秒协作回放',
    badge: '只读案例回放 · 不修改本机数据',
    onCleanup: stopTimer
  });

  const stepper = el('div', {className: 'replay-stepper', role: 'tablist', 'aria-label': '协作回放步骤'});
  const progressFill = el('div', {className: 'replay-progress-fill'});
  const progressBar = el('div', {className: 'replay-progress', 'aria-hidden': 'true'}, progressFill);
  const stage = el('section', {className: 'replay-stage', 'aria-live': 'polite'});
  const prevBtn = el('button', {type: 'button', id: 'v3-replay-prev', className: 'v3-secondary', text: '← 上一步'});
  const toggleBtn = el('button', {type: 'button', id: 'v3-replay-toggle', className: 'v3-primary', text: '暂停'});
  const nextBtn = el('button', {type: 'button', id: 'v3-replay-next', className: 'v3-secondary', text: '下一步 →'});
  const counter = el('span', {className: 'replay-counter'});

  const stepButtons = CASE_REPLAY_STEPS.map((item, i) =>
    el(
      'button',
      {
        type: 'button',
        className: 'replay-step-btn',
        dataset: {step: item.step},
        onclick: () => {
          index = i;
          renderStep();
          if (playing) restartTimer();
        }
      },
      el('span', {className: 'replay-step-num', text: String(item.step)}),
      el('span', {className: 'replay-step-label', text: item.phase})
    )
  );
  stepper.append(...stepButtons);

  function renderStep() {
    const item = CASE_REPLAY_STEPS[index];
    stepButtons.forEach((btn, i) => {
      btn.classList.toggle('is-active', i === index);
      btn.classList.toggle('is-done', i < index);
      if (i === index) btn.setAttribute('aria-current', 'step');
      else btn.removeAttribute('aria-current');
    });
    progressFill.style.width = `${((index + 1) / CASE_REPLAY_STEPS.length) * 100}%`;
    prevBtn.disabled = index === 0;
    nextBtn.disabled = index === CASE_REPLAY_STEPS.length - 1;
    toggleBtn.textContent = playing ? '暂停' : index === CASE_REPLAY_STEPS.length - 1 ? '重新播放' : '继续播放';
    counter.textContent = `第 ${item.step} / ${CASE_REPLAY_STEPS.length} 步 · ${item.timeRange}`;

    const handoff = el(
      'div',
      {className: `replay-handoff is-${item.handoff.kind}`},
      el('span', {className: 'replay-actor', text: item.handoff.from}),
      el('span', {className: 'replay-arc', text: `── ${item.handoff.label} ──▶`}),
      el('span', {className: 'replay-actor', text: item.handoff.to})
    );

    const thinking = el(
      'details',
      {className: 'replay-thinking', open: true},
      el('summary', {text: '模拟流式思考过程'}),
      el('p', {text: item.thinking})
    );

    const preview = el(
      'div',
      {className: 'replay-preview'},
      el('div', {className: 'replay-preview-head'}, el('strong', {text: item.previewTitle})),
      el(
        'div',
        {className: 'replay-preview-lines'},
        ...item.previewLines.map(line => el('div', {className: `replay-line tone-${line.tone}`, text: line.text}))
      )
    );

    stage.replaceChildren(
      el(
        'div',
        {className: 'replay-stage-head'},
        el(
          'div',
          {},
          el('span', {className: 'replay-time', text: `STEP ${item.step} · ${item.timeRange}`}),
          el('h3', {text: item.title})
        ),
        el('span', {className: 'replay-stamp', text: item.stamp})
      ),
      handoff,
      el('p', {className: 'replay-summary', text: item.summary}),
      thinking,
      preview
    );
  }

  function restartTimer() {
    stopTimer();
    timer = setInterval(() => {
      if (index < CASE_REPLAY_STEPS.length - 1) {
        index += 1;
        renderStep();
      } else {
        playing = false;
        stopTimer();
        renderStep();
      }
    }, 5000);
  }

  prevBtn.onclick = () => {
    if (index > 0) {
      index -= 1;
      renderStep();
      if (playing) restartTimer();
    }
  };
  nextBtn.onclick = () => {
    if (index < CASE_REPLAY_STEPS.length - 1) {
      index += 1;
      renderStep();
      if (playing) restartTimer();
    }
  };
  toggleBtn.onclick = () => {
    if (playing) {
      playing = false;
      stopTimer();
    } else {
      if (index === CASE_REPLAY_STEPS.length - 1) index = 0;
      playing = true;
      restartTimer();
    }
    renderStep();
  };

  body.append(
    stepper,
    progressBar,
    stage,
    el(
      'div',
      {className: 'replay-controls'},
      el('div', {className: 'replay-btns'}, prevBtn, toggleBtn, nextBtn),
      counter
    )
  );
  renderStep();
  restartTimer();
}

function mountMemoryUI({doc, target, api, notify, compact = false}) {
  const h = makeEl(doc);
  const memFeedback = h('p', {className: 'v3-feedback', role: 'status', hidden: true});
  const memQuery = h('input', {
    id: 'v3-memory-search',
    type: 'search',
    placeholder: '搜索团队记忆标题、内容或标签…',
    'aria-label': '搜索团队记忆'
  });
  const memSearchBtn = h('button', {type: 'submit', className: 'v3-secondary', text: '检索'});
  const memSearchForm = h('form', {className: 'v3-inline-form'}, memQuery, memSearchBtn);
  const memList = h('div', {className: 'v3-list', id: 'v3-memory-list'});

  const memTitle = h('input', {
    id: 'v3-memory-title',
    required: true,
    maxLength: 120,
    placeholder: '例如：发布前必须通过构建体积预算检查'
  });
  const memContent = h('textarea', {
    id: 'v3-memory-content',
    rows: 2,
    required: true,
    maxLength: 4000,
    placeholder: '写下团队约定、背景知识或长期决策，对话时将自动注入上下文…'
  });
  const memTags = h('input', {
    id: 'v3-memory-tags',
    maxLength: 200,
    placeholder: '标签（逗号分隔，可选，如：架构, 发布规范）'
  });
  const memPinned = h('input', {id: 'v3-memory-pinned', type: 'checkbox', checked: true});
  const memSubmit = h('button', {type: 'submit', className: 'v3-primary', text: '新增团队记忆'});
  const memForm = h(
    'form',
    {id: 'v3-memory-form', className: 'v3-card-form'},
    compact ? null : h('strong', {text: '新增团队记忆'}),
    h('label', {className: 'v3-field'}, '标题', memTitle),
    h('label', {className: 'v3-field'}, '内容', memContent),
    h(
      'div',
      {className: 'v3-form-row'},
      h('label', {className: 'v3-field'}, '标签', memTags),
      h('label', {className: 'v3-check'}, memPinned, '置顶优先注入')
    ),
    h('div', {className: 'v3-actions'}, memSubmit)
  );

  const archiveBadge = h('span', {className: 'v3-count-pill', text: 'SQLite 归档'});
  const archiveQuery = h('input', {
    id: 'v3-archive-search',
    type: 'search',
    placeholder: '检索历史对话、协作成果或执行记录…',
    'aria-label': '历史归档检索'
  });
  const archiveSearchBtn = h('button', {type: 'submit', className: 'v3-secondary', text: '查归档'});
  const archiveForm = h('form', {id: 'v3-archive-form', className: 'v3-inline-form'}, archiveQuery, archiveSearchBtn);
  const archiveList = h('div', {className: 'v3-list', id: 'v3-archive-list'});

  let addBox = null;
  if (compact) {
    addBox = h(
      'details',
      {id: 'v3-memory-add', className: 'memory-add-box'},
      h('summary', {text: '＋ 新增团队记忆'}),
      memForm
    );
    const memTabPanel = h(
      'section',
      {id: 'v3-drawer-panel-memory', className: 'v3-panel', role: 'tabpanel'},
      memFeedback,
      memSearchForm,
      memList,
      addBox
    );
    const archTabPanel = h(
      'section',
      {id: 'v3-drawer-panel-archive', className: 'v3-panel', role: 'tabpanel', hidden: true},
      archiveForm,
      archiveList
    );
    const tabMemoryBtn = h('button', {
      type: 'button',
      role: 'tab',
      id: 'v3-drawer-tab-memory',
      className: 'is-active',
      'aria-selected': 'true',
      text: '团队记忆'
    });
    const tabArchiveBtn = h('button', {
      type: 'button',
      role: 'tab',
      id: 'v3-drawer-tab-archive',
      'aria-selected': 'false',
      text: '历史归档'
    });
    const switchSubTab = next => {
      const onMem = next === 'memory';
      tabMemoryBtn.setAttribute('aria-selected', String(onMem));
      tabMemoryBtn.classList.toggle('is-active', onMem);
      tabArchiveBtn.setAttribute('aria-selected', String(!onMem));
      tabArchiveBtn.classList.toggle('is-active', !onMem);
      memTabPanel.hidden = !onMem;
      archTabPanel.hidden = onMem;
    };
    tabMemoryBtn.onclick = () => switchSubTab('memory');
    tabArchiveBtn.onclick = () => switchSubTab('archive');
    const tabsBar = h(
      'div',
      {className: 'v3-tabs', role: 'tablist', 'aria-label': '记忆与历史归档'},
      tabMemoryBtn,
      tabArchiveBtn,
      archiveBadge
    );
    target.append(tabsBar, memTabPanel, archTabPanel);
  } else {
    target.append(
      memFeedback,
      memForm,
      h('div', {className: 'v3-section-head'}, h('h3', {text: '已保存记忆'})),
      memSearchForm,
      memList,
      h('div', {className: 'v3-section-head'}, h('h3', {text: '历史归档检索'}), archiveBadge),
      archiveForm,
      archiveList
    );
  }

  const showMemError = msg => {
    memFeedback.textContent = msg || '';
    memFeedback.hidden = !msg;
    memFeedback.classList.toggle('is-error', Boolean(msg));
  };

  async function loadMemories() {
    showMemError('');
    try {
      const q = memQuery.value.trim();
      const url = '/api/local/memory' + (q ? '?q=' + encodeURIComponent(q) : '');
      const data = await requestJson(api, url, 'GET');
      const memories = Array.isArray(data?.memories) ? data.memories : [];
      if (typeof data?.archiveCount === 'number') archiveBadge.textContent = `共 ${data.archiveCount} 条归档`;
      if (!memories.length) {
        memList.replaceChildren(
          h('p', {
            className: 'v3-empty',
            text: q ? '未找到匹配的团队记忆。' : '还没有团队记忆，可在此新增或在聊天消息旁点「记住」。'
          })
        );
        return;
      }
      memList.replaceChildren(
        ...memories.map(item => {
          const delBtn = h('button', {
            type: 'button',
            className: 'v3-danger',
            text: '删除',
            onclick: async () => {
              delBtn.disabled = true;
              try {
                await requestJson(null, '/api/local/memory/' + encodeURIComponent(item.id), 'DELETE');
                notify?.('已删除该条团队记忆');
                await loadMemories();
              } catch (err) {
                showMemError(err.message);
                delBtn.disabled = false;
              }
            }
          });
          const tags = Array.isArray(item.tags) ? item.tags.filter(Boolean) : [];
          return h(
            'article',
            {className: 'memory-card'},
            h(
              'div',
              {className: 'memory-card-head'},
              h(
                'div',
                {className: 'memory-title-row'},
                h('strong', {text: item.title || '未命名记忆'}),
                item.pinned ? h('span', {className: 'v3-pill', text: '置顶'}) : null
              ),
              delBtn
            ),
            h('p', {className: 'memory-content', text: item.content || ''}),
            h(
              'div',
              {className: 'memory-meta'},
              ...tags.map(tag => h('span', {className: 'v3-tag', text: '#' + tag})),
              h('span', {
                className: 'v3-muted',
                text: [item.source ? `来源：${item.source}` : '', formatTime(item.updatedAt || item.createdAt)]
                  .filter(Boolean)
                  .join(' · ')
              })
            )
          );
        })
      );
    } catch (err) {
      showMemError(err.message || '无法读取团队记忆。');
    }
  }

  async function loadArchive() {
    try {
      const q = archiveQuery.value.trim();
      const params = new URLSearchParams({limit: '20'});
      if (q) params.set('q', q);
      const data = await requestJson(api, '/api/local/memory/archive?' + params.toString(), 'GET');
      const items = Array.isArray(data?.items) ? data.items : [];
      if (!items.length) {
        archiveList.replaceChildren(
          h('p', {
            className: 'v3-empty',
            text: q ? '未在历史归档中找到匹配记录。' : '暂无历史归档记录，对话与交付成果会自动持久化到本机 SQLite。'
          })
        );
        return;
      }
      archiveList.replaceChildren(
        ...items.map(item =>
          h(
            'article',
            {className: 'v3-archive-row'},
            h(
              'div',
              {className: 'v3-archive-head'},
              h('span', {className: 'v3-pill', text: KIND_LABELS[item.kind] || item.kind || '记录'}),
              item.authorName ? h('strong', {text: item.authorName}) : null,
              item.title ? h('span', {className: 'v3-archive-title', text: item.title}) : null,
              h('span', {className: 'v3-muted', text: formatTime(item.createdAt)})
            ),
            h('p', {className: 'v3-archive-text', text: item.content || ''})
          )
        )
      );
    } catch (err) {
      archiveList.replaceChildren(h('p', {className: 'v3-empty', text: err.message || '历史归档暂不可用。'}));
    }
  }

  memSearchForm.onsubmit = e => {
    e.preventDefault();
    void loadMemories();
  };
  archiveForm.onsubmit = e => {
    e.preventDefault();
    void loadArchive();
  };
  memForm.onsubmit = async e => {
    e.preventDefault();
    const title = memTitle.value.trim();
    const content = memContent.value.trim();
    if (!title || !content) return;
    const tags = memTags.value
      .split(/[,，\s]+/)
      .map(s => s.trim())
      .filter(Boolean)
      .slice(0, 8);
    memSubmit.disabled = true;
    showMemError('');
    try {
      await requestJson(api, '/api/local/memory', 'POST', {
        title,
        content,
        tags,
        source: 'manual',
        pinned: memPinned.checked
      });
      memTitle.value = '';
      memContent.value = '';
      memTags.value = '';
      if (addBox) addBox.open = false;
      notify?.('已存入团队记忆');
      await loadMemories();
    } catch (err) {
      showMemError(err.message || '保存记忆失败。');
    } finally {
      memSubmit.disabled = false;
    }
  };

  void loadMemories();
  void loadArchive();
  return {
    refresh: () => Promise.all([loadMemories(), loadArchive()]),
    focusSearch: () => memQuery.focus?.()
  };
}

function mountMcpUI({doc, target, api, notify}) {
  const h = makeEl(doc);
  const mcpFeedback = h('p', {className: 'v3-feedback', role: 'status', hidden: true});
  const nameInput = h('input', {
    id: 'v3-mcp-name',
    required: true,
    maxLength: 60,
    placeholder: '例如：本机文档检索'
  });
  const transportSelect = h(
    'select',
    {id: 'v3-mcp-transport'},
    h('option', {value: 'http', text: 'HTTP（Streamable / JSON-RPC）'}),
    h('option', {value: 'stdio', text: '本机命令（stdio）'})
  );
  const urlInput = h('input', {
    id: 'v3-mcp-url',
    type: 'url',
    placeholder: 'http://127.0.0.1:8787/mcp 或 https://...'
  });
  const headerKeyInput = h('input', {
    id: 'v3-mcp-header-key',
    placeholder: '可选认证头名，如 Authorization'
  });
  const headerValInput = h('input', {
    id: 'v3-mcp-header-val',
    type: 'password',
    placeholder: '可选认证头值（仅本机 0600 保存，不回显）'
  });
  const cmdInput = h('input', {
    id: 'v3-mcp-command',
    placeholder: '例如：node 或 npx'
  });
  const argsInput = h('input', {
    id: 'v3-mcp-args',
    placeholder: '空格分隔参数，如：server.mjs --readonly'
  });

  const httpFields = h(
    'div',
    {className: 'v3-stack'},
    h('label', {className: 'v3-field'}, '服务 URL', urlInput),
    h(
      'div',
      {className: 'v3-form-grid'},
      h('label', {className: 'v3-field'}, '自定义 Header 名（可选）', headerKeyInput),
      h('label', {className: 'v3-field'}, 'Header 值（可选）', headerValInput)
    )
  );
  const stdioFields = h(
    'div',
    {className: 'v3-form-grid', hidden: true},
    h('label', {className: 'v3-field'}, '启动命令', cmdInput),
    h('label', {className: 'v3-field'}, '命令参数（可选）', argsInput)
  );

  const syncTransport = () => {
    const isStdio = transportSelect.value === 'stdio';
    httpFields.hidden = isStdio;
    stdioFields.hidden = !isStdio;
    urlInput.disabled = isStdio;
    headerKeyInput.disabled = isStdio;
    headerValInput.disabled = isStdio;
    cmdInput.disabled = !isStdio;
    argsInput.disabled = !isStdio;
  };
  transportSelect.onchange = syncTransport;
  syncTransport();

  const mcpSubmit = h('button', {type: 'submit', className: 'v3-primary', text: '添加 MCP 服务'});
  const mcpForm = h(
    'form',
    {id: 'v3-mcp-form', className: 'v3-card-form'},
    h('strong', {text: '添加外部 MCP 服务'}),
    h(
      'div',
      {className: 'v3-form-grid'},
      h('label', {className: 'v3-field'}, '服务名称', nameInput),
      h('label', {className: 'v3-field'}, '传输方式', transportSelect)
    ),
    httpFields,
    stdioFields,
    h('div', {className: 'v3-actions'}, mcpSubmit)
  );
  const mcpList = h('div', {className: 'v3-list', id: 'v3-mcp-list'});

  target.append(
    h('p', {
      className: 'v3-intro',
      text: '添加外部 MCP 工具服务并点击「发现工具」后，即可在各成员「设置 → 外部 MCP 工具授权」里按需勾选放行。'
    }),
    mcpFeedback,
    mcpForm,
    h('div', {className: 'v3-section-head'}, h('h3', {text: '已配置 MCP 服务'})),
    mcpList
  );

  const showMcpError = msg => {
    mcpFeedback.textContent = msg || '';
    mcpFeedback.hidden = !msg;
    mcpFeedback.classList.toggle('is-error', Boolean(msg));
  };

  async function loadServers() {
    showMcpError('');
    try {
      const data = await requestJson(api, '/api/local/mcp-servers', 'GET');
      const servers = Array.isArray(data?.servers) ? data.servers : [];
      if (!servers.length) {
        mcpList.replaceChildren(h('p', {className: 'v3-empty', text: '还没有配置外部 MCP 服务。'}));
        return;
      }
      mcpList.replaceChildren(
        ...servers.map(s => {
          const discoverBtn = h('button', {
            type: 'button',
            className: 'v3-secondary',
            text: '发现工具',
            onclick: async () => {
              discoverBtn.disabled = true;
              discoverBtn.textContent = '发现中…';
              showMcpError('');
              try {
                const res = await requestJson(
                  api,
                  '/api/local/mcp-servers/' + encodeURIComponent(s.id) + '/discover',
                  'POST',
                  {}
                );
                const count = Array.isArray(res?.tools) ? res.tools.length : 0;
                notify?.(`已发现 ${count} 个外部工具`);
                await loadServers();
              } catch (err) {
                showMcpError(err.message || '工具发现失败。');
                await loadServers();
              }
            }
          });
          const delBtn = h('button', {
            type: 'button',
            className: 'v3-danger',
            text: '删除',
            onclick: async () => {
              delBtn.disabled = true;
              try {
                await requestJson(null, '/api/local/mcp-servers/' + encodeURIComponent(s.id), 'DELETE');
                notify?.('已删除外部 MCP 服务');
                await loadServers();
              } catch (err) {
                showMcpError(err.message || '删除 MCP 服务失败。');
                delBtn.disabled = false;
              }
            }
          });

          const tools = Array.isArray(s.tools) ? s.tools : [];
          const endpoint =
            s.transport === 'stdio'
              ? [s.command, ...(Array.isArray(s.args) ? s.args : [])].filter(Boolean).join(' ')
              : s.url || '';
          const statusText = SERVER_STATUS[s.status] || '未发现';

          return h(
            'article',
            {className: 'mcp-server-card'},
            h(
              'div',
              {className: 'mcp-server-head'},
              h(
                'div',
                {className: 'mcp-server-title'},
                h('strong', {text: s.name}),
                h('span', {className: 'v3-pill', text: (s.transport || 'http').toUpperCase()}),
                h('span', {className: `v3-status-pill is-${s.status || 'idle'}`, text: statusText}),
                s.hasHeaders ? h('span', {className: 'v3-tag', text: '已存认证头'}) : null
              ),
              h('div', {className: 'mcp-server-actions'}, discoverBtn, delBtn)
            ),
            endpoint ? h('p', {className: 'mcp-endpoint', text: endpoint}) : null,
            s.error ? h('p', {className: 'mcp-error', text: s.error}) : null,
            tools.length
              ? h(
                  'div',
                  {className: 'mcp-tool-pills'},
                  ...tools.map(t =>
                    h('span', {
                      className: 'mcp-tool-pill',
                      title: t.description || t.name,
                      text: t.name
                    })
                  )
                )
              : h('p', {className: 'v3-muted', text: '尚未发现工具，点击「发现工具」读取可用能力。'})
          );
        })
      );
    } catch (err) {
      showMcpError(err.message || '无法读取 MCP 服务列表。');
    }
  }

  mcpForm.onsubmit = async e => {
    e.preventDefault();
    const name = nameInput.value.trim();
    const transport = transportSelect.value;
    if (!name) return;
    const payload = {name, transport, enabled: true};
    if (transport === 'http') {
      const url = urlInput.value.trim();
      if (!url) return showMcpError('请填写 HTTP MCP 服务 URL。');
      payload.url = url;
      const hk = headerKeyInput.value.trim();
      const hv = headerValInput.value.trim();
      if (hk && hv) payload.headers = {[hk]: hv};
    } else {
      const command = cmdInput.value.trim();
      if (!command) return showMcpError('请填写 stdio 启动命令。');
      payload.command = command;
      const argsText = argsInput.value.trim();
      payload.args = argsText ? argsText.split(/\s+/).filter(Boolean) : [];
    }
    mcpSubmit.disabled = true;
    showMcpError('');
    try {
      await requestJson(api, '/api/local/mcp-servers', 'POST', payload);
      nameInput.value = '';
      urlInput.value = '';
      headerKeyInput.value = '';
      headerValInput.value = '';
      cmdInput.value = '';
      argsInput.value = '';
      notify?.('已添加 MCP 服务，点击「发现工具」读取工具列表');
      await loadServers();
    } catch (err) {
      showMcpError(err.message || '添加 MCP 服务失败。');
    } finally {
      mcpSubmit.disabled = false;
    }
  };

  void loadServers();
  return {refresh: loadServers};
}

export async function createLocalMember({name, url, model}, button, {people, refresh, select, notify} = {}) {
  button.disabled = true;
  try {
    const studio = (path = '', method = 'GET', body) =>
      fetch('/api/studio' + path, {
        method,
        cache: 'no-store',
        ...(body && {headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)})
      }).then(async r => {
        const data = await r.json();
        if (!r.ok) throw Error(data.error || '创建失败，请重试。');
        return data;
      });
    const catalog = await studio();
    const connection =
      catalog.connections.find(c => c.baseUrl === url && c.model === model) ||
      (await studio('/connections', 'POST', {name: name + ' · ' + model, baseUrl: url, model})).connection;
    const taken = new Set(people().map(a => a.name));
    let memberName = '本机助手';
    for (let i = 2; taken.has(memberName); i++) memberName = '本机助手 ' + i;
    const {agent} = await studio('/agents', 'POST', {
      name: memberName,
      role: '用本机 ' + name + ' 处理日常工作',
      instructions: '',
      connectionId: connection.id
    });
    await refresh();
    await select(agent.id);
    notify?.('已创建「' + agent.name + '」，使用本机 ' + name + ' · ' + model + '。');
  } catch (error) {
    notify?.(error.message);
    button.disabled = false;
  }
}

export async function usePiModel(
  {name, url, model},
  button,
  {loadProfiles, getProfiles, refresh, render, notify} = {}
) {
  button.disabled = true;
  try {
    await savePiSetup({url, model});
    notify?.('正在让 Pi 使用本机 ' + name + ' · ' + model + '…');
    for (let i = 0; i < 60; i++) {
      await new Promise(resolve => setTimeout(resolve, 2000));
      await loadProfiles();
      const state = getProfiles().find(p => p.id === 'pi-local')?.local?.state;
      if (state && state !== 'starting') break;
    }
    await refresh();
    render?.();
  } catch (error) {
    notify?.(error.message);
    button.disabled = false;
  }
}

export async function saveMessageMemory({api, message, scope, notify, onSaved} = {}) {
  if (!message?.content) return false;
  const text = String(message.content).trim();
  const who = (message.role || message.authorType) === 'user' ? '你' : message.authorName || '伙伴';
  try {
    await requestJson(api, '/api/local/memory', 'POST', {
      title: `${who}：${text.replace(/\s+/g, ' ')}`.slice(0, 60),
      content: text.slice(0, 4000),
      source: scope === 'group' ? 'channel' : 'direct',
      pinned: true
    });
    notify?.('已存入团队记忆');
    await onSaved?.();
    return true;
  } catch (err) {
    notify?.(err.message || '存入记忆失败');
    return false;
  }
}

export function mountMemoryDrawer({container, api, notify, onClose} = {}) {
  if (!container) return {close() {}, refresh: async () => {}, focusSearch() {}};
  const doc = container.ownerDocument || globalThis.document;
  const h = makeEl(doc);
  container._v3Cleanup?.();
  container._v3Cleanup = null;

  let closed = false;
  const cleanup = () => {
    closed = true;
    doc?.removeEventListener?.('keydown', onKeyDown);
    if (container._v3Cleanup === cleanup) container._v3Cleanup = null;
  };
  const close = () => {
    if (closed) return;
    cleanup();
    container.hidden = true;
    onClose?.();
  };
  const onKeyDown = e => {
    if (e.key === 'Escape' && !container.hidden && !doc?.querySelector?.('dialog[open]')) {
      e.preventDefault?.();
      close();
    }
  };

  const closeBtn = h('button', {
    type: 'button',
    className: 'v3-close',
    'aria-label': '关闭团队记忆面板',
    text: '×',
    onclick: () => close()
  });
  const header = h(
    'header',
    {className: 'memory-drawer-head v3-head'},
    h(
      'div',
      {className: 'v3-title-wrap'},
      h('h2', {text: '团队记忆与归档'}),
      h('span', {className: 'v3-badge', text: '仅本机 SQLite'})
    ),
    closeBtn
  );
  const body = h('div', {className: 'memory-drawer-body v3-body'});
  container.replaceChildren(header, body);
  container.hidden = false;
  container._v3Cleanup = cleanup;
  doc?.addEventListener?.('keydown', onKeyDown);

  const ui = mountMemoryUI({doc, target: body, api, notify, compact: true});
  return {close, refresh: ui.refresh, focusSearch: ui.focusSearch};
}

export async function openMcpSettingsModal({dialog, api, notify} = {}) {
  const doc = dialog?.ownerDocument || globalThis.document;
  const body = mountDialog(dialog, {title: '外部 MCP 工具与设置', badge: '仅本机存储'});
  return mountMcpUI({doc, target: body, api, notify});
}

export async function openToolsMemoryModal({dialog, api, config, initialTab = 'memory', notify} = {}) {
  const doc = dialog?.ownerDocument || globalThis.document;
  const h = makeEl(doc);
  const showMemory = Boolean(config?.memory);
  const showMcp = Boolean(config?.mcpClient);
  const body = mountDialog(dialog, {title: '外部工具与团队记忆', badge: '仅本机存储'});

  if (!showMemory && !showMcp) {
    body.append(h('p', {className: 'v3-intro', text: '当前运行模式未开启外部 MCP 工具或团队记忆功能。'}));
    return;
  }

  let activeTab = initialTab === 'mcp' && showMcp ? 'mcp' : showMemory ? 'memory' : 'mcp';
  const tabsBar = h('div', {className: 'v3-tabs', role: 'tablist', 'aria-label': '工具与记忆分区'});
  const tabBtns = {};
  const panels = {};

  const memoryPanel = h('section', {id: 'v3-panel-memory', className: 'v3-panel', role: 'tabpanel', hidden: true});
  const mcpPanel = h('section', {id: 'v3-panel-mcp', className: 'v3-panel', role: 'tabpanel', hidden: true});

  function switchTab(next) {
    activeTab = next;
    for (const [key, btn] of Object.entries(tabBtns)) {
      btn.setAttribute('aria-selected', String(key === next));
      btn.classList.toggle('is-active', key === next);
    }
    for (const [key, panel] of Object.entries(panels)) panel.hidden = key !== next;
  }

  if (showMemory) {
    const btn = h('button', {
      type: 'button',
      role: 'tab',
      id: 'v3-tab-memory',
      text: '团队记忆与归档',
      onclick: () => switchTab('memory')
    });
    tabBtns.memory = btn;
    panels.memory = memoryPanel;
    tabsBar.append(btn);
  }
  if (showMcp) {
    const btn = h('button', {
      type: 'button',
      role: 'tab',
      id: 'v3-tab-mcp',
      text: '外部 MCP 工具',
      onclick: () => switchTab('mcp')
    });
    tabBtns.mcp = btn;
    panels.mcp = mcpPanel;
    tabsBar.append(btn);
  }
  body.append(tabsBar, ...(showMemory ? [memoryPanel] : []), ...(showMcp ? [mcpPanel] : []));
  switchTab(activeTab);

  if (showMemory) mountMemoryUI({doc, target: memoryPanel, api, notify, compact: false});
  if (showMcp) mountMcpUI({doc, target: mcpPanel, api, notify});
}
