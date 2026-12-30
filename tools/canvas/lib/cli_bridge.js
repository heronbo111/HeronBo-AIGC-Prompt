/**
 * 豆包官方 CLI 桥（doubao.exe）。
 *
 * 和 vendor/doubao_cdp.mjs 的区别：
 *   - CDP 桥是"在客户端页面里替他点按钮"，依赖 9333 调试端口和客户端在场；
 *   - 这里是"直接开一个终端 agent 干活"，独立进程、不占调试端口、可并发。
 *
 * 所以生成链路默认走这里，CDP 留作兜底（客户端在、要真 2K、要本地参考图直读时用）。
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const CLI_CANDIDATES = [
  process.env.HERONBO_DOUBAO_CLI,
  // 安装包自带运行件（优先用配套的这份）：_internal 画布往上 6 级到安装根，散装画布往上 4 级，开发目录往上 2 级
  path.join(__dirname, '..', '..', '..', '..', '..', '..', 'runtime', 'doubao_cli', 'app', 'current', 'doubao.exe'),
  path.join(__dirname, '..', '..', '..', '..', 'runtime', 'doubao_cli', 'app', 'current', 'doubao.exe'),
  path.join(__dirname, '..', '..', 'runtime', 'doubao_cli', 'app', 'current', 'doubao.exe'),
  process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'doubao_cli', 'app', 'current', 'doubao.exe'),
  process.env.USERPROFILE && path.join(process.env.USERPROFILE, 'AppData', 'Local', 'doubao_cli', 'app', 'current', 'doubao.exe'),
  (() => { try { return path.join(os.userInfo().homedir, 'AppData', 'Local', 'doubao_cli', 'app', 'current', 'doubao.exe'); } catch { return ''; } })(),
].filter(Boolean);

function resolveCliExe() {
  for (const candidate of CLI_CANDIDATES) {
    try {
      if (candidate && fs.existsSync(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return '';
}

const RATIO_TEXT = {
  '1:1': '1:1 方形',
  '3:4': '3:4 竖版',
  '4:3': '4:3 横版',
  '9:16': '9:16 竖屏',
  '16:9': '16:9 横屏',
  '2:3': '2:3 竖版',
  '3:2': '3:2 横版',
  '21:9': '21:9 宽幅',
};

/**
 * CLI 是 agent，不是无脑 API，所以指令要写得像交给同事的活儿：
 * 说清做什么、用什么参数、参考图在哪、结果怎么交回来。
 */
const DIALOG_VIDEO_MODELS = [
  'seedance_2.0_fast', 'seedance_2.0', 'seedance_2.0_mini',
  'seedance_2.5', 'seedance_2.5_flash', 'seedance_2.6', 'seedance_2.6_flash',
];
const DIALOG_VIDEO_RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];

function dialogResolutionPool(modelVersion) {
  if (modelVersion === 'seedance_2.6') return ['720p', '1080p', '4k'];
  if (modelVersion === 'seedance_2.5' || modelVersion === 'seedance_2.6_flash') return ['720p', '1080p'];
  return ['720p'];
}

/** 把画布视频卡的模型、比例、时长、清晰度换算成对话 video_generation 工具严格支持的值。 */
function resolveDialogVideoSpec(input = {}) {
  const warnings = [];
  const rawModel = String(input.model || input.model_version || '').trim().toLowerCase();
  let modelVersion = DIALOG_VIDEO_MODELS.find((m) => m === rawModel) || '';
  if (!modelVersion) {
    if (/seedance_v?2\.5/.test(rawModel)) modelVersion = rawModel.includes('flash') ? 'seedance_2.5_flash' : 'seedance_2.5';
    else if (/seedance_v?2\.6/.test(rawModel)) modelVersion = rawModel.includes('flash') ? 'seedance_2.6_flash' : 'seedance_2.6';
    else if (/seedance_v?2\.0.*mini/.test(rawModel)) modelVersion = 'seedance_2.0_mini';
    else if (/seedance_v?2\.0.*fast/.test(rawModel)) modelVersion = 'seedance_2.0_fast';
    else if (/seedance_v?2\.0/.test(rawModel)) modelVersion = 'seedance_2.0';
    else modelVersion = 'seedance_2.5';
    warnings.push(`对话出片通道里找不到原模型的同名档位，这次自动改用「${modelVersion}」生成`);
  }

  const is2 = modelVersion.indexOf('seedance_2.0') === 0;
  const minDur = 4;
  const maxDur = is2 ? 15 : 30;
  let duration = Math.round(Number(input.duration));
  if (!Number.isFinite(duration) || duration <= 0) duration = 10;
  if (duration < minDur || duration > maxDur) {
    const clamped = Math.max(minDur, Math.min(maxDur, duration));
    warnings.push(`「${modelVersion}」时长支持 ${minDur}~${maxDur} 秒，已把 ${duration} 秒调整为 ${clamped} 秒`);
    duration = clamped;
  }

  const rawRatio = String(input.ratio || 'auto').trim() || 'auto';
  let ratio = rawRatio;
  if (!DIALOG_VIDEO_RATIOS.includes(ratio)) {
    if (ratio === '2:3') ratio = '3:4';
    else if (ratio === '3:2') ratio = '4:3';
    else ratio = '9:16';
    warnings.push(rawRatio === 'auto'
      ? `对话出片要选固定画面比例，这次默认按竖屏 ${ratio} 出（想要横屏可以先把视频卡比例改成 16:9）`
      : `对话出片不支持 ${rawRatio} 比例，这次自动按最接近的 ${ratio} 出`);
  }

  const pool = dialogResolutionPool(modelVersion);
  const qText = String(input.quality || input.resolution || '').trim().toLowerCase();
  let wantQ = '';
  if (/4k/.test(qText)) wantQ = '4k';
  else if (/1080/.test(qText)) wantQ = '1080p';
  else if (/720|480/.test(qText)) wantQ = '720p';
  let resolution = '';
  if (wantQ) {
    if (pool.includes(wantQ)) {
      resolution = wantQ;
    } else {
      resolution = pool[pool.length - 1];
      warnings.push(`「${modelVersion}」在对话出片里最高只支持 ${resolution.toUpperCase()}，已把清晰度从 ${wantQ.toUpperCase()} 调成 ${resolution.toUpperCase()}`);
    }
  }

  const rawName = String(input.videoName || input.title || input.prompt || '画布视频').replace(/[\r\n\t]+/g, ' ').replace(/\s{2,}/g, ' ').trim();
  const videoName = (rawName.slice(0, 12) || '画布视频');

  return { modelVersion, ratio, duration, resolution, videoName, warnings };
}

