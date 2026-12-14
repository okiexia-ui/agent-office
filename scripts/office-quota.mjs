import {homedir} from 'node:os';
import {cliEnv, findLocalCli, runLocalCli} from './local-cli.mjs';
import {findAgy} from './project-agy.mjs';

const names = {claude: 'Claude', codex: 'Codex', agy: 'Antigravity'};
const validPercent = n => Number.isFinite(n) && n >= 0 && n <= 100;
const rows = value => (Array.isArray(value) ? value : []);
const stamp = s => (typeof s === 'string' && Number.isFinite(Date.parse(s)) ? Date.parse(s) : null);
const dayOf = ms => {
  const d = new Date(ms);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
};

function quota(provider, raw, now) {
  let windows = [],
    asOf = now;
  if (provider === 'agy') {
    const labels = {'5h': '5 小时', daily: '每日', weekly: '每周', monthly: '每月'};
    if (raw?.status === 'SUCCESS') {
      for (const group of rows(raw.command?.data?.groups)) {
        for (const b of rows(group?.buckets)) {
          if (
            typeof b?.id !== 'string' ||
            !b.id.startsWith('gemini-') ||
            !validPercent(b.remaining_fraction) ||
            b.remaining_fraction > 1
          )
            continue;
          windows.push({
            label: labels[b.window] || '模型额度',
            usedPercent: (1 - b.remaining_fraction) * 100,
            resetAt: stamp(b.reset_time)
          });
        }
      }
    }
  } else {
    const row = Array.isArray(raw) && raw.find(r => r?.provider === provider);
    if (!row || row.error) throw Error('未取得账户额度，请检查本机登录。');
    const usage = row.usage;
    asOf = stamp(usage?.updatedAt) ?? now;
    if (asOf < now - 900000 || asOf > now + 300000) throw Error('额度快照已过期，等待刷新。');
    const labels = {primary: '主额度', secondary: '次额度', tertiary: '附加额度'};
    const specific = {'weekly sonnet': 'Sonnet 每周', 'weekly opus': 'Opus 每周', 'code review': '代码审核'};
    const minutes = {60: '1 小时', 300: '5 小时', 1440: '每日', 10080: '每周', 43200: '30 天'};
    for (const slot of Object.keys(labels)) {
      const b = usage?.[slot];
      if (!validPercent(b?.usedPercent)) continue;
      const label =
        specific[String(row.rateWindowLabels?.[slot]).toLowerCase()] || minutes[b.windowMinutes] || labels[slot];
      windows.push({label, usedPercent: b.usedPercent, resetAt: stamp(b.resetsAt)});
    }
  }
  windows = windows.filter(w => !w.resetAt || w.resetAt > now);
  if (!windows.length) throw Error('服务商未返回有效额度窗口。');
  return {windows, asOf};
}

function today(raw, now) {
  const date = dayOf(now);
  const row = Array.isArray(raw) && rows(raw[0]?.daily).find(r => r?.date === date);
  if (!Number.isSafeInteger(row?.totalTokens) || row.totalTokens < 0) throw Error('尚未取得今日 Token 记录。');
  return {date, total: row.totalTokens, asOf: now};
}

async function readSource(provider, kind, env, signal) {
  const agy = kind === 'quota' && provider === 'agy';
  const name = agy ? 'Antigravity CLI（agy）' : 'CodexBar';
  const binary = agy
    ? await findAgy(env)
    : await findLocalCli('codexbar', env, 'OFFICE_CODEXBAR_BIN', [
        '/Applications/CodexBar.app/Contents/Helpers/CodexBarCLI',
        '/opt/homebrew/bin/codexbar',
        '/usr/local/bin/codexbar'
      ]);
  if (!binary) throw Error('未找到本机 ' + name + '。');
  const args =
    kind === 'today'
      ? [
          'cost',
          '--provider',
          provider === 'agy' ? 'antigravity' : provider,
          '--days',
          '1',
          '--json',
          '--provider-native-only'
        ]
      : agy
        ? ['usage', '--json']
        : [
            'usage',
            '--provider',
            provider,
            '--source',
            provider === 'claude' ? 'cli' : 'oauth',
            '--no-credits',
            '--json',
            '--json-only'
          ];
  const timeout = AbortSignal.timeout(42000);
  const {code, output} = await runLocalCli(binary, args, {
    name,
    cwd: env.HOME || homedir(),
    env: cliEnv(env),
    signal: AbortSignal.any([signal, timeout])
  }).catch(error => {
    if (timeout.aborted) throw Error(name + ' 查询超时。');
    throw error;
  });
  if (code !== 0) throw Error(name + ' 查询失败，请检查登录状态和网络。');
  try {
    return JSON.parse(output);
  } catch {
    throw Error(name + ' 未返回有效数据。');
  }
}

// Refresh only while a local view is requesting data. All windows share one in-flight read per source.
export function createOfficeQuota({
  env = process.env,
  read = readSource,
  now = Date.now,
  signal = new AbortController().signal
} = {}) {
  const cache = new Map();
  async function get(provider, kind) {
    const key = provider + '-' + kind;
    const prev = cache.get(key);
    if (prev?.pending) return prev.pending;
    if (
      prev &&
      now() - prev.value.checkedAt < 60000 &&
      (kind !== 'today' || dayOf(now()) === dayOf(prev.value.checkedAt))
    )
      return prev.value;
    const pending = (async () => {
      let result;
      try {
        const raw = await read(provider, kind, env, signal);
        result = kind === 'quota' ? quota(provider, raw, now()) : today(raw, now());
      } catch (error) {
        const old = prev?.value;
        const retain = old?.asOf && (kind === 'quota' || old.date === dayOf(now()));
        result = {...(retain ? old : {}), stale: Boolean(retain), note: error?.message || '查询失败。'};
      }
      result.checkedAt = now();
      cache.set(key, {value: result});
      return result;
    })();
    cache.set(key, {pending});
    return pending;
  }
  const snapshot = async () => ({
    providers: await Promise.all(
      Object.entries(names).map(async ([id, name]) => {
        const [allowance, tokens] = await Promise.all([get(id, 'quota'), get(id, 'today')]);
        return {id, name, source: id === 'agy' ? 'Antigravity CLI' : 'CodexBar', quota: allowance, today: tokens};
      })
    )
  });
  snapshot.allowance = provider => get(provider, 'quota');
  return snapshot;
}
