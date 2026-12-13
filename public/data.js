import {MAX_MEMBERS, MAX_TASKS} from './limits.js';

export const MODELS = {
  API: {color: '#376988', bg: '#e2eff5', mark: '◇', className: 'api', skills: ['模型 API', '文本协作', '任务处理']},
  Pi: {color: '#4d8078', bg: '#e4eeeb', mark: 'π', className: 'pi', skills: ['本地推理', '文本协作', '任务处理']},
  Hermes: {
    color: '#bb8b5e',
    bg: '#f5ead8',
    mark: 'H',
    className: 'hermes',
    skills: ['自主执行', '工具协作', '任务编排']
  },
  ChatGPT: {
    color: '#6a9b7b',
    bg: '#e8f1e7',
    mark: '✳',
    className: 'chatgpt',
    skills: ['综合推理', '任务规划', '知识问答']
  },
  Claude: {
    color: '#d59470',
    bg: '#f7ebe0',
    mark: '✳',
    className: 'claude',
    skills: ['长文写作', '深度分析', '创意表达']
  },
  Codex: {color: '#6f98cb', bg: '#eaf0f8', mark: '⌘', className: 'codex', skills: ['代码生成', '应用开发', '问题排查']},
  Gemini: {
    color: '#a18acb',
    bg: '#f0eaf8',
    mark: '✦',
    className: 'gemini',
    skills: ['多模态理解', '信息整合', '设计创意']
  },
  Kimi: {color: '#80878b', bg: '#edf0ee', mark: 'K', className: 'kimi', skills: ['长文阅读', '资料研究', '信息整理']},
  Grok: {color: '#9eac6e', bg: '#f0f2e5', mark: 'G', className: 'grok', skills: ['趋势洞察', '创意脑暴', '快速检索']},
  豆包: {
    color: '#dca09b',
    bg: '#f7eceb',
    mark: '豆',
    className: 'doubao',
    skills: ['日常助手', '内容润色', '灵感收集']
  },
  DeepSeek: {
    color: '#6aabba',
    bg: '#e8f3f4',
    mark: '≈',
    className: 'deepseek',
    skills: ['逻辑推理', '数据分析', '技术研究']
  }
};
export const TASK_STAGES = {
  queued: '待领取',
  active: '执行中',
  reviewing: '待验收',
  blocked: '已阻塞',
  paused: '已暂停',
  failed: '已失败',
  done: '已完成'
};
export const taskFinished = t => t.status === 'done' || t.status === 'failed';
export const STATUS = {working: '工作中', thinking: '思考中', resting: '休息中'};
export function validState(s) {
  return (
    s?.version === 1 &&
    Array.isArray(s.agents) &&
    s.agents.length <= MAX_MEMBERS &&
    s.agents.every(
      a =>
        typeof a.id === 'string' &&
        typeof a.name === 'string' &&
        typeof a.role === 'string' &&
        MODELS[a.model] &&
        STATUS[a.status]
    ) &&
    new Set(s.agents.map(a => a.id)).size === s.agents.length &&
    Array.isArray(s.tasks) &&
    s.tasks.length <= MAX_TASKS &&
    s.tasks.every(
      t =>
        typeof t.title === 'string' &&
        typeof t.id === 'string' &&
        typeof t.description === 'string' &&
        s.agents.some(a => a.id === t.agentId) &&
        Number.isFinite(t.progress) &&
        t.progress >= 0 &&
        t.progress <= 100 &&
        Object.hasOwn(TASK_STAGES, t.status)
    ) &&
    Array.isArray(s.activities) &&
    s.activities.every(e => typeof e.name === 'string' && typeof e.text === 'string' && Number.isFinite(e.time))
  );
}