function _classifyRefGroups(refGroups) {
  const groups = { images: [], videos: [], audios: [] };
  const pushByExt = (file, forcedKind) => {
    const f = String(file || '').trim();
    if (!f) return;
    const ext = path.extname(f).toLowerCase();
    let kind = forcedKind;
    if (!kind) {
      if (['.mp4', '.mov', '.webm', '.m4v'].includes(ext)) kind = 'video';
      else if (['.mp3', '.wav', '.m4a', '.ogg', '.flac', '.aac'].includes(ext)) kind = 'audio';
      else kind = 'image';
    }
    const bucket = kind === 'video' ? groups.videos : (kind === 'audio' ? groups.audios : groups.images);
    if (!bucket.includes(f)) bucket.push(f);
  };
  if (Array.isArray(refGroups)) {
    refGroups.forEach((f) => pushByExt(f, ''));
  } else if (refGroups && typeof refGroups === 'object') {
    (refGroups.images || []).forEach((f) => pushByExt(f, 'image'));
    (refGroups.videos || []).forEach((f) => pushByExt(f, 'video'));
    (refGroups.audios || []).forEach((f) => pushByExt(f, 'audio'));
  }
  return groups;
}

/**
 * 视频带声音参考时的出片指令：按画布参考顺序列出编号与文件对照，
 * 让提示词里的 @图N 与画布参考栏第 N 个参考一一对应，音频放进 input_audio_urls。
 */
