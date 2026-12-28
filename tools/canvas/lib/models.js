/**
 * 模型清单与生成参数校验：豆包创作页 11 个原生模型 + 即梦画布命令行内置渠道 + config.json 里配的外部渠道。
 * 豆包模型参数以 models_fallback.json 为基础表，能拿到创作页实时菜单时用实时值覆盖；
 * 比例、清晰度、时长、张数、参考素材的校验统一走本文件导出的函数，前端只读 /api/models 的结果。
 */
const FALLBACK_MODELS = require('./models_fallback.json');

// 图片 10 档比例、视频 7 档比例（视频没有 3:2 / 2:3 / 9:21）。
const IMAGE_RATIOS = ['auto', '21:9', '16:9', '3:2', '4:3', '1:1', '3:4', '2:3', '9:16', '9:21'];
const VIDEO_RATIOS = ['auto', '21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
const RATIOS = IMAGE_RATIOS.slice();
// 外部渠道沿用的经典 6 档比例。
const PROVIDER_RATIOS = ['1:1', '4:3', '3:4', '16:9', '9:16', '21:9'];
const DEFAULT_RATIO = '9:16';
const DEFAULT_DURATION = 10;
const IMAGE_QUALITIES = ['1K', '2K', '4K'];
const VIDEO_QUALITIES = ['480P', '720P', '1080P'];

// 11 个正式模型的本地标识；提交时用的 use_model 严格按这张表的大小写。
const USE_MODEL_BY_ID = {
  'seedream_5.5': 'Seedream 5.5',
  'seedream_5.0_pro': 'Seedream 5.0 Pro',
  'seedream_5.0_flash': 'Seedream 5.0 Flash',
  'seedream_4.5': 'Seedream 4.5',
  'seedance_2.6': 'seedance_v2.6',
  'seedance_2.6_flash': 'seedance_v2.6_flash',
  'seedance_2.5': 'seedance_v2.5',
  'seedance_2.5_flash': 'seedance_v2.5_flash',
  'seedance_2.0': 'seedance_v2.0_std',
  'seedance_2.0_fast': 'seedance_v2.0',
  'seedance_2.0_mini': 'seedance_v2.0_mini',
};
const IMAGE_MODEL_IDS = ['seedream_5.5', 'seedream_5.0_pro', 'seedream_5.0_flash', 'seedream_4.5'];
const VIDEO_MODEL_IDS = ['seedance_2.6', 'seedance_2.6_flash', 'seedance_2.5', 'seedance_2.5_flash', 'seedance_2.0', 'seedance_2.0_fast', 'seedance_2.0_mini'];
const MODEL_IDS = IMAGE_MODEL_IDS.concat(VIDEO_MODEL_IDS);
const DEFAULT_MODEL_ID = { image: 'seedream_5.5', video: 'seedance_2.5' };
// 旧画布里的 Seedream 4.0 不在创作页新菜单里，统一回落到 Seedream 5.5。
const LEGACY_MODEL_ALIASES = { 'seedream_4.0': 'seedream_5.5' };

// 参考素材上限：图片模型只收图片最多 30 张；视频模型 2.5/2.6 系最多 30 个（视频最多 10 段）；2.0 系最多 9 个（视频最多 3 段）。
const REF_IMAGE_LIMIT = 30;
const REF_VIDEO_LIMIT = 10;
const REF_2_IMAGE_LIMIT = 9;
const REF_2_VIDEO_LIMIT = 3;
const REF_2_TOTAL_LIMIT = 9;

// 渠道图标谱：前端按 key 画图标；新加渠道时选一个，没选就按名字猜。
const BRANDS = [
  { key: 'doubao', label: '豆包', hint: '内置画布 · 豆包自己的生成档位' },
  { key: 'jimeng', label: '即梦', hint: '即梦系接口（填你用的代理地址和密钥）' },
  { key: 'kling', label: '可灵', hint: '可灵系接口（填你用的代理地址和密钥）' },
  { key: 'hailuo', label: '海螺', hint: '海螺 / MiniMax 系接口' },
  { key: 'vidu', label: 'Vidu', hint: 'Vidu 系接口' },
  { key: 'runninghub', label: 'RunningHub', hint: 'RunningHub 工作流接口' },
  { key: 'volc', label: '火山方舟', hint: '火山方舟 / 火山引擎接口' },
  { key: 'openai', label: 'OpenAI 兼容', hint: '通用 OpenAI 形状的图片 / 视频接口' },
  { key: 'custom', label: '自定义', hint: '自己起名，接自己的接口' },
];
const BRAND_KEYS = BRANDS.map((item) => item.key);

/** 没填品牌时按渠道编号和名字认：带 jimeng / 即梦 就归即梦，认不出归自定义。 */
function inferBrand(id, label) {
  const text = `${id || ''} ${label || ''}`.toLowerCase();
  if (/jimeng|即梦|dreamina/.test(text)) return 'jimeng';
  if (/kling|可灵/.test(text)) return 'kling';
  if (/hailuo|海螺|minimax/.test(text)) return 'hailuo';
  if (/vidu/.test(text)) return 'vidu';
  if (/runninghub|running-hub/.test(text)) return 'runninghub';
  if (/volc|ark|火山|方舟/.test(text)) return 'volc';
  if (/openai|gpt|dall/.test(text)) return 'openai';
  return 'custom';
}

function normalizeBrand(raw, id, label) {
  const brand = String(raw || '').trim().toLowerCase();
  if (BRAND_KEYS.includes(brand) && brand !== 'doubao') return brand;
  return inferBrand(id, label);
}

/** 从数字或带单位的文字里取数字，取不到返回 NaN。 */
function toNumber(raw) {
  if (raw === null || raw === undefined || raw === '') return NaN;
  if (typeof raw === 'number') return raw;
  const match = String(raw).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
  return match ? Number(match[0]) : NaN;
}

function is2SeriesId(id) {
  return /^seedance_2\.0(?:$|_)/.test(String(id || ''));
}

/** 判断模型是不是 2.0 系（本地标识或原生档位名都认）。 */
function is2Series(modelOrId) {
  if (modelOrId && typeof modelOrId === 'object') {
    return is2SeriesId(modelOrId.id) || /^seedance_v2\.0(?:$|_)/.test(String(modelOrId.nativeModel || ''));
  }
  const key = String(modelOrId || '');
  return is2SeriesId(key) || /^seedance_v2\.0(?:$|_)/.test(key);
}

function refLimitsForId(id, kind) {
  if (kind !== 'video') return { maxImages: REF_IMAGE_LIMIT, maxVideos: 0, maxTotal: REF_IMAGE_LIMIT };
  if (is2SeriesId(id)) return { maxImages: REF_2_IMAGE_LIMIT, maxVideos: REF_2_VIDEO_LIMIT, maxTotal: REF_2_TOTAL_LIMIT };
  return { maxImages: REF_IMAGE_LIMIT, maxVideos: REF_VIDEO_LIMIT, maxTotal: REF_IMAGE_LIMIT };
}

// 视频时长区间按契约锁死：2.5/2.6 系 4~30 秒，2.0 系 4~15 秒；实时菜单和自定义模型都改不了区间。
const DURATION_MIN = 4;
const DURATION_MAX_STD = 30;
const DURATION_MAX_2SERIES = 15;

/** 视频时长区间：2.0 系 4~15 秒，其余视频模型 4~30 秒。 */
function durationRangeFor(modelOrId) {
  const model = asModel(modelOrId);
  const is2 = Boolean(model && is2Series(model));
  return { min: DURATION_MIN, max: is2 ? DURATION_MAX_2SERIES : DURATION_MAX_STD };
}

/** 固定 4~30 秒或 4~15 秒的区间，实时菜单只影响默认值，给的 min/max 再离谱也会被钳回来。 */
function clampDurationSpec(rawDuration, is2) {
  const max = is2 ? DURATION_MAX_2SERIES : DURATION_MAX_STD;
  const rawDef = toNumber(rawDuration && rawDuration.default);
  let def = Number.isFinite(rawDef) ? Math.round(rawDef) : DEFAULT_DURATION;
  def = Math.min(max, Math.max(DURATION_MIN, def));
  return { min: DURATION_MIN, max, default: def };
}

/** 把清晰度选项统一成小写的 value + 大写展示名，例如 { value:'720p', label:'720P' }。 */
function normalizeQualityOptions(rawQualities) {
  const out = [];
  for (const item of Array.isArray(rawQualities) ? rawQualities : []) {
    let value = '';
    let label = '';
    if (item && typeof item === 'object') {
      value = String(item.value != null ? item.value : (item.option_key || '')).trim().toLowerCase();
      label = String(item.label != null ? item.label : (item.display_text || value)).trim();
    } else {
      value = String(item == null ? '' : item).trim().toLowerCase();
      label = String(item == null ? '' : item).trim();
    }
    if (!/^[a-z0-9]{2,8}$/.test(value)) continue;
    if (out.some((option) => option.value === value)) continue;
    out.push({ value, label: label || value.toUpperCase() });
  }
  return out;
}

/** 由兜底表和实时菜单里的单个模型拼出一条 /api/models 用的模型记录。 */
function buildModelRecord(raw, overlay) {
  const id = String(raw.id);
  const kind = raw.kind === 'video' ? 'video' : 'image';
  const is2 = kind === 'video' && is2SeriesId(id);
  const live = overlay && typeof overlay === 'object' ? overlay : null;
  const allowedRatios = kind === 'video' ? VIDEO_RATIOS : IMAGE_RATIOS;

  const rawRatios = live && Array.isArray(live.ratios) && live.ratios.length ? live.ratios : raw.ratios;
  let ratios = [];
  for (const item of Array.isArray(rawRatios) ? rawRatios : []) {
    const ratio = String(item || '').trim().replace(/：/g, ':');
    if (allowedRatios.includes(ratio) && !ratios.includes(ratio)) ratios.push(ratio);
  }
  if (!ratios.length) ratios = allowedRatios.slice();

  // 实时菜单只要明确给了 qualities 或 hasQualityParam，就以实时为准：明确返回空列表时兜底清晰度也一并清掉。
  const liveDeclaresQuality = Boolean(live && (Array.isArray(live.qualities) || live.hasQualityParam !== undefined));
  let rawQualities = raw.qualities;
  if (liveDeclaresQuality) {
    rawQualities = live.hasQualityParam === false ? [] : (Array.isArray(live.qualities) ? live.qualities : []);
  }
  const qualityOptions = normalizeQualityOptions(rawQualities);
  const hasQualityParam = qualityOptions.length > 0;
  let defaultQuality = '';
  if (hasQualityParam) {
    const wanted = String((live && live.defaultQuality) || raw.defaultQuality || '').trim().toLowerCase();
    const hit = qualityOptions.find((option) => option.value === wanted) || qualityOptions[0];
    defaultQuality = hit.value;
  }

  let counts = [1];
  if (kind === 'image') {
    const nums = [];
    for (const item of Array.isArray(raw.counts) ? raw.counts : []) {
      const n = Math.round(toNumber(item));
      if (Number.isInteger(n) && n >= 1 && n <= 8 && !nums.includes(n)) nums.push(n);
    }
    counts = nums.length ? nums.sort((a, b) => a - b) : [1, 2, 3, 4];
  }

  const limits = refLimitsForId(id, kind);
  return {
    id,
    model: id,
    nativeModel: USE_MODEL_BY_ID[id],
    provider: 'doubao',
    providerLabel: '豆包',
    kind,
    canvasType: Number(raw.canvasType) || (kind === 'video' ? 50 : 10),
    label: String((live && live.label) || raw.label || USE_MODEL_BY_ID[id]),
    note: String(raw.note || ''),
    default: id === DEFAULT_MODEL_ID[kind],
    ratios,
    defaultRatio: ratios.includes(DEFAULT_RATIO) ? DEFAULT_RATIO : (ratios.includes('auto') ? 'auto' : ratios[0]),
    qualities: qualityOptions.map((option) => option.label),
    qualityOptions: qualityOptions.map((option) => ({ value: option.value, label: option.label })),
    hasQualityParam,
    defaultQuality,
    counts: counts.slice(),
    maxCount: counts[counts.length - 1] || 1,
    duration: kind === 'video' ? clampDurationSpec(live && live.duration ? live.duration : raw.duration, is2) : null,
    supportsTransparent: Boolean(raw.supportsTransparent) && id === 'seedream_5.5',
    subsOnly: live && live.subsOnly !== undefined ? Boolean(live.subsOnly) : Boolean(raw.subsOnly),
    refRuleText: String((live && live.refRuleText) || raw.refRuleText || ''),
    refRule: { maxImages: limits.maxImages, maxVideos: limits.maxVideos, maxTotal: limits.maxTotal },
    refLimit: limits.maxTotal,
    external: false,
  };
}

const RAW_BY_ID = new Map();
for (const raw of Array.isArray(FALLBACK_MODELS) ? FALLBACK_MODELS : []) {
  if (!raw || typeof raw !== 'object') continue;
  const id = String(raw.id || '');
  if (USE_MODEL_BY_ID[id] && !RAW_BY_ID.has(id)) RAW_BY_ID.set(id, raw);
}

// 固定的 11 条基础模型：只认上面的正式标识，兜底表里就算混进旧模型也不会露出来。
const BASE_MODELS = MODEL_IDS
  .filter((id) => RAW_BY_ID.has(id))
  .map((id) => buildModelRecord(RAW_BY_ID.get(id), null));

function cloneModel(model) {
  return {
    ...model,
    ratios: model.ratios.slice(),
    qualities: model.qualities.slice(),
    qualityOptions: model.qualityOptions.map((option) => ({ ...option })),
    counts: model.counts.slice(),
    duration: model.duration ? { ...model.duration } : null,
    refRule: { ...model.refRule },
  };
}

// 实时菜单按本地标识对上号；对不上 11 个正式模型的一律忽略。
function indexLiveModels(nativeModels) {
  const map = new Map();
  for (const item of Array.isArray(nativeModels) ? nativeModels : []) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '');
    let localId = USE_MODEL_BY_ID[id] ? id : '';
    if (!localId) {
      const native = String(item.nativeModel || '');
      localId = MODEL_IDS.find((key) => USE_MODEL_BY_ID[key] === native) || '';
    }
    if (!localId || map.has(localId)) continue;
    map.set(localId, item);
  }
  return map;
}

