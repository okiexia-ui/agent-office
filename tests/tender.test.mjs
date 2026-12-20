import assert from 'node:assert/strict';
import test from 'node:test';
import {
  TENDER_GOAL,
  tenderFiles,
  tenderItems,
  tenderItemText,
  tenderPlanWarning,
  tenderReviewNote
} from '../public/tender.js';

const source = [
  '第 1 页 报名截止时间为 2027-03-01 12:00。',
  '【第 2 页】',
  '投标截止时间为 2027 年 3 月 5 日 10:00。',
  '投标人须具备水文测报乙级资质；不接受联合体。',
  'P.8：投标文件递交截止时间为 2027-03-06 09:30。',
  '第 9 页 缺件：授权委托书、近三年业绩证明。'
].join('\r\n');

test('conflicting deadlines retain both original passages and locations without picking a winner', () => {
  const [deadline, qualification, first, second] = tenderItems({goal: TENDER_GOAL + '\n\n' + source});
  assert.match(deadline.issue, /冲突/);
  assert.equal(deadline.answer, '');
  assert.deepEqual(deadline.refs, [
    {position: '第2页 · 摘录第3行', quote: '投标截止时间为 2027 年 3 月 5 日 10:00。'},
    {position: '第8页 · 摘录第5行', quote: '投标文件递交截止时间为 2027-03-06 09:30。'}
  ]);
  assert.equal(qualification.issue, '');
  assert.match(tenderItemText(qualification), /第2页 · 摘录第4行「投标人须具备水文测报乙级资质；」/);
  assert.match(tenderItemText(qualification), /不接受联合体/);
  assert.match(first.label, /授权委托书/);
  assert.match(second.label, /近三年业绩证明/);
  for (const item of [first, second]) {
    assert.match(item.issue, /缺件/);
    assert.deepEqual(item.refs, [{position: '第9页 · 摘录第6行', quote: '缺件：授权委托书、近三年业绩证明。'}]);
  }
});

test('matching dates in different formats agree, but a changed time on the same day conflicts', () => {
  const goal = '第1页 投标截止时间 2027-03-05 09:00\n第2页 截标时间为2027年3月5日9时00分';
  assert.equal(tenderItems({goal})[0].issue, '');
  assert.match(tenderItems({goal: goal.replace('9时', '10时')})[0].issue, /冲突/);
  assert.match(tenderItems({goal: goal.replace('9时00分', '10时')})[0].issue, /冲突/);
  assert.match(tenderItems({goal: '投标截止日期为3月5日'})[0].issue, /不完整/);
  assert.match(tenderItems({goal: '截至投标截止时间 2027-02-29 10:00'})[0].issue, /待核实/);
  assert.match(tenderItems({goal: '投标截止时间 2027-03-05 26:00'})[0].issue, /待核实/);
  assert.match(tenderItems({goal: goal.replace('2027年', '')})[0].issue, /不完整/);
  assert.match(tenderItems({goal: goal.replace('2027年', '2028年')})[0].issue, /冲突/);
});

test('an inline page does not invent a page number for the next excerpt', () => {
  const [deadline, qualification, first, second] = tenderItems({
    goal: '第3页 投标截止时间 2027-05-11 13:00。\n投标人须为独立法人。\n需提交营业执照、业绩表。'
  });
  assert.match(tenderItemText(deadline), /第3页/);
  assert.equal(qualification.refs[0].position, '摘录第2行');
  assert.equal(qualification.issue, '');
  for (const item of [first, second]) {
    assert.equal(item.refs[0].position, '摘录第3行');
    assert.match(item.issue, /是否齐备/);
    assert.doesNotMatch(item.issue, /缺件/);
  }
});

test('missing and ambiguous fields stay open, without fictitious pages or inferred dates', () => {
  const items = tenderItems({goal: '公告日期 2026-12-01。\n开标时间 2027-03-05 14:00。'});
  assert.equal(items.length, 3);
  for (const item of items) {
    assert.ok(item.issue);
    assert.equal(item.answer, '');
    assert.deepEqual(item.refs, []);
  }
  for (const file of tenderFiles(items)) assert.doesNotMatch(file.text, /202[67]|第\d+页/);
  const [deadline, qualification, materials] = tenderItems({
    goal: '投标截止时间另行通知。\n资格要求：待确认。\n所需材料：授权书。'
  });
  assert.ok(deadline.issue);
  assert.ok(qualification.issue);
  assert.match(tenderItemText(materials), /摘录第3行/);
  assert.match(materials.issue, /是否齐备/);
  assert.doesNotMatch(materials.issue, /缺件/);
});

