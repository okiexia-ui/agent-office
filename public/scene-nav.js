// Spatial navigation helpers shared by the 3D scene, embed bridge, and unit tests.
export const EMPTY_DESK_LABEL = '空工位 · 点击创建成员';

export const SPACE_LANDMARKS = Object.freeze({
  'open-workflows': Object.freeze({action: 'open-workflows', label: '看板墙 · 打开目标与流程'}),
  'open-results': Object.freeze({action: 'open-results', label: '打印角 · 查看协作成果'})
});

export function resolveDeskAction(deskId, agents) {
  if (typeof deskId !== 'string' || !deskId) return null;
  const owner = Array.isArray(agents) ? agents.find(agent => agent && agent.seatId === deskId) : null;
  if (owner?.id) return {type: 'select-agent', agentId: owner.id};
  return {type: 'office-space-action', action: 'create-agent', deskId};
}

export function pickSceneHit(hits) {
  let space = null;
  for (const hit of hits || []) {
    const data = hit?.object?.userData;
    if (!data) continue;
    if (data.agentId || data.deskId || data.hotspot) return data;
    if (!space && data.spaceAction) space = data;
  }
  return space;
}

export function resolveHoverCue(data, agents) {
  if (!data) return {cursor: '', title: '', spaceAction: null};
  if (data.agentId || data.hotspot) return {cursor: 'pointer', title: '', spaceAction: null};
  if (data.deskId) {
    const empty = Array.isArray(agents) && !agents.some(agent => agent && agent.seatId === data.deskId);
    return {cursor: 'pointer', title: empty ? EMPTY_DESK_LABEL : '', spaceAction: null};
  }
  if (data.spaceAction) {
    const title = data.spaceLabel || SPACE_LANDMARKS[data.spaceAction]?.label || '';
    return {cursor: 'pointer', title, spaceAction: data.spaceAction};
  }
  return {cursor: '', title: '', spaceAction: null};
}