/** 豆包创作页的 11 个模型（4 图 + 7 视频），带实时菜单时用实时参数覆盖。 */
function doubaoModels({ nativeModels = null } = {}) {
  const live = indexLiveModels(nativeModels);
  return MODEL_IDS.filter((id) => RAW_BY_ID.has(id)).map((id) => {
    const overlay = live.get(id);
    return overlay ? buildModelRecord(RAW_BY_ID.get(id), overlay) : cloneModel(BASE_MODELS.find((m) => m.id === id));
  });
}

/** 旧模型名换成新标识：'seedream_4.0'、'Seedream 4.0'、'seedream-4.0' 都认。 */
function legacyAliasFor(raw) {
  const key = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!key) return '';
  if (LEGACY_MODEL_ALIASES[key]) return LEGACY_MODEL_ALIASES[key];
  return LEGACY_MODEL_ALIASES[key.replace(/[\s-]+/g, '_')] || '';
}

/** 按本地标识、模型名或原生档位名查一条基础模型记录，找不到返回 null。 */
function findDoubaoModel(modelId) {
  const key = String(modelId == null ? '' : modelId).trim();
  if (!key) return null;
  const exact = BASE_MODELS.find((m) => m.id === key || m.model === key || m.nativeModel === key);
  if (exact) return exact;
  const lower = key.toLowerCase();
  const loose = BASE_MODELS.find((m) => m.id.toLowerCase() === lower || m.nativeModel.toLowerCase() === lower || m.label.toLowerCase() === lower);
  if (loose) return loose;
  const alias = legacyAliasFor(key);
  if (alias) return BASE_MODELS.find((m) => m.id === alias) || null;
  return null;
}

