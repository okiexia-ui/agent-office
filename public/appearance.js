// How a member looks in the 3D office. The scene, the member settings and the office API share these options,
// so a saved look always renders and an unknown value is rejected before it is stored.
export const APPEARANCE_OPTIONS = {
  headwear: {
    antenna: '天线',
    none: '不戴',
    beanie: '毛线帽',
    cap: '棒球帽',
    headphones: '耳机',
    bow: '蝴蝶结',
    crown: '小皇冠'
  },
  eyewear: {none: '不戴', round: '圆框眼镜', sunglasses: '墨镜'},
  neckwear: {none: '不戴', scarf: '围巾', tie: '领带', badge: '工牌'},
  face: {cream: '奶白', peach: '蜜桃', sand: '沙色', cocoa: '可可'}
};

export const APPEARANCE_LABELS = {headwear: '头饰', eyewear: '眼镜', neckwear: '颈饰', face: '脸色'};

export const FACE_COLORS = {cream: '#f8f5e9', peach: '#f6dcc8', sand: '#e9cfa8', cocoa: '#b98b68'};

export const DEFAULT_APPEARANCE = Object.freeze({
  headwear: 'antenna',
  eyewear: 'none',
  neckwear: 'none',
  face: 'cream'
});

const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

// A complete look for rendering: missing or unknown parts fall back to the default.
export function appearanceOf(raw) {
  const look = {...DEFAULT_APPEARANCE};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return look;
  for (const key of Object.keys(APPEARANCE_OPTIONS))
    if (typeof raw[key] === 'string' && own(APPEARANCE_OPTIONS[key], raw[key])) look[key] = raw[key];
  return look;
}

// Validation for saving: null clears the look; otherwise only known parts with known values are accepted.
// Returns the normalized look (only non-default parts kept) or throws a message suitable for the user.
export function checkedAppearance(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('外观设置格式不正确。');
  const look = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!own(APPEARANCE_OPTIONS, key)) throw new Error('外观设置包含未知项目。');
    if (typeof value !== 'string' || !own(APPEARANCE_OPTIONS[key], value))
      throw new Error('请为「' + APPEARANCE_LABELS[key] + '」选择列表中的选项。');
    if (value !== DEFAULT_APPEARANCE[key]) look[key] = value;
  }
  return Object.keys(look).length ? look : null;
}