function buildDialogVideoPrompt(task, orderedRefs) {
  const spec = (task && task.dialogSpec) || resolveDialogVideoSpec(task || {});
  let items = [];
  if (Array.isArray(orderedRefs)) {
    if (orderedRefs.length && typeof orderedRefs[0] === 'object' && orderedRefs[0] !== null && orderedRefs[0].file) {
      items = orderedRefs.map((r) => ({ kind: r.kind === 'audio' || r.kind === 'video' ? r.kind : 'image', file: String(r.file) })).filter((r) => r.file);
    } else if (orderedRefs.length) {
      const g = _classifyRefGroups(orderedRefs);
      items = [
        ...g.images.map((file) => ({ kind: 'image', file })),
        ...g.videos.map((file) => ({ kind: 'video', file })),
        ...g.audios.map((file) => ({ kind: 'audio', file })),
      ];
    }
  } else if (orderedRefs && typeof orderedRefs === 'object') {
    const g = _classifyRefGroups(orderedRefs);
    items = [
      ...g.images.map((file) => ({ kind: 'image', file })),
      ...g.videos.map((file) => ({ kind: 'video', file })),
      ...g.audios.map((file) => ({ kind: 'audio', file })),
    ];
  }
  const images = items.filter((x) => x.kind === 'image').map((x) => x.file);
  const videos = items.filter((x) => x.kind === 'video').map((x) => x.file);
  const audios = items.filter((x) => x.kind === 'audio').map((x) => x.file);

  const userPrompt = String((task && task.prompt) || '（未填写，请根据参考素材生成一条自然流畅的视频）');
  let fullPrompt = userPrompt;
  if (audios.length) {
    const tags = audios.map((_, i) => `<音频${i + 1}>`).join('、');
    const posDesc = audios.length === 1 ? 'input_audio_urls 数组中的第 1 段音频' : `按顺序对应 input_audio_urls 数组中的第 1 到第 ${audios.length} 段音频`;
    fullPrompt += `\n\n【声音参考要求】输入音频 ${tags} 用于参考说话人的音色、音质、语速与表达习惯（${tags} 对应 ${posDesc}，分配给画面中开口说话的人物；这段音频只提供声音特征参考，不作为背景音乐播放，也不直接当作整段固定音轨使用）。请让画面中的说话人使用这段参考声音的音色与语气自然开口说中文台词：若上方提示词里已写明引号内的具体台词，就严格逐字说出该台词；若上方提示词只描述了画面情节而未写具体台词，请结合画面情景与参考音频的说话内容，用这段参考音色自然说出与画面契合、长度与 ${spec.duration} 秒视频时长匹配的中文台词。要求人物说话有清晰人声，口型与声音自然匹配，成片不要静音。`;
  }

  const lines = [
    '请直接调用你内置的 video_generation 工具提交 1 条视频生成任务。',
    '本次参数与消耗已由用户在画布上确认过，授权你直接执行：不要再向用户提问确认，不要只写方案，也不要用 media-kit 剪辑/拼接旧视频代替调用 video_generation。',
    '',
    '【video_generation 参数：字段名一个字母都不能改，严格按下面传】',
    `- video_name: ${JSON.stringify(spec.videoName)}`,
    `- model_version: "${spec.modelVersion}"`,
    `- ratio: "${spec.ratio}"`,
    `- duration: ${spec.duration}`,
  ];
  if (spec.resolution) {
    lines.push(`- resolution: "${spec.resolution}"`);
  } else {
    lines.push('- resolution: 不传这个参数（让工具使用模型默认清晰度，绝对不要自己编一个清晰度传进去）');
  }
  lines.push('- prompt: 把下面【最终 prompt 完整文本】开始标记与结束标记之间的全部内容一字不差完整复制进去（包含末尾的声音参考要求段落），不要增删、不要总结、不要改写、不要加 Markdown 标记');
  lines.push('');
  lines.push('【最终 prompt 完整文本 开始】');
  lines.push(fullPrompt);
  lines.push('【最终 prompt 完整文本 结束】');

  if (items.length) {
    const kindText = { image: '图片', video: '视频', audio: '音频' };
    lines.push('');
    lines.push('【参考素材编号对照：prompt 里的 @图N 对应下面第 N 个参考】');
    items.forEach((it, i) => {
      lines.push(`- 第${i + 1}个参考（@图${i + 1}）→ ${kindText[it.kind]}：${it.file}`);
    });
    lines.push('');
    lines.push('【video_generation 三个参考数组：有素材的填链接，没素材的传空数组 []，三个参数都必须传】');
    lines.push(`- image_reference_url_list（共 ${images.length} 个）：${images.length ? images.map((f) => JSON.stringify(f)).join(', ') : '[]'}`);
    lines.push(`- input_video_urls（共 ${videos.length} 个）：${videos.length ? videos.map((f) => JSON.stringify(f)).join(', ') : '[]'}`);
    lines.push(`- input_audio_urls（共 ${audios.length} 个，一个都不能漏）：${audios.length ? audios.map((f) => JSON.stringify(f)).join(', ') : '[]'}`);
    lines.push('传参方式：video_generation 只认 https 链接。请先用你环境里的文件上传工具（如 FileBatchUpload）把上面每一个本地文件路径上传成 https 链接，再分别放进上面三个对应数组里；绝对不要把本地路径直接塞进数组，也不要把音频放进图片或视频数组。');
  }

  lines.push('');
  lines.push('【工具返回与最终回复格式（重要，严格照做）】');
  lines.push('1. video_generation 是异步工具：调用成功后工具会立刻返回一段含 "video_task_id" 的结果，这代表任务已经受理并在后台生成，成片随后会由系统自动投递到本对话。');
  lines.push('2. 只要工具返回里拿到了 video_task_id（成功受理），就绝对不要再调用第二次 video_generation，也不要等待视频生成完，更不要编造 RESULT_URL；直接只回复下面这一行结束本轮（不要带任何其他文字）：');
  lines.push('TASK_SUBMITTED: <这里填工具返回的 video_task_id 数字>');
  lines.push('3. 如果工具调用直接报错、没有返回 video_task_id（例如版权或审核拦截、模型不支持当前参考组合、额度或会员不足、参数错误等），禁止伪造 task_id 或链接，直接只回复一行：');
  lines.push('SUBMIT_ERROR: <工具返回的具体错误原因，用简洁中文写清楚>');
  return lines.join('\n');
}

function buildPrompt(task, refFiles) {
  const isVideo = task.kind === 'video';
  const lines = [];

  lines.push(isVideo
    ? '请用豆包的视频生成工具完成下面这一件事，不要解释过程，不要额外发挥。'
    : '请用豆包的生图工具完成下面这一件事，不要解释过程，不要额外发挥。');

  lines.push('');
  lines.push(`内容要求：${task.prompt || '（未填写，请按比例生成一张通用图片）'}`);

  const ratio = RATIO_TEXT[task.ratio] || task.ratio || '1:1 方形';
  lines.push(`画面比例：${ratio}`);

  if (isVideo) {
    lines.push(`时长：${Number(task.duration) || 5} 秒`);
  } else {
    lines.push(`数量：${Number(task.count) || 1} 张`);
  }

  if (task.quality) {
    lines.push(isVideo
      ? `清晰度：${task.quality}（硬性要求：1080P 指 1920×1080，不要拿 1280×720 充数；如果当前模型或档位只能出 720P，必须在交付时明说，不要含糊带过）`
      : `清晰度：${task.quality}`);
  }
  if (task.model) lines.push(`模型：${task.model}`);

  if (refFiles.length) {
    lines.push('');
    lines.push('参考图（编号与提示词里的 @图N 一一对应，本机文件请先上传取到 URL 再按编号传入；不要凭空描述它们的内容）：');
    refFiles.forEach((file, i) => lines.push(`- 图${i + 1}（@图${i + 1}）：${file}`));
  }

  lines.push('');
  lines.push('约束：不要用本机工具改图、补分辨率、换尺寸、重绘或另存副本；只交付生图/生视频工具给你的原图。');
  lines.push('');
  lines.push('交付方式：生成完成后，把每个结果的完整链接单独占一行输出，格式严格为');
  lines.push('RESULT_URL: https://...');
  lines.push('不要用 Markdown 链接，不要加序号，不要额外文字。');
  if (isVideo) {
    lines.push('链接之外再补一行实际参数，格式为');
    lines.push('ACTUAL: 宽x高, 时长秒数（按生成结果的真实参数填，不要照抄我的要求）');
  }

  return lines.join('\n');
}