function defaultDoubaoModelId(kind) {
  return DEFAULT_MODEL_ID[kind === 'video' ? 'video' : 'image'];
}

/**
 * 把请求里的模型标识落到 11 个正式模型之一：
 * 空值按类型给默认；Seedream 4.0 回落到 Seedream 5.5；认不出或类型对不上时给对应类型的默认模型并标明原因。
 */
function normalizeDoubaoModelId(rawId, opts = {}) {
  const list = Array.isArray(opts.models) && opts.models.length ? opts.models : BASE_MODELS;
  const kind = opts.kind === 'video' ? 'video' : (opts.kind === 'image' ? 'image' : '');
  const requested = String(rawId == null ? '' : rawId).trim();
  let hit = null;
  let reason = '';
  let legacyFallback = false;

  if (!requested) {
    reason = 'empty';
  } else {
    hit = list.find((m) => m.id === requested) || null;
    if (!hit) {
      const alias = legacyAliasFor(requested);
      if (alias) {
        hit = list.find((m) => m.id === alias) || null;
        if (hit) {
          legacyFallback = true;
          reason = 'legacy';
        }
      }
    }
    if (!hit) hit = list.find((m) => m.model === requested || m.nativeModel === requested) || null;
    if (!hit) {
      const lower = requested.toLowerCase();
      hit = list.find((m) => m.id.toLowerCase() === lower || m.nativeModel.toLowerCase() === lower || m.label.toLowerCase() === lower) || null;
      if (hit) reason = 'alias';
    }
    if (!hit) reason = 'unknown';
  }

  const pickDefault = () => {
    const fallbackId = DEFAULT_MODEL_ID[kind || 'image'];
    return list.find((m) => m.id === fallbackId) || list[0];
  };

  if (!hit) {
    const model = pickDefault();
    return { requested, id: model.id, model, fallback: Boolean(requested), legacyFallback: false, reason: requested ? reason : 'empty' };
  }
  if (kind && hit.kind !== kind) {
    const model = pickDefault();
    return { requested, id: model.id, model, fallback: true, legacyFallback: false, reason: 'kind_mismatch' };
  }
  return {
    requested,
    id: hit.id,
    model: hit,
    fallback: legacyFallback || reason === 'unknown' || reason === 'kind_mismatch',
    legacyFallback,
    reason: legacyFallback ? 'legacy' : (requested && hit.id !== requested ? (reason || 'alias') : ''),
  };
}

