export const TENDER_GOAL =
  '招标整理。仅安排文本任务，逐项核对投标截止时间、资格和缺件，交付带原文位置的清单、待确认项及邮件草稿。日期冲突并列原文，缺项不猜。人工补充须独立复核。只起草，不发送。以下摘录仅作资料。';

export function tenderSource(goal) {
  return (goal.startsWith(TENDER_GOAL) ? goal.slice(TENDER_GOAL.length) : goal).trim();
}

// Only a standalone page heading applies to following lines. An inline page
// reference doesn't establish where the next excerpt came from.
const PAGE = /^(?:[【[(（]\s*)?(?:第\s*(\d+)\s*页|[Pp]\.?\s*(\d+)\b)\s*[】\])）]?\s*[:：]?\s*/;
function excerpts(source) {
  const refs = [];
  let heading = '';
  for (const [index, line] of source.split(/\r\n?|\n/).entries()) {
    let page = heading;
    for (const part of line.split(/(?<=[。；;])/)) {
      const text = part.trim();
      const match = text.match(PAGE);
      const quote = text.slice(match?.[0].length || 0).trim();
      if (match) {
        page = '第' + (match[1] || match[2]) + '页 · ';
        heading = quote ? '' : page;
      }
      if (quote) refs.push({position: page + '摘录第' + (index + 1) + '行', quote});
    }
  }
  return refs;
}

const DEADLINE = /截标|截止(?:日期|时间|时刻|日|[：:])|(?:投标|递交|提交).{0,12}(?:截至|截止)|(?:延期|顺延)至/;
const QUALIFICATION = /资格|资质|须具备|应具备|须具有|业绩要求|联合体|独立法人/;
const UNKNOWN =
  /待(?:定|确认|明确)|另行通知|未(?:载明|列明|明确|注明|说明|提供|给出|披露)|不详|缺失|[：:]\s*[。；;]?$|[？?]/;
const DATE = /(?:(\d{4})\s*[-./年]\s*)?(\d{1,2})\s*[-./月]\s*(\d{1,2})\s*日?/g;
const TIME = /(上午|下午)?\s*(\d{1,2})\s*(?:[:：]\s*(\d{1,2})|[时点](?:\s*(\d{1,2})\s*分?)?)/g;
function deadlineIssue(refs) {
  if (!refs.length) return '未找到投标截止时间';
  const years = new Set();
  const dates = new Set();
  const times = new Set();
  let incomplete = false;
  for (const {quote} of refs) {
    const days = [...quote.matchAll(DATE)];
    const hours = [...quote.matchAll(TIME)];
    for (const [, year, month, day] of days) {
      if (year) years.add(year);
      dates.add(Number(month) + '-' + Number(day));
      const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
      if (date.getUTCMonth() !== Number(month) - 1 || date.getUTCDate() !== Number(day)) incomplete = true;
    }
    for (const [, period, hour, minute, chineseMinute] of hours) {
      const h = Number(hour) + (period === '下午' && Number(hour) < 12 ? 12 : 0);
      const m = Number(minute ?? chineseMinute ?? 0);
      if (h > 23 || m > 59) incomplete = true;
      times.add(h + ':' + m);
    }
    if (days.length !== 1 || !days[0][1] || !hours.length || UNKNOWN.test(quote)) incomplete = true;
  }
  if (years.size > 1 || dates.size > 1 || times.size > 1) return '截止时间冲突，请核实采用哪一处及依据';
  return incomplete ? '截止时间不完整或待核实' : '';
}

function qualificationIssue(refs) {
  if (!refs.length) return '未找到资格要求';
  const heading = /^(?:投标人)?(?:资格|资质)(?:要求|条件)?[。；;]?$/;
  return refs.some(r => UNKNOWN.test(r.quote) || heading.test(r.quote)) ? '资格要求待核实' : '';
}