/** 从 CLI 的流式输出里捞结果链接。短链形如 https://aka.doubaocdn.com/s/xxxx */
function extractUrls(text) {
  const seen = new Set();
  const marked = /RESULT_URL:\s*(https:\/\/[^\s<>"'）)]+)/g;
  let m;
  while ((m = marked.exec(text)) !== null) seen.add(m[1].trim());
  const loose = /https:\/\/aka\.doubaocdn\.com\/s\/[A-Za-z0-9_-]+/g;
  while ((m = loose.exec(text)) !== null) seen.add(m[0]);
  const generic = /https:\/\/(?:aka\.doubaocdn\.com|lf-flow-web-cdn\.doubao\.com)\/[^\s<>"'）)]+/g;
  while ((m = generic.exec(text)) !== null) seen.add(m[0]);
  // 2026-11-23 加：豆包在回复里贴成品是 Markdown 的 [Image](…) / [Video](…)，
  // 域名是 *-flow-imagex-sign.byteimg.com，之前这几种一条都认不出来。
  const md = /\[(?:Image|Video|图片|视频)\]\(\s*(https:\/\/[^\s)]+)\s*\)/g;
  while ((m = md.exec(text)) !== null) seen.add(m[1].trim());
  const imgx = /https:\/\/[A-Za-z0-9.-]*flow-imagex-sign\.byteimg\.com\/[^\s<>"'）)\]]+/g;
  while ((m = imgx.exec(text)) !== null) seen.add(m[0]);
  return [...seen];
}

/**
 * 同一张成品它往往既给直链又给短链，全收会重复落两份。
 * 有直链就用直链（省一次跳转），一张直链都没有才退回用短链。
 */
function pickUrls(urls) {
  const direct = urls.filter((u) => /flow-imagex-sign\.byteimg\.com/.test(u));
  const short = urls.filter((u) => /aka\.doubaocdn\.com\/s\//.test(u));
  const other = urls.filter((u) => !direct.includes(u) && !short.includes(u));
  return direct.length ? [...direct, ...other] : [...short, ...other];
}

/**
 * 把一个会话的历史导出来，取最后一条回复的正文。
 * CLI 的回答不走 stdout（2026-11-23 实测），只能这样捞。
 */
function exportSession(exe, sid, timeoutMs = 90000, tailCount = 2) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (payload) => {
      if (done) return;
      done = true;
      resolve(payload);
    };
    let child;
    try {
      child = spawn(exe, ['--export', String(sid)], {
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return finish({ ok: false, text: '', error: error.message });
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish({ ok: false, text: out }); }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', () => { /* 导出时的日志不用 */ });
    child.on('close', () => {
      clearTimeout(timer);
      // 输出前面会混 [cli-chat] 的日志行，只认第一对括号里的那段 JSON
      const a = out.indexOf('[');
      const b = out.lastIndexOf(']');
      const body = (a >= 0 && b > a) ? out.slice(a, b + 1) : out;
      try {
        const rows = JSON.parse(body);
        // 取最后几条：新建会话就一条；老会话取两条也够把成品直链带出来（最后一条常常只剩短链）。
        const count = Math.max(1, Number(tailCount) || 2);
        const tail = Array.isArray(rows) && rows.length ? rows.slice(-count) : [];
        const text = tail.map((r) => String((r && (r.response || r.query)) || '')).filter(Boolean).join('\n\n');
        finish({ ok: Boolean(text.trim()), text });
      } catch {
        finish({ ok: false, text: out });
      }
    });
    child.on('error', (error) => { clearTimeout(timer); finish({ ok: false, text: '', error: error.message }); });
  });
}

/**
 * 导出一个会话，但保留结构化条目（不拼接）。
 * 兜底抓取靠它：页面抓不到时，豆包那一轮的回复一定躺在会话里，按「最后一条」取就行。
 */
function exportRows(exe, sid, timeoutMs = 90000) {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (payload) => {
      if (done) return;
      done = true;
      resolve(payload);
    };
    let child;
    try {
      child = spawn(exe, ['--export', String(sid)], {
        windowsHide: true,
        env: { ...process.env, NO_COLOR: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return finish({ ok: false, rows: [], error: error.message });
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finish({ ok: false, rows: [], error: 'timeout' });
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', () => { /* 导出时的日志不用 */ });
    child.on('close', () => {
      clearTimeout(timer);
      const a = out.indexOf('[');
      const b = out.lastIndexOf(']');
      const body = (a >= 0 && b > a) ? out.slice(a, b + 1) : out;
      try {
        const rows = JSON.parse(body);
        finish({ ok: Array.isArray(rows), rows: Array.isArray(rows) ? rows : [] });
      } catch (error) {
        finish({ ok: false, rows: [], error: error.message });
      }
    });
    child.on('error', (error) => { clearTimeout(timer); finish({ ok: false, rows: [], error: error.message }); });
  });
}

/**
 * 跑一次 CLI。返回 { ok, urls, text, stdout, stderr, reason }。
 * 不抛异常——调用方根据 ok 决定后续，避免一个生成失败把整条队列打挂。
 *
 * 2026-11-23 实测修正（这条路之前一直是废的，三处都错了）：
 *   1. `-C` 必须写在 `-p` 前面，写后面直接报「invalid_arguments」；
 *   2. 它的回答根本不走 stdout，而是落进它自己开的那段会话——只能 `--export` 捞；
 *   3. 它跑完不自己退出，得我们收尾（先导出，再掐进程）。
 */
/** 命令行有时不返链接、直接把成品写在工作目录里。翻一遍这次跑完之后新出现的图片/视频。 */
const MEDIA_EXT = new Set(['.png', '.jpg', '.jpeg', '.webp', '.bmp', '.mp4', '.mov', '.webm', '.gif']);
function scanNewFiles(dir, sinceTs) {
  const found = [];
  const walk = (d) => {
    let list = [];
    try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const ent of list) {
      const full = path.join(d, ent.name);
      if (ent.isDirectory()) {
        if (ent.name === 'node_modules' || ent.name === '.git') continue;
        walk(full);
        continue;
      }
      if (!MEDIA_EXT.has(path.extname(ent.name).toLowerCase())) continue;
      try {
        const st = fs.statSync(full);
        if (st.size > 1024 && st.mtimeMs >= sinceTs - 3000) found.push({ path: full, size: st.size, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    }
  };
  walk(dir);
  found.sort((a, b) => a.mtime - b.mtime);
  return found;
}

/** 拼命令行参数；单独拿出来方便自测，顺序按豆包 CLI 的规矩：-C 在前，-p 紧跟提示词。 */
function cliArgs({ workDir, prompt, model = '', effort = '', resumeSessionId = '' }) {
  const args = ['-C', workDir];
  if (resumeSessionId) args.push('--resume', String(resumeSessionId));
  args.push('-p', prompt);
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  args.push(
    '--permission-mode', 'always_allow',
    // 逐行 JSON：能看到它开没开、在调什么工具、什么时候出结果，进度条靠这个走。
    '--output-format', 'stream-json',
  );
  return args;
}

function runCli({
  prompt,
  workDir,
  timeoutMs = 480000,
  model = '',
  effort = '',
  resumeSessionId = '',
  latestOnly = false,
  submitOnly = false,
  onLog = () => {},
  onEvent = () => {},
  onStage = () => {},
  env = process.env,
}) {
  const exe = resolveCliExe();
  if (!exe) return Promise.resolve({ ok: false, reason: 'cli_not_found', urls: [], text: '', stdout: '', stderr: '' });

  try { fs.mkdirSync(workDir, { recursive: true }); } catch { /* ignore */ }

  return new Promise((resolve) => {
    let stderr = '';
    let conversationId = resumeSessionId ? String(resumeSessionId) : '';
    let replyText = '';
    let submitTaskId = '';
    const startedAt = Date.now();
    let collecting = false;
    let resolved = false;
    let child = null;
    let timer = null;

    const settle = (payload) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve(payload);
    };

    // 异步收单模式：只拿 video_task_id 就收工返回，不在本地干等几分钟的成片。
    const collectSubmitted = async (reason) => {
      try { fs.writeFileSync(path.join(workDir, 'stderr.log'), stderr, 'utf8'); } catch { /* ignore */ }
      const findTid = (s) => {
        const m = String(s || '').match(/TASK_SUBMITTED:\s*(\d{6,30})/) || String(s || '').match(/video_task_id[^\d]{1,12}(\d{6,30})/);
        return m ? m[1] : '';
      };
      let tid = submitTaskId || findTid(replyText);
      const directUrl = (replyText.match(/RESULT_URL:\s*(https:\/\/[^\s)]+)/) || [])[1] || '';
      if (!tid && directUrl) {
        try { child && child.kill(); } catch { /* ignore */ }
        settle({ ok: true, submittedAsync: false, reason: 'ok', urls: [directUrl], files: [], text: replyText, sessionId: conversationId, code: null, stdout: '', stderr: stderr.slice(-4000), exportError: '' });
        return;
      }
      if (!tid && conversationId) {
        // 流里没抓到任务号时，只导一次会话兜底查 task_id（最多 25 秒，绝不反复卡导出）。
        try {
          const ex = await exportSession(exe, conversationId, 25000, 1);
          const combined = (ex && ex.ok ? String(ex.text || '') : '') + '\n' + replyText;
          tid = findTid(combined);
          if (!tid && ex && ex.ok && !replyText.trim()) replyText = String(ex.text || '');
        } catch { /* ignore */ }
      }
      try { child && child.kill(); } catch { /* ignore */ }
      if (tid) {
        settle({ ok: true, submittedAsync: true, videoTaskId: tid, reason: 'submitted', urls: [], files: [], text: replyText, sessionId: conversationId, code: null, stdout: '', stderr: stderr.slice(-4000), exportError: '' });
        return;
      }
      settle({ ok: false, reason: reason === 'timeout' ? 'timeout' : 'submit_failed', urls: [], files: [], text: replyText, sessionId: conversationId, code: null, stdout: '', stderr: stderr.slice(-4000), exportError: '' });
    };

    // 收尾：先把这一轮的会话导出来（回答都在这儿），再掐进程。
    const collect = async (reason) => {
      if (collecting) return;
      collecting = true;
      if (submitOnly) {
        await collectSubmitted(reason);
        return;
      }
      // 它全程的状态事件都走 stderr，落一份盘上，出问题能直接翻。
      try { fs.writeFileSync(path.join(workDir, 'stderr.log'), stderr, 'utf8'); } catch { /* ignore */ }
      let text = '';
      let exportError = '';
      if (conversationId) {
        // 它提交完就退，回答是异步落库的：刚退那会儿经常还导不到，等几秒再试
        for (let i = 0; i < 6; i++) {
          const ex = await exportSession(exe, conversationId, 90000, latestOnly ? 1 : 2);
          if (ex.ok && (ex.text || '').trim()) { text = ex.text; exportError = ''; break; }
          exportError = ex.ok ? '会话里还没内容' : (ex.error || '导出会话失败');
          await new Promise((r) => setTimeout(r, 1500));
        }
      }
      if (!text.trim() && replyText.trim()) text = replyText;
      const urls = pickUrls(extractUrls(text));
      // 它常把成品直接落在工作目录里。链接被 CDN 限流时（514），这是唯一拿得到的成品。
      // 有链接就不用本地文件，免得它自己补分辨率、补白板的那份顶掉原图。
      const files = urls.length ? [] : scanNewFiles(workDir, startedAt);
      try { child && child.kill(); } catch { /* ignore */ }
      const ok = urls.length > 0 || files.length > 0;
      settle({
        ok,
        reason: ok ? 'ok' : (conversationId ? 'no_url' : reason),
        urls,
        files,
        text,
        sessionId: conversationId,
        code: null,
        stdout: '',
        stderr: stderr.slice(-4000),
        exportError,
      });
    };

    timer = setTimeout(() => { collect('timeout'); }, timeoutMs);

    try {
      child = spawn(exe, cliArgs({ workDir, prompt, model, effort, resumeSessionId }), {
        cwd: workDir,
        windowsHide: true,
        env: { ...env, NO_COLOR: '1' },
        // stdin 接到空设备：给它一个能一直等输入的句柄，它就永远不退
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      settle({ ok: false, reason: 'spawn_failed', urls: [], text: '', stdout: '', stderr: '', error: error.message });
      return;
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    // 逐行吃掉 JSON 事件：谁在跑、在调什么工具、出没出结果，都从这儿报出去。
    let lineBuf = '';
    const eatLine = (line) => {
      const raw = line.trim();
      if (!raw || raw[0] !== '{') return;
      let evt = null;
      try { evt = JSON.parse(raw); } catch { return; }
      if (!evt || typeof evt.type !== 'string') return;
      if (evt.type === 'system' && evt.session_id && !conversationId) {
        conversationId = String(evt.session_id);
        onStage('init', '已连上豆包');
        return;
      }
      if (evt.type === 'stream_event') {
        const d = evt.event && evt.event.delta;
        if (d && d.type === 'text_delta' && d.text) replyText += d.text;
        onStage('writing', '豆包在回应');
        return;
      }
      if (submitOnly && !submitTaskId && raw.includes('video_task_id')) {
        const m = raw.match(/video_task_id\\?"\s*:\s*\\?"(\d{6,30})\\?"/) || raw.match(/video_task_id[^\d]{1,12}(\d{6,30})/);
        if (m) submitTaskId = m[1];
      }
      if (evt.type === 'assistant') {
        for (const block of (evt.message && evt.message.content) || []) {
          if (!block || typeof block.type !== 'string') continue;
          if (block.type === 'text' && block.text) replyText += block.text;
          if (block.type === 'tool_use') onStage('tool', String(block.name || ''));
        }
        return;
      }
      if (evt.type === 'result') onStage('result', '已出结果');
    };

    child.stdout.on('data', (chunk) => {
      onLog(chunk);
      lineBuf += chunk;
      if (lineBuf.length > 8 * 1024 * 1024) lineBuf = lineBuf.slice(-2 * 1024 * 1024);
      let nl = lineBuf.indexOf('\n');
      while (nl >= 0) {
        eatLine(lineBuf.slice(0, nl));
        lineBuf = lineBuf.slice(nl + 1);
        nl = lineBuf.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      onEvent(chunk);
      if (stderr.length > 1024 * 1024) stderr = stderr.slice(-512 * 1024);
      if (!conversationId) {
        // 它开一场就报一行：{"type":"session","session_id":"38455964790853122"}
        const cid = stderr.match(/"session_id":"(\d{10,})"/) || stderr.match(/"conversation_id":"(\d{10,})"/);
        if (cid) conversationId = cid[1];
      }
      // 它自己说「这一轮结束了」就收工，别干等到超时
      if (!collecting && /"eventName":"im_stream_closed"/.test(chunk) && /"is_finish":true/.test(chunk)) {
        setTimeout(() => { collect('stream_closed'); }, submitOnly ? 2200 : 1200);   // 给导出和 stdout 落库留一点时间
      }
    });
    child.on('error', (error) => settle({ ok: false, reason: 'child_error', urls: [], text: '', stdout: '', stderr: stderr.slice(-2000), error: error.message }));
    child.on('close', (code) => {
      // 正常是 stream_closed 先收尾；万一它自己退了，这里兜一层
      if (!collecting) collect(code === 0 ? 'exit' : 'exit_nonzero');
    });
  });
}

/** 下载 CLI 返回的短链。豆包 CDN 短链是公开可取的，失败就把错误交给调用方。
 *  2026-11-23 实踩：不给超时，偶尔会一直挂着（任务卡在「取回中」十几分钟），
 *  所以这里 30 秒还拿不到字节就主动断。 */
async function downloadUrl(url, timeoutMs = 30000) {
  const controller = new AbortController();
  const timer = setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) HeronBoWorkbench' },
    });
    if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const mime = String(res.headers.get('content-type') || '').split(';')[0].trim();
    return { buffer: buf, mime };
  } finally {
    clearTimeout(timer);
  }
}

// 在豆包页面里按任务号查异步出片的那条专属结果消息：拿到视频地址返回 success，拿到官方失败原因返回 failed，还在生成返回 running。
const DIALOG_VIDEO_CHECK_JS = String.raw`
  const convId = __args[0];
  const taskId = String(__args[1] || '');
  if (!taskId) return { state: 'running' };
  const msvc = (() => {
    try { return window.__hbMod.scanCache((v) => (v && typeof v.LatestMessageList === 'function' ? v : null)); } catch (e) {}
    try {
      const c = (window.__hbReq && window.__hbReq.c) || {};
      for (const id of Object.keys(c)) {
        try {
          const exp = c[id] && c[id].exports;
          if (!exp || typeof exp !== 'object') continue;
          for (const k of Object.keys(exp)) {
            const v = exp[k];
            if (v && typeof v === 'object' && typeof v.LatestMessageList === 'function') return v;
          }
        } catch (e) {}
      }
    } catch (e) {}
    return null;
  })();
  if (!msvc) return { state: 'running' };
  let lr;
  try {
    lr = await msvc.LatestMessageList({ request_list: [{ conversation_id: String(convId), batch_size: 50 }] });
  } catch (e) {
    return { state: 'running' };
  }
  const ld = (lr && lr.data) ? lr.data : lr;
  const mm = (ld && ld.message_map) || {};
  const msgs = [];
  for (const k of Object.keys(mm)) if (Array.isArray(mm[k])) msgs.push(...mm[k]);
  const parseJson = (s) => {
    try { return JSON.parse(s); } catch (e) { return null; }
  };
  // 发起出片的那条主回复 ext.commerce_usage_data_v1 存着官方记下的真实扣点（含视频生成点数，失败退回也会更新），直接读这里不用自己估单价
  const costInfo = (() => {
    const found = [];
    for (const m of msgs) {
      if (!m || String(m.content || '').indexOf(taskId) < 0) continue;
      let ext = m.ext || {};
      if (typeof ext === 'string') ext = parseJson(ext) || {};
      if (!ext.commerce_usage_data_v1) continue;
      const u = typeof ext.commerce_usage_data_v1 === 'string' ? parseJson(ext.commerce_usage_data_v1) : ext.commerce_usage_data_v1;
      if (!u || typeof u !== 'object') continue;
      const items = Array.isArray(u.items) ? u.items : [];
      const valText = String((u.summary && u.summary.value) || (items[0] && items[0].value) || '').trim();
      const fullText = String(u.full_text || u.compact_full_text || (items[0] && items[0].label) || '').trim();
      const poolLabel = String((items[0] && items[0].label) || '').replace(/^本轮消耗/, '').trim();
      const isFree = valText.indexOf('免费') >= 0 || (!valText && fullText.indexOf('免费') >= 0);
      const mNum = valText.match(/[0-9]+(?:\.[0-9]+)?/);
      if (mNum) {
        found.push({ ts: Number(m.create_time || 0) || 0, cost: { points: Number(mNum[0]), poolLabel, fullText, free: false } });
      } else if (isFree) {
        found.push({ ts: Number(m.create_time || 0) || 0, cost: { points: 0, poolLabel, fullText, free: true } });
      }
    }
    found.sort((a, b) => b.ts - a.ts);
    return found.length ? found[0].cost : null;
  })();
  let target = msgs.find((m) => String(m.local_message_id || '') === ('moa_video_async_' + taskId));
  if (!target) {
    target = msgs.find((m) => {
      const loc = String(m.local_message_id || '');
      const body = String(m.content || '') + ' ' + (typeof m.ext === 'string' ? m.ext : JSON.stringify(m.ext || ''));
      if (loc.indexOf('moa_video_async_') === 0 && body.indexOf(taskId) >= 0) return true;
      return loc.indexOf('moa_video_async_') !== 0 && body.indexOf(taskId) >= 0 && (body.indexOf('creation_block') >= 0 || body.indexOf('video_model') >= 0);
    });
  }
  if (!target) return { state: 'running', cost: costInfo };
  const b64Url = (s) => {
    if (typeof s !== 'string' || s.length < 24 || !/^[A-Za-z0-9+/=]+$/.test(s)) return '';
    try {
      const bin = atob(s);
      const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      const u = new TextDecoder().decode(bytes);
      return /^https?:\/\//.test(u) ? u : '';
    } catch (e) { return ''; }
  };
  const urls = [];
  const nowmUrls = [];
  const vids = [];
  const pushUrl = (u, front) => {
    if (!u || typeof u !== 'string' || !/^https?:\/\//.test(u)) return;
    if (/\.(jpg|jpeg|png|webp|gif)(\?|$)/i.test(u)) return;
    if (urls.includes(u)) return;
    if (front) urls.unshift(u); else urls.push(u);
  };
  const texts = [];
  let blocks = parseJson(target.content || '[]');
  if (!Array.isArray(blocks)) blocks = [];
  for (const b of blocks) {
    if (!b || b.block_type === 10056 || b.block_type === 10024) continue;
    const body = parseJson(b.content_v2 || b.content || '');
    if (!body || typeof body !== 'object') continue;
    if (b.block_type === 10000) {
      const tb = body.text_block || body;
      if (tb && typeof tb.text === 'string' && tb.text.trim()) texts.push(tb.text.trim());
      continue;
    }
    const creations = (body.creation_block && body.creation_block.creations) || body.creations || [];
    if (Array.isArray(creations)) {
      for (const c of creations) {
        const v = c && c.video;
        if (!v) continue;
        if (v.download_url) pushUrl(v.download_url, true);
        if (v.vid && !vids.includes(v.vid)) vids.push(v.vid);
        const vm = typeof v.video_model === 'string' ? parseJson(v.video_model) : v.video_model;
        if (vm && vm.video_list && typeof vm.video_list === 'object') {
          for (const vk of Object.keys(vm.video_list)) {
            const item = vm.video_list[vk] || {};
            const mu = b64Url(item.main_url);
            const bu = b64Url(item.backup_url_1);
            if (mu) pushUrl(mu, false);
            if (bu) pushUrl(bu, false);
          }
        }
      }
    }
  }

  let extObj = target.ext || {};
  if (typeof extObj === 'string') extObj = parseJson(extObj) || {};
  let toolList = extObj.ai_creation_tool_list || [];
  if (typeof toolList === 'string') toolList = parseJson(toolList) || [];
  const statuses = Array.isArray(toolList) ? toolList.map((t) => Number(t && t.status)) : [];
  const failedByStatus = statuses.some((s) => s === 5);

  if (vids.length && !failedByStatus) {
    try {
      const cs = (window.__hbMod && typeof window.__hbMod.creativity === 'function') ? await window.__hbMod.creativity() : null;
      if (cs && typeof cs.GetResourceWithoutWatermark === 'function') {
        const wr = await cs.GetResourceWithoutWatermark({ vid: vids.slice(0, 3) });
        const wd = (wr && wr.data) ? wr.data : (wr || {});
        if (wd && wd.without_watermark !== false && wd.download_video && typeof wd.download_video === 'object') {
          for (const vid of vids.slice(0, 3)) {
            const item = wd.download_video[vid];
            if (!item) continue;
            let u = typeof item.download_url === 'string' ? item.download_url.trim() : '';
            if (!u && item.video_model) {
              const vwm = typeof item.video_model === 'string' ? parseJson(item.video_model) : item.video_model;
              const vList = (vwm && vwm.video_list) || {};
              const firstKey = Object.keys(vList)[0];
              if (firstKey && vList[firstKey] && vList[firstKey].main_url) u = b64Url(vList[firstKey].main_url);
            }
            if (u && /^https?:\/\//.test(u) && !/lr=video_gen_watermark/i.test(u) && !nowmUrls.includes(u)) nowmUrls.push(u);
          }
        }
      }
    } catch (e) {}
    try {
      const vs = (window.__hbMod && typeof window.__hbMod.videoInfo === 'function') ? await window.__hbMod.videoInfo() : null;
      if (vs && typeof vs.GetPlayInfo === 'function') {
        for (const vid of vids.slice(0, 2)) {
          try {
            const pr = await vs.GetPlayInfo({ vid });
            const pd = (pr && pr.data) ? pr.data : pr;
            const list = (pd && pd.play_infos) || [];
            for (const pi of list) {
              if (pi && pi.main) pushUrl(pi.main, false);
            }
          } catch (e) {}
        }
      }
    } catch (e) {}
  }

  const clean = texts.filter((t) => t && !/^TASK_SUBMITTED:/.test(t)).map((t) => t.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const reason = (clean[0] || '').replace('。', '。').slice(0, 360);
  const looksFailedText = /生成失败|审核未通过|未通过审核|版权|侵权|违规|敏感|不支持|无法生成|未能生成|未消耗视频生成额度|额度不足/i.test(reason);
  const hasCreations = blocks.some((b) => b && b.block_type === 2074);
  if (nowmUrls.length && !failedByStatus) return { state: 'success', urls: [...nowmUrls, ...urls.filter((u) => !nowmUrls.includes(u))], nowm: true, cost: costInfo };
  if (urls.length && !failedByStatus) return { state: 'success', urls, nowm: false, cost: costInfo };
  if (failedByStatus || looksFailedText) {
    return { state: 'failed', reason: reason || '视频生成失败，请稍后重试。', cost: costInfo };
  }
  if (!urls.length && !hasCreations && /生成失败|未消耗视频生成额度/.test(reason)) {
    return { state: 'failed', reason, cost: costInfo };
  }
  return { state: 'running', cost: costInfo };
`;


module.exports = {
  resolveDialogVideoSpec, DIALOG_VIDEO_MODELS,
  resolveCliExe,
  buildPrompt,
  buildDialogVideoPrompt,
  extractUrls,
  pickUrls,
  exportSession,
  exportRows,
  cliArgs,
  runCli,
  downloadUrl,
  DIALOG_VIDEO_CHECK_JS,
  RATIO_TEXT,
};