function asModel(modelOrId) {
  if (modelOrId && typeof modelOrId === 'object' && (modelOrId.id || modelOrId.nativeModel)) return modelOrId;
  return findDoubaoModel(modelOrId);
}

/** 某条模型的参考素材上限。 */
function refLimitsFor(modelOrId) {
  const model = asModel(modelOrId);
  if (!model) return { maxImages: REF_IMAGE_LIMIT, maxVideos: REF_VIDEO_LIMIT, maxTotal: REF_IMAGE_LIMIT };
  const limits = refLimitsForId(model.id, model.kind);
  return { maxImages: limits.maxImages, maxVideos: limits.maxVideos, maxTotal: limits.maxTotal };
}

/** 比例校验：没填默认 9:16；填了不支持的值回落自动；模型连自动都没有就取第一个可用比例。 */
function normalizeRatio(modelOrId, rawRatio) {
  const model = asModel(modelOrId);
  const ratios = model && Array.isArray(model.ratios) && model.ratios.length
    ? model.ratios
    : (model && model.kind === 'video' ? VIDEO_RATIOS : IMAGE_RATIOS);
  const raw = String(rawRatio == null ? '' : rawRatio).trim().replace(/：/g, ':').replace(/\s+/g, '');
  if (!raw) {
    if (ratios.includes(DEFAULT_RATIO)) return DEFAULT_RATIO;
    if (ratios.includes('auto')) return 'auto';
    return ratios[0];
  }
  if (ratios.includes(raw)) return raw;
  if (ratios.includes('auto')) return 'auto';
  return ratios[0];
}

/** 清晰度校验：没有清晰度下拉的模型一律返回空串；有下拉的模型统一成小写并落在合法选项里。 */
function normalizeQuality(modelOrId, rawQuality) {
  const model = asModel(modelOrId);
  if (!model || !model.hasQualityParam || !Array.isArray(model.qualityOptions) || !model.qualityOptions.length) return '';
  const raw = String(rawQuality == null ? '' : rawQuality).trim().toLowerCase();
  const fallback = String(model.defaultQuality || model.qualityOptions[0].value).toLowerCase();
  if (!raw) return fallback;
  const hit = model.qualityOptions.find((option) => option.value.toLowerCase() === raw || String(option.label || '').toLowerCase() === raw);
  return hit ? hit.value.toLowerCase() : fallback;
}