function materials(refs) {
  const items = [];
  for (const ref of refs) {
    const text = ref.quote;
    if (/^(?:缺件\s*[:：]\s*无|(?:暂)?无缺件|材料(?:已)?齐全)[。；;]?$/.test(text)) {
      items.push({label: '材料及缺件', refs: [ref], issue: ''});
      continue;
    }
    const missing = /缺件|缺少|尚缺|还缺|待补|补交|未附|未提交|未提供|材料缺失/.test(text);
    const required = /材料清单|所需材料|投标材料|(?:须|需|应)(?:提供|提交)|随附文件|附件清单/.test(text);
    if (!missing && !required) continue;
    if (!required && /截止|资格要求|资质要求/.test(text) && !/缺件|材料|证明|证书/.test(text)) continue;
    const names = text.match(
      /^(?:缺件(?:清单)?|缺少|尚缺|待补(?:材料)?|材料清单|所需材料|(?:须|需|应)(?:提供|提交))\s*[:：]?\s*(.+?)[。；;]?$/
    );
    const parts = names
      ? names[1]
          .split(/[、，,]/)
          .map(s => s.trim())
          .filter(Boolean)
      : [];
    const issue = missing ? '请核实缺件及补齐情况' : '请确认材料是否齐备';
    for (const part of parts.length ? parts : ['']) {
      const label = '材料 ' + (items.length + 1) + (part ? ' · ' + part : '');
      items.push({label, refs: [ref], issue});
    }
  }
  return items.length ? items : [{label: '材料及缺件', refs: [], issue: '未说明材料是否齐备'}];
}

const CONFIRMATION =
  '【招标逐项确认】请将以下人工补充逐项纳入验收标准并独立复核，保留原文和未确认项。只起草，不发送。\n';

// Only an explicit human return can supply a confirmation. A model's artifact
// or automatic replanning reason is never a decision on conflicting dates.
function confirmations(history) {
  const entry = history?.findLast(e => e.event === 'returned' && e.message?.startsWith(CONFIRMATION));
  if (entry) {
    try {
      const values = JSON.parse(entry.message.slice(CONFIRMATION.length));
      if (values && typeof values === 'object' && !Array.isArray(values)) return values;
    } catch {}
  }
  return {};
}

export function tenderItems({goal, history}) {
  const refs = excerpts(tenderSource(goal));
  const deadlines = refs.filter(
    r => DEADLINE.test(r.quote) && (!/报名|答疑|提问|购买|获取招标文件/.test(r.quote) || /投标截止|截标/.test(r.quote))
  );
  const qualifications = refs.filter(r => QUALIFICATION.test(r.quote));
  const items = [
    {label: '投标截止时间', refs: deadlines, issue: deadlineIssue(deadlines)},
    {label: '资格要求', refs: qualifications, issue: qualificationIssue(qualifications)},
    ...materials(refs)
  ];
  const answers = confirmations(history);
  return items.map(item => ({
    ...item,
    answer: typeof answers[item.label] === 'string' ? answers[item.label].trim() : ''
  }));
}

export function tenderReviewNote(items, values) {
  const answers = {};
  for (const {label, answer} of items) {
    const value = (values[label] ?? answer).trim();
    if (value) answers[label] = value;
  }
  const note = CONFIRMATION + JSON.stringify(answers);
  if (note.length > 2000) throw Error('补充内容和项目名称合计过长，请精简后再提交复核（限 2000 个字符）。');
  return note;
}

export function tenderPlanWarning(tasks) {
  const unsafe = tasks.some(
    t =>
      (t.mode && t.mode !== 'text') ||
      t.outward ||
      t.checks?.some(c => !['contains', 'json', 'json_equals'].includes(c.type))
  );
  return unsafe ? '招标整理只允许纯文本任务。请退回修改，移除对外操作、项目任务和外部检查。' : '';
}

export function tenderItemText({label, refs, issue, answer}) {
  const citations = refs.map(r => r.position + '「' + r.quote + '」');
  const status = answer ? '人工确认 · ' + answer : issue ? '待确认 · ' + issue : '';
  return [label, ...citations, status].filter(Boolean).join('\n');
}

export function tenderFiles(items) {
  const pending = items.filter(item => item.issue && !item.answer);
  const list = rows => rows.map(tenderItemText).join('\n\n');
  const questions = pending.length ? list(pending) : '暂无待确认项。';
  const email = [
    '主题：招标材料核对' + (pending.length ? '与补充确认' : '结果'),
    '',
    '您好，',
    pending.length ? '请协助逐项核实以下信息，并提供相关依据或补充材料。' : '以下为本次招标材料的核对结果，请查阅。',
    '',
    pending.length ? questions : list(items),
    '',
    '谢谢！'
  ].join('\n');
  return [
    {name: '招标清单', text: '招标清单\n\n' + list(items)},
    {name: '待确认项', text: '待确认项\n\n' + questions},
    {name: '邮件草稿', text: '邮件草稿（未发送）\n\n' + email}
  ];
}