test('explicitly complete materials do not create a missing document called 无', () => {
  const [, , materials] = tenderItems({goal: '第3页 缺件：无。'});
  assert.equal(materials.issue, '');
  assert.match(tenderItemText(materials), /第3页.*缺件：无。/);
});

test('the checklist, open questions and unsent draft retain unresolved evidence', () => {
  const files = tenderFiles(tenderItems({goal: source}));
  assert.deepEqual(
    files.map(f => f.name),
    ['招标清单', '待确认项', '邮件草稿']
  );
  for (const file of files) {
    assert.match(file.text, /第2页.*2027 年 3 月 5 日 10:00/);
    assert.match(file.text, /第8页.*2027-03-06 09:30/);
    assert.match(file.text, /冲突/);
    assert.match(file.text, /第9页.*授权委托书/);
  }
  assert.match(files[0].text, /乙级资质/);
  assert.doesNotMatch(files[1].text, /乙级资质/);
  assert.match(files[2].text, /邮件草稿（未发送）/);
  assert.doesNotMatch(files[2].text, /mailto:|收件人|已发送/);
});

test('confirmations are item-specific and survive review, reload, later additions and withdrawal', () => {
  const goal = {goal: source, history: []};
  const original = tenderItems(goal);
  const decision = '按第8页更正公告，采用 2027-03-06 09:30。';
  const values = {投标截止时间: decision};
  const note = tenderReviewNote(original, values);
  assert.match(note, /独立复核/);
  assert.match(note, /第8页更正公告/);
  assert.equal(original[0].answer, '');
  goal.history.push({event: 'returned', message: note});
  const reloaded = tenderItems(JSON.parse(JSON.stringify(goal)));
  assert.equal(reloaded[0].answer, decision);
  assert.deepEqual(reloaded[0].refs, original[0].refs);
  assert.equal(reloaded[2].answer, '');
  const [checklist, pending, draft] = tenderFiles(reloaded);
  assert.match(checklist.text, /人工确认 · 按第8页更正公告/);
  assert.match(checklist.text, /第2页.*2027 年 3 月 5 日/);
  for (const file of [pending, draft]) {
    assert.doesNotMatch(file.text, /截止时间冲突/);
    assert.match(file.text, /近三年业绩证明/);
  }
  values[original[2].label] = '已收到盖章原件。';
  const addition = {[original[2].label]: values[original[2].label]};
  goal.history.push({event: 'returned', message: tenderReviewNote(reloaded, addition)});
  const partial = tenderItems(goal);
  assert.equal(partial[0].answer, decision);
  assert.equal(partial[2].answer, '已收到盖章原件。');
  assert.equal(partial[3].answer, '');
  values[original[3].label] = '已附在补充材料第1页。';
  goal.history.push({event: 'returned', message: tenderReviewNote(partial, values)});
  assert.match(tenderFiles(tenderItems(goal))[1].text, /暂无待确认项/);
  values.投标截止时间 = '   ';
  goal.history.push({event: 'returned', message: tenderReviewNote(partial, values)});
  assert.match(tenderFiles(tenderItems(goal))[1].text, /截止时间冲突/);
});

test('automatic feedback and model output cannot confirm a date or inject a missing document', () => {
  const items = tenderItems({goal: source});
  const note = tenderReviewNote(items, {投标截止时间: '未核实的日期', 额外材料: '不存在的附件'});
  assert.doesNotMatch(note, /不存在的附件/);
  const history = [
    {event: 'task_rejected', message: note},
    {event: 'returned', message: '普通退回意见'}
  ];
  assert.deepEqual(tenderItems({goal: source, history, tasks: [{artifact: note}]}), items);
  assert.throws(() => tenderReviewNote(items, {投标截止时间: '字'.repeat(2000)}), /2000/);
});

test('approval permits text checks only, with no outbound messages or other external operations', () => {
  assert.equal(tenderPlanWarning([{mode: 'text', checks: [{type: 'contains'}]}, {checks: []}]), '');
  for (const task of [{mode: 'mcp'}, {mode: 'project'}, {outward: true}, {checks: [{type: 'link'}]}]) {
    assert.match(tenderPlanWarning([{mode: 'text'}, task]), /退回修改/);
  }
});