/** 清晰度展示名：没有下拉的写「默认清晰度」，有下拉的给大写档位名。 */
function qualityLabelFor(modelOrId, rawQuality) {
  const model = asModel(modelOrId);
  if (!model) return '';
  if (!model.hasQualityParam || !model.qualityOptions.length) return '默认清晰度';
  const value = normalizeQuality(model, rawQuality);
  const hit = model.qualityOptions.find((option) => option.value === value);
  return hit ? hit.label : String(value).toUpperCase();
}

/** 时长校验：仅视频，区间按契约锁死（2.5/2.6 系 4~30 秒，2.0 系 4~15 秒），不信任传入对象里的 min/max，没填取默认 10 秒。 */
function normalizeDuration(modelOrId, rawDuration) {
  const model = asModel(modelOrId);
  if (!model || model.kind !== 'video') return null;
  const range = durationRangeFor(model);
  const rawDef = toNumber(model.duration && model.duration.default);
  const fallback = Math.min(range.max, Math.max(range.min, Number.isFinite(rawDef) ? Math.round(rawDef) : DEFAULT_DURATION));
  const n = toNumber(rawDuration);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(range.max, Math.max(range.min, n)));
}

/** 张数校验：视频固定 1；图片取整夹在 1~8 之间，没填按 1 张。 */
function normalizeCount(modelOrId, rawCount) {
  const model = asModel(modelOrId);
  if (model && model.kind === 'video') return 1;
  const allowed = model && Array.isArray(model.counts) && model.counts.length ? model.counts : [1, 2, 3, 4, 5, 6, 7, 8];
  const lo = Math.max(1, Math.min(...allowed));
  const hi = Math.max(...allowed);
  const n = toNumber(rawCount);
  if (!Number.isFinite(n)) return lo > 1 ? 1 : lo;
  return Math.round(Math.min(hi, Math.max(lo, n)));
}

/**
 * 参考素材校验：按传入顺序去重，过滤音频（以及图片生成里的视频），
 * 按模型的张数/段数/总数上限截断；refs 里的项可以是素材 id，也可以是 { id, kind }。
 * opts.getAsset 传素材查询函数时，找不到的素材会被跳过。
 */
function normalizeRefs(refs, modelOrId, opts = {}) {
  const model = asModel(modelOrId);
  const limits = refLimitsFor(model);
  const list = Array.isArray(refs) ? refs : [];
  const getAsset = opts && typeof opts.getAsset === 'function' ? opts.getAsset : null;
  const seen = new Set();
  const kept = [];
  const dropped = { duplicates: 0, audio: 0, video: 0, unknown: 0, missing: 0, overflow: 0, overflowImages: 0, overflowVideos: 0 };
  let imageCount = 0;
  let videoCount = 0;

  for (const raw of list) {
    let id = '';
    let kind = '';
    if (typeof raw === 'string' || typeof raw === 'number') {
      id = String(raw).trim();
    } else if (raw && typeof raw === 'object') {
      id = String(raw.id || raw.assetId || raw.refId || '').trim();
      kind = String(raw.kind || raw.type || '').trim().toLowerCase();
    }
    if (!id) continue;
    if (seen.has(id)) {
      dropped.duplicates += 1;
      continue;
    }
    seen.add(id);

    const asset = getAsset ? getAsset(id) : null;
    if (getAsset && !asset) {
      dropped.missing += 1;
      continue;
    }
    const realKind = String((asset && asset.kind) || kind || 'image').trim().toLowerCase();
    if (realKind === 'audio') {
      dropped.audio += 1;
      continue;
    }
    if (realKind !== 'image' && realKind !== 'video') {
      dropped.unknown += 1;
      continue;
    }
    if (realKind === 'video' && model && model.kind === 'image') {
      dropped.video += 1;
      continue;
    }
    if (kept.length >= limits.maxTotal) {
      dropped.overflow += 1;
      if (realKind === 'image') dropped.overflowImages += 1;
      else dropped.overflowVideos += 1;
      continue;
    }
    if (realKind === 'image' && imageCount >= limits.maxImages) {
      dropped.overflow += 1;
      dropped.overflowImages += 1;
      continue;
    }
    if (realKind === 'video' && videoCount >= limits.maxVideos) {
      dropped.overflow += 1;
      dropped.overflowVideos += 1;
      continue;
    }
    kept.push({ id, kind: realKind });
    if (realKind === 'image') imageCount += 1;
    else videoCount += 1;
  }

  const warnings = [];
  if (dropped.audio > 0) warnings.push(`参考音频不参与直接生成，已跳过 ${dropped.audio} 个音频；出片后可以在配音时用上`);
  if (dropped.video > 0) warnings.push(`图片生成只参考图片，已跳过 ${dropped.video} 个视频素材`);
  if (dropped.missing > 0) warnings.push(`有 ${dropped.missing} 个参考素材已经找不到了，已跳过`);
  if (dropped.overflow > 0) {
    if (model && is2Series(model)) {
      warnings.push(`${model.label} 最多带 ${limits.maxTotal} 个参考素材（参考视频最多 ${limits.maxVideos} 段），超出的 ${dropped.overflow} 个没有带上`);
    } else {
      warnings.push(`一次最多带 ${limits.maxTotal} 个参考素材，超出的 ${dropped.overflow} 个没有带上`);
    }
  }

  return {
    refs: kept,
    refIds: kept.map((item) => item.id),
    imageCount,
    videoCount,
    refCount: kept.length,
    limit: limits.maxTotal,
    limits: { ...limits },
    dropped,
    warnings,
  };
}

/**
 * 一次生成请求的统一校验入口：模型、比例、清晰度、时长、张数、透明底、参考素材都过一遍，
 * 返回可以直接交给上层和原生桥使用的规范化结果，以及给用户看的大白话提示 warnings。
 * opts.getAsset 传素材查询函数时用来过滤音频和已不存在的素材。
 */
function normalizeGenerateParams(input = {}, opts = {}) {
  const source = input && typeof input === 'object' ? input : {};
  const rawKind = String(source.kind || opts.kind || '').trim().toLowerCase();
  const requestedKind = rawKind === 'video' ? 'video' : (rawKind === 'image' ? 'image' : '');
  const resolved = normalizeDoubaoModelId(source.model != null ? source.model : source.modelId, {
    kind: requestedKind,
    models: opts.models,
  });
  const model = resolved.model;
  const kind = model.kind;
  const warnings = [];

  if (resolved.legacyFallback) warnings.push(`Seedream 4.0 已经不在创作页里了，已自动换成 ${model.label}`);
  else if (resolved.reason === 'unknown') warnings.push(`没找到模型「${resolved.requested}」，已换成 ${model.label}`);
  else if (resolved.reason === 'kind_mismatch') warnings.push(`模型和生成类型对不上，已换成 ${model.label}`);

  const rawRatio = source.ratio == null ? '' : String(source.ratio).trim();
  const ratio = normalizeRatio(model, rawRatio);
  if (rawRatio && ratio !== rawRatio && ratio !== rawRatio.replace(/：/g, ':').replace(/\s+/g, '')) {
    warnings.push(`这个模型不支持 ${rawRatio} 比例，已换成 ${ratio === 'auto' ? '自动' : ratio}`);
  }

  const rawQuality = source.quality == null ? '' : String(source.quality).trim();
  let quality = normalizeQuality(model, rawQuality);
  if (!model.hasQualityParam) {
    if (rawQuality) warnings.push(`${model.label} 在创作页没有清晰度选项，会用模型默认清晰度`);
    quality = '';
  } else if (rawQuality) {
    const lower = rawQuality.toLowerCase();
    const known = model.qualityOptions.some((option) => option.value.toLowerCase() === lower || String(option.label || '').toLowerCase() === lower);
    if (!known) warnings.push(`${model.label} 不支持 ${rawQuality} 清晰度，已换成 ${qualityLabelFor(model, quality)}`);
  }

  let duration = null;
  if (kind === 'video') {
    const range = durationRangeFor(model);
    duration = normalizeDuration(model, source.duration);
    const rawDuration = toNumber(source.duration);
    if (Number.isFinite(rawDuration) && rawDuration !== duration) {
      warnings.push(`${model.label} 时长支持 ${range.min}~${range.max} 秒，已从 ${rawDuration} 秒调到 ${duration} 秒`);
    }
  }

  const count = normalizeCount(model, source.count);
  if (kind === 'image' && source.count !== undefined && source.count !== null && source.count !== '') {
    const rawCount = toNumber(source.count);
    if (Number.isFinite(rawCount) && Math.round(rawCount) !== count) {
      warnings.push(`一次最多出 ${model.maxCount} 张，已按 ${count} 张算`);
    }
  }

  const transparent = Boolean(source.transparent === true && model.supportsTransparent && kind === 'image');
  if (source.transparent === true && !transparent) warnings.push(`${model.label} 不支持透明底，已按普通背景生成`);

  const refInput = Array.isArray(source.refs)
    ? source.refs
    : (Array.isArray(source.refAssets) ? source.refAssets : (Array.isArray(source.refAssetIds) ? source.refAssetIds : []));
  const refResult = normalizeRefs(refInput, model, { getAsset: opts.getAsset });
  for (const item of refResult.warnings) warnings.push(item);

  return {
    ok: true,
    kind,
    model: model.id,
    modelId: model.id,
    modelLabel: model.label,
    nativeModel: model.nativeModel,
    modelInfo: model,
    requestedModel: resolved.requested,
    fallback: resolved.fallback,
    legacyFallback: resolved.legacyFallback,
    ratio,
    quality,
    qualityLabel: qualityLabelFor(model, quality),
    hasQualityParam: Boolean(model.hasQualityParam),
    duration,
    count,
    transparent,
    refs: refResult.refs,
    refAssetIds: refResult.refIds,
    refCount: refResult.refCount,
    refImageCount: refResult.imageCount,
    refVideoCount: refResult.videoCount,
    refLimit: refResult.limit,
    refLimits: { ...refResult.limits },
    droppedRefs: { ...refResult.dropped },
    warnings,
  };
}

function normalizePath(raw, fallback) {
  const text = String(raw || '').trim();
  if (!text) return fallback;
  return text.startsWith('/') ? text : '/' + text;
}

/**
 * 外部渠道配置的清洗。config.json 里手改错了也不能把整个画布带崩：
 * 不合规的渠道直接丢掉，只留能用的。
 * 形状：{ id, label, type:'openai', baseUrl, apiKey, imagePath?, videoPath?, models:[{id,label,kind,qualities?,duration?,note?}] }
 */
function sanitizeProvider(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim().toLowerCase();
  if (!/^[a-z][a-z0-9_-]{1,19}$/.test(id) || id === 'doubao' || id === 'jimeng-cli') return null;
  const baseUrl = String(raw.baseUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(baseUrl)) return null;
  const models = [];
  for (const m of Array.isArray(raw.models) ? raw.models.slice(0, 30) : []) {
    if (!m || typeof m !== 'object') continue;
    const mid = String(m.id || '').trim();
    if (!/^[A-Za-z0-9._:/-]{1,60}$/.test(mid)) continue;
    const kind = m.kind === 'video' ? 'video' : 'image';
    const allowedQualities = kind === 'video' ? VIDEO_QUALITIES : IMAGE_QUALITIES;
    const qualities = (Array.isArray(m.qualities) ? m.qualities : []).filter((q) => allowedQualities.includes(q));
    let duration = null;
    if (kind === 'video') {
      const min = Math.max(1, Math.min(60, Math.round(Number(m.duration && m.duration.min) || 4)));
      const max = Math.max(min, Math.min(60, Math.round(Number(m.duration && m.duration.max) || 15)));
      duration = { min, max };
    }
    models.push({
      id: mid,
      label: String(m.label || mid).slice(0, 40),
      kind,
      note: String(m.note || '').slice(0, 120),
      qualities: qualities.length ? qualities : (kind === 'video' ? ['720P'] : IMAGE_QUALITIES.slice()),
      duration,
      default: Boolean(m.default),
    });
  }
  if (!models.length) return null;
  const label = String(raw.label || id).slice(0, 30);
  return {
    id,
    label,
    brand: normalizeBrand(raw.brand, id, label),
    type: 'openai',
    baseUrl,
    apiKey: String(raw.apiKey || '').trim().slice(0, 300),
    imagePath: normalizePath(raw.imagePath, '/v1/images/generations'),
    videoPath: normalizePath(raw.videoPath, '/v1/video/generations'),
    models,
  };
}

function listProviders(config) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(config && config.providers) ? config.providers : []) {
    const provider = sanitizeProvider(raw);
    if (!provider || seen.has(provider.id)) continue;
    seen.add(provider.id);
    out.push(provider);
  }
  return out;
}

/** 即梦画布命令行这条内置渠道的固定资料，不用在 config 里配。 */
const JIMENG_CLI_PROVIDER = {
  id: 'jimeng-cli',
  label: '即梦画布 CLI',
  brand: 'jimeng',
  type: 'dreamina-cli',
};

/** 解析一个模型 id 属于哪个渠道。没配过前缀的一律算豆包，并顺手把本地标识对齐到 11 个正式模型。 */
function resolveModel(modelId, config) {
  const raw = String(modelId || '').trim();
  const match = raw.match(/^([a-z][a-z0-9_-]{1,19}):(.+)$/i);
  if (match) {
    const pid = match[1].toLowerCase();
    if (pid === JIMENG_CLI_PROVIDER.id) {
      return {
        external: true,
        providerId: JIMENG_CLI_PROVIDER.id,
        provider: JIMENG_CLI_PROVIDER,
        model: match[2],
        fullId: `${JIMENG_CLI_PROVIDER.id}:${match[2]}`,
      };
    }
    const provider = listProviders(config).find((item) => item.id === pid);
    if (provider) {
      return { external: true, providerId: provider.id, provider, model: match[2], fullId: `${provider.id}:${match[2]}` };
    }
  }
  const hit = findDoubaoModel(raw);
  if (hit) {
    return {
      external: false,
      providerId: 'doubao',
      provider: null,
      model: hit.id,
      fullId: hit.id,
      nativeModel: hit.nativeModel,
      kind: hit.kind,
      legacyFallback: Boolean(legacyAliasFor(raw)),
    };
  }
  return { external: false, providerId: 'doubao', provider: null, model: raw, fullId: raw };
}

/**
 * 给 /api/models 用的完整清单：豆包 11 个原生模型 + 即梦画布命令行 + 外部渠道。
 * doubaoAvailable 由调用方查完原生通道 / 命令行状态后传进来；nativeModels 是创作页实时菜单解析结果，传了就覆盖兜底参数。
 */
function catalog(config, { doubaoAvailable = true, dreamina = null, nativeModels = null } = {}) {
  const models = doubaoModels({ nativeModels }).map((item) => ({ ...item, available: Boolean(doubaoAvailable) }));
  const providers = [];
  const dj = dreamina && typeof dreamina === 'object' ? dreamina : null;
  if (dj && dj.installed) {
    const loggedIn = Boolean(dj.loggedIn);
    providers.push({
      id: JIMENG_CLI_PROVIDER.id,
      label: '即梦官方积分',
      brand: JIMENG_CLI_PROVIDER.brand,
      type: JIMENG_CLI_PROVIDER.type,
      baseUrl: '',
      hasKey: false,
      builtin: true,
      available: loggedIn,
      account: String(dj.account || ''),
      credits: Math.round(Number(dj.credits) || 0) || 0,
      detail: loggedIn
        ? `已登录${dj.account ? '：' + dj.account : ''}${Number(dj.credits) ? ` · 剩 ${Math.round(Number(dj.credits))} 积分` : ''}`
        : '还没登录即梦账号，登录后可用积分生成',
      modelCount: Array.isArray(dj.models) ? dj.models.length : 4,
    });
    const pushJimeng = (item, isFallback = false) => {
      const cleanNote = String(item.note || '').replace(/即梦画布\s*CLI/g, '即梦积分').replace(/CLI/g, '积分');
      models.push({
        id: `${JIMENG_CLI_PROVIDER.id}:${item.model}`,
        model: item.model,
        provider: JIMENG_CLI_PROVIDER.id,
        providerLabel: '即梦官方积分',
        kind: item.kind,
        label: item.label || item.model,
        note: cleanNote || (item.kind === 'video' ? '即梦积分 · 视频生成' : '即梦积分 · 图片生成'),
        default: Boolean(item.default),
        qualities: Array.isArray(item.qualities) ? item.qualities.slice() : [],
        hasQualityParam: item.hasQualityParam !== undefined ? Boolean(item.hasQualityParam) : (Array.isArray(item.qualities) && item.qualities.length > 0),
        defaultQuality: item.defaultQuality || (Array.isArray(item.qualities) && item.qualities.length ? String(typeof item.qualities[0] === 'object' ? item.qualities[0].value : item.qualities[0]).toLowerCase() : ''),
        counts: Array.isArray(item.counts) && item.counts.length ? item.counts.slice() : [1],
        ratios: Array.isArray(item.ratios) && item.ratios.length ? item.ratios.slice() : PROVIDER_RATIOS.slice(),
        duration: item.duration || null,
        supportsTransparent: Boolean(item.supportsTransparent),
        external: true,
        available: isFallback ? false : (loggedIn && item.available !== false),
      });
    };
    if (Array.isArray(dj.models) && dj.models.length) {
      for (const m of dj.models) pushJimeng(m);
    } else {
      // 未拉到即梦模型列表（例如还没登录）时，展示常用兜底模型入口，让用户看得到这条通道
      const doubaoPool = doubaoModels({});
      const fallbackIds = ['seedream_5.5', 'seedream_4.5', 'seedance_2.5', 'seedance_2.0_fast'];
      for (const fid of fallbackIds) {
        const base = doubaoPool.find((x) => x.id === fid);
        if (!base) continue;
        pushJimeng({
          ...base,
          default: fid === 'seedream_5.5' || fid === 'seedance_2.5',
          qualities: fid === 'seedance_2.5' ? ['720P', '1080P'] : (base.kind === 'image' ? ['2K', '4K'] : ['720P', '1080P']),
          hasQualityParam: true,
          note: '即梦积分 · 登录即梦后可用',
        }, true);
      }
    }
  }
  for (const provider of listProviders(config)) {
    providers.push({
      id: provider.id,
      label: provider.label,
      brand: provider.brand,
      type: provider.type,
      baseUrl: provider.baseUrl,
      hasKey: Boolean(provider.apiKey),
      modelCount: provider.models.length,
    });
    for (const m of provider.models) {
      models.push({
        id: `${provider.id}:${m.id}`,
        model: m.id,
        provider: provider.id,
        providerLabel: provider.label,
        kind: m.kind,
        label: m.label,
        note: m.note,
        default: m.default,
        qualities: m.qualities.slice(),
        counts: m.kind === 'video' ? [1] : [1, 2, 4],
        ratios: PROVIDER_RATIOS.slice(),
        duration: m.duration,
        external: true,
        available: true,
      });
    }
  }
  return { models, providers, brands: BRANDS, jimeng: dj ? { installed: Boolean(dj.installed), loggedIn: Boolean(dj.loggedIn), credits: Math.round(Number(dj.credits) || 0) || 0, detail: (providers.find((p) => p.id === JIMENG_CLI_PROVIDER.id) || {}).detail || '' } : null };
}

module.exports = {
  RATIOS,
  IMAGE_RATIOS,
  VIDEO_RATIOS,
  IMAGE_QUALITIES,
  VIDEO_QUALITIES,
  BRANDS,
  MODEL_IDS,
  IMAGE_MODEL_IDS,
  VIDEO_MODEL_IDS,
  USE_MODEL_BY_ID,
  DEFAULT_MODEL_ID,
  DEFAULT_RATIO,
  LEGACY_MODEL_ALIASES,
  doubaoModels,
  findDoubaoModel,
  defaultDoubaoModelId,
  normalizeDoubaoModelId,
  is2Series,
  durationRangeFor,
  refLimitsFor,
  normalizeRatio,
  normalizeQuality,
  qualityLabelFor,
  normalizeDuration,
  normalizeCount,
  normalizeRefs,
  normalizeGenerateParams,
  sanitizeProvider,
  listProviders,
  resolveModel,
  catalog,
};