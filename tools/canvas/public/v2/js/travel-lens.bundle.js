// 水滴透镜（移植自妙搭 travel-lens.ts，仅去除 TS 类型，算法与参数原样保留；配合 .kora-shell 使用）
(function () {
"use strict";
// 移动折射凸透镜引擎（移植自映间 MARGIN travel-lens）：在分段按钮之间拖出一颗液态玻璃气泡透镜，静止时零渲染开销。

const LENS_SPRINGS = {
  slide: { omega: 14, zeta: 0.75 },
  drag: { omega: 40, zeta: 0.999 },
  press: { omega: 16, zeta: 0.6 },
}         ;

const LENS_EXPAND = {
  width: 0.12,
  height: 0.35,
  landingRatio: 0.06,
}         ;

                           
            
            
            
            
 

                                    
                    
                                
                                
                                                
                            
                                             
 

                                   
                    
                      
                               
                                                       
                                      
                                                                       
                                  
                 
                    
                  
 

// 闭式二阶阻尼弹簧单步推进，高帧率下数值稳定
function stepLensSpring(
  value        ,
  velocity        ,
  target        ,
  dt        ,
  omega        ,
  zeta        ,
)                   {
  const x0 = value - target;
  if (zeta < 1) {
    const decay = zeta * omega;
    const wd = omega * Math.sqrt(1 - zeta * zeta);
    const e = Math.exp(-decay * dt);
    const c = Math.cos(wd * dt);
    const s = Math.sin(wd * dt);
    const b = (velocity + decay * x0) / wd;
    return [
      target + e * (x0 * c + b * s),
      e * (velocity * c - (decay * b + wd * x0) * s),
    ];
  }
  const e = Math.exp(-omega * dt);
  const b = velocity + omega * x0;
  return [target + e * (x0 + b * dt), e * (velocity - omega * b * dt)];
}

function computeLensPadding(trackHeight        , scrollableX         ) {
  return {
    padX: scrollableX ? 0 : 16,
    padTop: Math.round(trackHeight * 0.3 + 6),
    padBottom: Math.round(trackHeight * 1.1 + 8),
  };
}

const VERT_SRC = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  vec2 pos = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  v_uv = pos;
  gl_Position = vec4(pos * 2.0 - 1.0, 0.0, 1.0);
}
`;

const FRAG_SRC = `#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_front;
uniform vec2 u_canvasSize;
uniform vec2 u_trackOffset;
uniform vec2 u_trackSize;
uniform vec2 u_lensCenter;
uniform vec2 u_lensHalf;
uniform float u_cornerRadius;
uniform float u_press;
uniform float u_landing;
uniform float u_dark;
uniform float u_prism;
uniform float u_minBodyAlpha;
uniform float u_dpr;

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + vec2(r);
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}

vec4 sampleTrack(vec2 posCss) {
  vec2 uv = (posCss - u_trackOffset) / max(u_trackSize, vec2(1.0));
  if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
    return vec4(0.0);
  }
  return texture(u_front, uv);
}

void main() {
  vec2 p = vec2(v_uv.x * u_canvasSize.x, (1.0 - v_uv.y) * u_canvasSize.y);
  vec2 rel = p - u_lensCenter;
  float radius = clamp(u_cornerRadius, 0.0, min(u_lensHalf.x, u_lensHalf.y));
  float sd = sdRoundedBox(rel, u_lensHalf, radius);

  float aa = 1.0 / max(u_dpr, 1.0);
  float inside = (1.0 - smoothstep(-aa * 0.75, aa * 0.75, sd));

  vec2 shadowRel = rel - vec2(0.0, mix(1.0, 5.5, u_press));
  float sdShadow = sdRoundedBox(shadowRel, u_lensHalf * vec2(0.985, 0.94), radius);
  float shadowBlur = mix(3.5, 11.5, u_press);
  float shadowMax = (u_dark > 0.5 ? 0.34 : 0.14) * (0.20 + 0.80 * u_press);
  float shadowA = exp(-max(sdShadow, 0.0) * 2.35 / shadowBlur) * (1.0 - inside) * shadowMax;

  if (inside <= 0.001) {
    fragColor = vec4(0.0, 0.0, 0.0, shadowA);
    return;
  }

  float minHalf = max(2.0, min(u_lensHalf.x, u_lensHalf.y));
  float bevel = max(4.0, minHalf * mix(0.42, 0.58, u_press));
  float u = clamp(-sd / bevel, 0.0, 1.0);
  float t = pow(u, 1.0 / 1.4);
  float h = sqrt(max(0.0, 1.0 - (1.0 - t) * (1.0 - t)));

  float eps = 0.75;
  vec2 gradRaw = vec2(
    sdRoundedBox(rel + vec2(eps, 0.0), u_lensHalf, radius) - sdRoundedBox(rel - vec2(eps, 0.0), u_lensHalf, radius),
    sdRoundedBox(rel + vec2(0.0, eps), u_lensHalf, radius) - sdRoundedBox(rel - vec2(0.0, eps), u_lensHalf, radius)
  );
  float gradLen = length(gradRaw);
  vec2 gradSd = gradLen > 1e-4 ? gradRaw / gradLen : vec2(0.0);

  float domeSlope = (1.0 - t) * (1.0 - 0.25 * t) * smoothstep(0.0, 0.06, u);
  vec2 normalXY = gradSd * domeSlope;

  float mag = 1.0 + 0.085 * u_press;
  vec2 basePos = u_lensCenter + rel / mag;
  float refractPx = min(minHalf, 22.0) * (0.24 + 0.08 * u_prism) * u_press;
  float dispSpread = (0.06 + 0.055 * u_prism) * u_press;

  vec4 sR = sampleTrack(basePos - normalXY * refractPx * (1.0 + dispSpread));
  vec4 sG = sampleTrack(basePos - normalXY * refractPx);
  vec4 sB = sampleTrack(basePos - normalXY * refractPx * (1.0 - dispSpread));

  float chromaAmt = clamp(domeSlope * (0.32 + 0.28 * u_prism) * u_press, 0.0, 0.65);
  float refrA = clamp(max(sG.a, max(sR.a, sB.a) * (0.35 + 0.65 * chromaAmt)), 0.0, 1.0);
  vec3 refrRgb = mix(sG.rgb, vec3(sR.r, sG.g, sB.b), chromaAmt);
  refrRgb = min(refrRgb, vec3(refrA));

  float localY = clamp((rel.y / max(u_lensHalf.y, 1.0)) * 0.5 + 0.5, 0.0, 1.0);
  float bodyA = u_dark > 0.5
    ? mix(0.12, 0.048, u_press) + (1.0 - localY) * 0.032 * u_press
    : mix(0.42, 0.16, u_press) + (1.0 - localY) * 0.06 * u_press;
  bodyA = max(bodyA, u_minBodyAlpha);
  vec3 bodyCol = u_dark > 0.5
    ? mix(vec3(0.86, 0.93, 1.0), vec3(1.0), 1.0 - localY)
    : vec3(1.0, 0.996, 0.99);

  vec3 outRgb = bodyCol * bodyA;
  float outA = bodyA;

  outRgb = refrRgb + outRgb * (1.0 - refrA);
  outA = refrA + outA * (1.0 - refrA);

  float edgeBand = pow(1.0 - h, 2.6);
  vec2 lightDir = normalize(vec2(-0.7071, -0.7071));
  float specTL = pow(max(0.0, dot(gradSd, lightDir)), 1.65);
  float specBR = pow(max(0.0, dot(gradSd, -lightDir)), 2.35) * 0.40;
  float hairline = (1.0 - smoothstep(0.25 * aa, 1.9 * aa, -sd));

  float rimStrength = (0.24 + 0.76 * (specTL + specBR)) * (0.45 + 0.55 * u_press);
  float rimA = clamp(
    edgeBand * (u_dark > 0.5 ? 0.30 : 0.44) * rimStrength
      + hairline * (u_dark > 0.5 ? 0.48 : 0.64) * (0.34 + 0.66 * (specTL + specBR)),
    0.0,
    0.86
  );

  vec3 rimTint = vec3(1.0);
  if (u_prism > 0.5) {
    float ang = dot(gradSd, vec2(0.866, -0.5));
    rimTint = mix(vec3(0.90, 0.97, 1.0), vec3(1.0, 0.93, 0.98), ang * 0.5 + 0.5);
  }

  float landA = u_landing * (0.20 * edgeBand + 0.06 * (1.0 - edgeBand)) * (u_dark > 0.5 ? 0.92 : 0.72);
  vec3 landCol = u_dark > 0.5 ? vec3(0.90, 0.96, 1.0) : vec3(1.0);

  vec3 specPremul = rimTint * rimA + landCol * landA;
  float specAlpha = clamp(rimA + landA, 0.0, 0.90);

  outRgb = min(vec3(1.0), outRgb * (1.0 - specAlpha * 0.28) + specPremul);
  outA = clamp(outA + specAlpha * (1.0 - outA), 0.0, 1.0);

  vec4 glassOut = vec4(outRgb * inside, outA * inside);
  vec4 shadowOut = vec4(0.0, 0.0, 0.0, shadowA);
  fragColor = glassOut + shadowOut * (1.0 - glassOut.a);
}
`;

                    
                            
                             
                        
                                     
                    
                
      
                                       
                                            
                                             
                                           
                                            
                                          
                                              
                                       
                                         
                                      
                                       
                                              
                                     
    
                                           
                      
 

let sharedGL                  = null;
let webglSupported                 = null;
const activeInstances = new Set            ();

function compileShader(
  gl                        ,
  type        ,
  src        ,
)                     {
  const s = gl.createShader(type);
  if (!s) return null;
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    gl.deleteShader(s);
    return null;
  }
  return s;
}

function getSharedGL()                  {
  if (webglSupported === false) return null;
  if (sharedGL && !sharedGL.lost) return sharedGL;
  if (typeof document === 'undefined') return null;

  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  let gl                                = null;
  try {
    gl = canvas.getContext('webgl2', {
      alpha: true,
      antialias: false,
      premultipliedAlpha: true,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'default',
    });
  } catch {
    gl = null;
  }
  if (!gl) {
    webglSupported = false;
    return null;
  }

  const vs = compileShader(gl, gl.VERTEX_SHADER, VERT_SRC);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, FRAG_SRC);
  if (!vs || !fs) {
    if (vs) gl.deleteShader(vs);
    if (fs) gl.deleteShader(fs);
    webglSupported = false;
    return null;
  }

  const program = gl.createProgram();
  if (!program) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    webglSupported = false;
    return null;
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program);
    webglSupported = false;
    return null;
  }

  const tex = gl.createTexture();
  if (!tex) {
    gl.deleteProgram(program);
    webglSupported = false;
    return null;
  }
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

  const vao = gl.createVertexArray();
  const state           = {
    canvas,
    gl,
    program,
    vao,
    tex,
    lost: false,
    u: {
      front: gl.getUniformLocation(program, 'u_front'),
      canvasSize: gl.getUniformLocation(program, 'u_canvasSize'),
      trackOffset: gl.getUniformLocation(program, 'u_trackOffset'),
      trackSize: gl.getUniformLocation(program, 'u_trackSize'),
      lensCenter: gl.getUniformLocation(program, 'u_lensCenter'),
      lensHalf: gl.getUniformLocation(program, 'u_lensHalf'),
      cornerRadius: gl.getUniformLocation(program, 'u_cornerRadius'),
      press: gl.getUniformLocation(program, 'u_press'),
      landing: gl.getUniformLocation(program, 'u_landing'),
      dark: gl.getUniformLocation(program, 'u_dark'),
      prism: gl.getUniformLocation(program, 'u_prism'),
      minBodyAlpha: gl.getUniformLocation(program, 'u_minBodyAlpha'),
      dpr: gl.getUniformLocation(program, 'u_dpr'),
    },
    uploadedSource: null,
    uploadedRev: -1,
  };

  canvas.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    state.lost = true;
    if (sharedGL === state) sharedGL = null;
  });

  webglSupported = true;
  sharedGL = state;
  return state;
}

function releaseSharedGL()       {
  if (!sharedGL) return;
  const s = sharedGL;
  sharedGL = null;
  try {
    if (!s.gl.isContextLost()) {
      s.gl.deleteTexture(s.tex);
      s.gl.deleteProgram(s.program);
      if (s.vao) s.gl.deleteVertexArray(s.vao);
    }
  } catch {
    // 释放上下文失败时忽略
  }
  s.canvas.width = 0;
  s.canvas.height = 0;
}

const svgCache = new WeakMap 
             
                                                        
 ();
let serializer                       = null;

function getSvgImage(
  svg            ,
  color        ,
  onReady            ,
)                          {
  let byColor = svgCache.get(svg);
  if (!byColor) {
    byColor = new Map();
    svgCache.set(svg, byColor);
  }
  const hit = byColor.get(color);
  if (hit) return hit.ready ? hit.img : null;
  if (byColor.size > 6) byColor.clear();

  try {
    serializer ??= new XMLSerializer();
    const clone = svg.cloneNode(true)              ;
    if (!clone.getAttribute('xmlns'))
      clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    const cs = getComputedStyle(svg);
    const sw = cs.strokeWidth;
    if (sw && sw !== '0px') clone.setAttribute('stroke-width', sw);
    const markup = serializer
      .serializeToString(clone)
      .replace(/currentColor/gi, color);
    const img = new Image();
    const entry = { img, ready: false };
    byColor.set(color, entry);
    img.onload = () => {
      entry.ready = true;
      onReady();
    };
    img.onerror = () => {
      byColor?.delete(color);
    };
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(markup)}`;
    return img.complete && img.naturalWidth > 0
      ? ((entry.ready = true), img)
      : null;
  } catch {
    return null;
  }
}

function drawRoundedRectPath(
  ctx                          ,
  x        ,
  y        ,
  w        ,
  h        ,
  r        ,
)       {
  const rad = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (rad <= 0.01) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + rad, y);
  ctx.arcTo(x + w, y, x + w, y + h, rad);
  ctx.arcTo(x + w, y + h, x, y + h, rad);
  ctx.arcTo(x, y + h, x, y, rad);
  ctx.arcTo(x, y, x + w, y, rad);
  ctx.closePath();
}

let reducedMotionMedia                        = null;
let reducedTransparencyMedia                        = null;

function reducedMotion()          {
  if (typeof matchMedia !== 'function') return false;
  reducedMotionMedia ??= matchMedia('(prefers-reduced-motion: reduce)');
  return reducedMotionMedia.matches;
}

function reducedTransparency()          {
  if (typeof matchMedia !== 'function') return false;
  reducedTransparencyMedia ??= matchMedia(
    '(prefers-reduced-transparency: reduce), (forced-colors: active), (prefers-contrast: more)',
  );
  return reducedTransparencyMedia.matches;
}

const NOOP_HANDLE                   = {
  canRun: () => false,
  isActive: () => false,
  anchor() {},
  travelTo: () => false,
  beginHold: () => false,
  dragTo() {},
  endHold() {},
  cancel() {},
  markDirty() {},
  dispose() {},
};

function attachTravelLens(opts                   )                   {
  const { host } = opts;
  if (
    typeof document === 'undefined' ||
    !document.documentElement ||
    typeof host.addEventListener !== 'function' ||
    typeof HTMLCanvasElement === 'undefined'
  ) {
    return NOOP_HANDLE;
  }

  const overlay = document.createElement('canvas');
  overlay.className = 'travel-lens-canvas';
  overlay.setAttribute('aria-hidden', 'true');
  const overlayCtx = overlay.getContext('2d');
  if (!overlayCtx) return NOOP_HANDLE;

  const frontCanvas = document.createElement('canvas');
  const frontCtx = frontCanvas.getContext('2d');
  if (!frontCtx) return NOOP_HANDLE;

  host.append(overlay);

  let disposed = false;
  let active = false;
  let holding = false;
  let raf = 0;
  let lastTick = 0;

  let hasAnchor = false;
  let curX = 0,
    curW = 0,
    curY = 0,
    curH = 0;
  let vx = 0,
    vw = 0;
  let targetX = 0,
    targetW = 0,
    targetY = 0,
    targetH = 0;
  let press = 0,
    vp = 0;
  let landing = 0;
  let armedLanding = false;

  let dirty = true;
  let frontRev = 0;
  let dark = false,
    prism = false;
  let radiusLimit = Infinity;
  let lastTrackW = 0,
    lastTrackH = 0,
    lastDpr = 1;
  let lastPadX = 16,
    lastPadTop = 18,
    lastPadBottom = 48;
  let lastScrollableX = false;
  let lastScrollLeft = 0;
  const geometry = new Map 
            
                                                                
   ();
  const maskBounds = new Map                                              ();
  const maskedEls = new Set             ();

  const clearItemMasks = () => {
    for (const el of maskedEls) {
      el.style.maskImage = '';
      el.style.webkitMaskImage = '';
    }
    maskedEls.clear();
  };

  const setActive = (next         ) => {
    if (active === next) return;
    active = next;
    host.toggleAttribute('data-lens-active', next);
    overlay.style.display = next ? 'block' : 'none';
    if (!next) {
      clearItemMasks();
      overlayCtx.clearRect(0, 0, overlay.width, overlay.height);
    }
    opts.onActiveChange?.(next);
  };

  const canRun = ()          => {
    if (disposed || webglSupported === false) return false;
    if (reducedMotion() || reducedTransparency()) return false;
    if (opts.isEnabled && !opts.isEnabled()) return false;
    return true;
  };

  const resolveColors = () => {
    const shell = host.closest             ('.kora-shell');
    const isDark =
      (shell?.dataset.theme || document.documentElement.dataset.theme) === 'dark';
    const glassMode =
      shell?.dataset.glass || document.documentElement.dataset.glass || 'clear';
    const isPrism = glassMode === 'prism';
    return { dark: isDark, prism: isPrism };
  };

  const rasterizeFront = (dpr        , trackW        , trackH        )          => {
    const pw = Math.max(1, Math.round(trackW * dpr));
    const ph = Math.max(1, Math.round(trackH * dpr));
    if (frontCanvas.width !== pw || frontCanvas.height !== ph) {
      frontCanvas.width = pw;
      frontCanvas.height = ph;
    }
    frontCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
    frontCtx.clearRect(0, 0, trackW, trackH);

    const hostRect = host.getBoundingClientRect();
    if (hostRect.width <= 0 || hostRect.height <= 0) return false;

    const scaleX = hostRect.width / host.offsetWidth;
    const scaleY = hostRect.height / host.offsetHeight;
    const insetX = host.clientLeft,
      insetY = host.clientTop;
    const localRect = (el         ) => {
      const cached = geometry.get(el);
      if (cached) return cached;
      const r = el.getBoundingClientRect();
      const local = {
        left: (r.left - hostRect.left) / scaleX - insetX,
        top: (r.top - hostRect.top) / scaleY - insetY,
        width: r.width / scaleX,
        height: r.height / scaleY,
      };
      geometry.set(el, local);
      return local;
    };
    maskBounds.clear();
    const colors = resolveColors();
    dark = colors.dark;
    prism = colors.prism;
    const radius = getComputedStyle(
      opts.getStaticIndicator?.() ?? host,
    ).borderTopLeftRadius;
    radiusLimit = parseFloat(radius);
    if (!Number.isFinite(radiusLimit)) radiusLimit = Infinity;

    const items = opts.getItems();
    for (const item of items) {
      if (item.hidden) continue;
      const ir = localRect(item);
      if (ir.width <= 0 || ir.height <= 0) continue;
      if (ir.left + ir.width < -8 || ir.left > trackW + 8) continue;

      maskBounds.set(item, ir);
      const cs = getComputedStyle(item);
      const itemColor = cs.color || (dark ? '#f4f4f6' : '#18181b');
      const svg = item.querySelector            (':scope > svg');
      if (svg) {
        const sr = localRect(svg);
        if (sr.width > 0 && sr.height > 0) {
          const img = getSvgImage(svg, itemColor, markPixelsDirty);
          if (img) {
            frontCtx.drawImage(img, sr.left, sr.top, sr.width, sr.height);
          }
        }
        const span = item.querySelector             (':scope > span');
        if (span && span.textContent?.trim()) {
          const spCs = getComputedStyle(span);
          const spRect = localRect(span);
          if (spRect.width > 1 && parseFloat(spCs.opacity) > 0.05) {
            frontCtx.fillStyle = spCs.color || itemColor;
            frontCtx.font = `${spCs.fontWeight} ${spCs.fontSize} ${spCs.fontFamily}`;
            frontCtx.textAlign = 'center';
            frontCtx.textBaseline = 'middle';
            frontCtx.fillText(
              span.textContent.trim(),
              spRect.left + spRect.width / 2,
              spRect.top + spRect.height / 2 + 0.5,
            );
          }
        }
      } else {
        const text = item.textContent?.trim();
        if (text) {
          frontCtx.fillStyle = itemColor;
          frontCtx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
          frontCtx.textAlign = 'center';
          frontCtx.textBaseline = 'middle';
          const pl = parseFloat(cs.paddingLeft) || 0;
          const pr = parseFloat(cs.paddingRight) || 0;
          const pt = parseFloat(cs.paddingTop) || 0;
          const pb = parseFloat(cs.paddingBottom) || 0;
          const cx = ir.left + pl + (ir.width - pl - pr) / 2;
          const cy = ir.top + pt + (ir.height - pt - pb) / 2 + 0.5;
          frontCtx.fillText(text, cx, cy);
        }
      }
    }

    frontRev++;
    dirty = false;
    return true;
  };

  const syncItemMasks = (lensLeft        , lensRight        ) => {
    const nextMasked = new Set             ();
    const feather = 2;
    for (const [el, r] of maskBounds) {
      const elL = r.left;
      const elR = elL + r.width;
      if (lensRight <= elL || lensLeft >= elR) continue;

      const cutL = Math.max(0, lensLeft - elL);
      const cutR = Math.min(r.width, lensRight - elL);
      if (cutR - cutL <= 0.5) continue;

      let maskVal        ;
      if (cutL <= 0.5 && cutR >= r.width - 0.5) {
        maskVal = 'linear-gradient(90deg, transparent, transparent)';
      } else {
        const l0 = Math.max(0, cutL - feather).toFixed(1);
        const l1 = Math.min(r.width, cutL + feather).toFixed(1);
        const r0 = Math.max(0, cutR - feather).toFixed(1);
        const r1 = Math.min(r.width, cutR + feather).toFixed(1);
        maskVal = `linear-gradient(90deg, #000 0, #000 ${l0}px, transparent ${l1}px, transparent ${r0}px, #000 ${r1}px, #000 100%)`;
      }
      el.style.maskImage = maskVal;
      el.style.webkitMaskImage = maskVal;
      nextMasked.add(el);
    }

    for (const prev of maskedEls) {
      if (!nextMasked.has(prev)) {
        prev.style.maskImage = '';
        prev.style.webkitMaskImage = '';
      }
    }
    maskedEls.clear();
    for (const el of nextMasked) maskedEls.add(el);
  };

  const renderFrame = () => {
    const s = getSharedGL();
    if (!s) {
      cancel();
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const trackW = host.clientWidth;
    const trackH = host.clientHeight;
    if (trackW <= 0 || trackH <= 0) {
      cancel();
      return;
    }

    const hostCs = getComputedStyle(host);
    const scrollableX = hostCs.overflowX !== 'visible';
    const scrollLeft = host.scrollLeft || 0;
    const { padX, padTop, padBottom } = computeLensPadding(trackH, scrollableX);

    if (
      dirty ||
      trackW !== lastTrackW ||
      trackH !== lastTrackH ||
      dpr !== lastDpr ||
      scrollLeft !== lastScrollLeft
    ) {
      if (trackW !== lastTrackW || trackH !== lastTrackH || scrollLeft !== lastScrollLeft)
        geometry.clear();
      lastTrackW = trackW;
      lastTrackH = trackH;
      lastDpr = dpr;
      lastScrollLeft = scrollLeft;
      if (!rasterizeFront(dpr, trackW, trackH)) return;
    }

    const cw = trackW + padX * 2;
    const ch = trackH + padTop + padBottom;
    const pw = Math.max(1, Math.round(cw * dpr));
    const ph = Math.max(1, Math.round(ch * dpr));

    if (
      overlay.width !== pw ||
      overlay.height !== ph ||
      padX !== lastPadX ||
      padTop !== lastPadTop ||
      padBottom !== lastPadBottom ||
      scrollableX !== lastScrollableX
    ) {
      overlay.width = pw;
      overlay.height = ph;
      overlay.style.width = `${cw}px`;
      overlay.style.height = `${ch}px`;
      lastPadX = padX;
      lastPadTop = padTop;
      lastPadBottom = padBottom;
      lastScrollableX = scrollableX;
    }
    overlay.style.left = `${scrollLeft - padX}px`;
    overlay.style.top = `${-padTop}px`;

    if (s.canvas.width !== pw || s.canvas.height !== ph) {
      s.canvas.width = pw;
      s.canvas.height = ph;
    }

    const { gl } = s;
    gl.viewport(0, 0, pw, ph);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(s.program);
    if (s.vao) gl.bindVertexArray(s.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, s.tex);
    if (s.uploadedSource !== frontCanvas || s.uploadedRev !== frontRev) {
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, 1);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        frontCanvas,
      );
      s.uploadedSource = frontCanvas;
      s.uploadedRev = frontRev;
    }

    const drawH = curH * (1 + LENS_EXPAND.height * press);
    const drawW = Math.max(curW * (1 + LENS_EXPAND.width * press), drawH);
    const centerTrackX = curX + curW * 0.5;
    const centerTrackY = curY + curH * 0.5;

    const innerPad = Math.min(4.5, drawH * 0.1);
    syncItemMasks(
      centerTrackX - drawW * 0.5 + innerPad,
      centerTrackX + drawW * 0.5 - innerPad,
    );

    const cornerRadius = Math.min(radiusLimit, drawH / 2);

    gl.uniform1i(s.u.front, 0);
    gl.uniform2f(s.u.canvasSize, cw, ch);
    gl.uniform2f(s.u.trackOffset, padX, padTop);
    gl.uniform2f(s.u.trackSize, trackW, trackH);
    gl.uniform2f(s.u.lensCenter, padX + centerTrackX, padTop + centerTrackY);
    gl.uniform2f(s.u.lensHalf, drawW * 0.5, drawH * 0.5);
    gl.uniform1f(s.u.cornerRadius, cornerRadius);
    gl.uniform1f(s.u.press, press);
    gl.uniform1f(s.u.landing, landing);
    gl.uniform1f(s.u.dark, dark ? 1 : 0);
    gl.uniform1f(s.u.prism, prism ? 1 : 0);
    gl.uniform1f(
      s.u.minBodyAlpha,
      opts.persistentSelection ? (dark ? 0.15 : 0.74) : 0,
    );
    gl.uniform1f(s.u.dpr, dpr);

    const cx = padX + centerTrackX,
      cy = padTop + centerTrackY;
    const left = Math.max(0, Math.floor((cx - drawW / 2 - 40) * dpr));
    const top = Math.max(0, Math.floor((cy - drawH / 2 - 40) * dpr));
    const right = Math.min(pw, Math.ceil((cx + drawW / 2 + 40) * dpr));
    const bottom = Math.min(ph, Math.ceil((cy + drawH / 2 + 40) * dpr));
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(left, ph - bottom, Math.max(0, right - left), Math.max(0, bottom - top));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.disable(gl.SCISSOR_TEST);

    overlayCtx.setTransform(1, 0, 0, 1, 0, 0);
    overlayCtx.clearRect(0, 0, pw, ph);
    overlayCtx.drawImage(s.canvas, 0, 0, pw, ph, 0, 0, pw, ph);
  };

  const tick = (now        ) => {
    raf = 0;
    if (disposed || !canRun()) {
      cancel();
      return;
    }

    const dt = Math.min(0.05, Math.max(0.001, (now - lastTick) / 1000));
    lastTick = now;

    const spring = holding ? LENS_SPRINGS.drag : LENS_SPRINGS.slide;
    [curX, vx] = stepLensSpring(curX, vx, targetX, dt, spring.omega, spring.zeta);
    [curW, vw] = stepLensSpring(curW, vw, targetW, dt, spring.omega, spring.zeta);
    curY += (targetY - curY) * (1 - Math.exp(-dt * 24));
    curH += (targetH - curH) * (1 - Math.exp(-dt * 24));

    const dist = Math.abs(targetX - curX);
    const threshold = Math.max(2, targetW * LENS_EXPAND.landingRatio);

    if (dist > threshold) {
      armedLanding = true;
    } else if (!holding && armedLanding) {
      armedLanding = false;
      landing = 1;
    }

    const pressTarget = holding || dist > threshold ? 1 : 0;
    [press, vp] = stepLensSpring(
      press,
      vp,
      pressTarget,
      dt,
      LENS_SPRINGS.press.omega,
      LENS_SPRINGS.press.zeta,
    );
    press = Math.max(0, Math.min(1.25, press));

    if (landing > 0.004) {
      landing *= Math.exp(-dt * 11);
    } else {
      landing = 0;
    }

    const settled =
      dist < 0.25 &&
      Math.abs(vx) < 0.8 &&
      Math.abs(targetW - curW) < 0.25 &&
      Math.abs(vw) < 0.8 &&
      Math.abs(targetY - curY) < 0.1 &&
      Math.abs(targetH - curH) < 0.1 &&
      Math.abs(pressTarget - press) < 0.015 &&
      Math.abs(vp) < 0.08 &&
      landing < 0.01;

    if (settled) {
      curX = targetX;
      curW = targetW;
      curY = targetY;
      curH = targetH;
      vx = vw = vp = landing = 0;
      press = pressTarget;
      armedLanding = false;
      if (holding) renderFrame();
      else setActive(false);
      return;
    }

    renderFrame();
    if (active) raf = requestAnimationFrame(tick);
  };

  const startLoop = () => {
    if (!getSharedGL()) return false;
    setActive(true);
    if (!raf) {
      lastTick = performance.now();
      renderFrame();
      if (active) raf = requestAnimationFrame(tick);
    }
    return true;
  };

  const toVisible = (r          )           => ({
    x: r.x - (host.scrollLeft || 0),
    y: r.y,
    w: r.w,
    h: r.h,
  });

  const warmSvgs = () => {
    if (!canRun()) return;
    for (const item of opts.getItems()) {
      if (item.hidden) continue;
      const svg = item.querySelector            (':scope > svg');
      if (svg) {
        const itemColor = getComputedStyle(item).color || '#18181b';
        getSvgImage(svg, itemColor, markPixelsDirty);
      }
    }
  };

  const anchor = (rect          ) => {
    const r = toVisible(rect);
    const first = !hasAnchor;
    hasAnchor = true;
    if (!active) {
      curX = targetX = r.x;
      curW = targetW = r.w;
      curY = targetY = r.y;
      curH = targetH = r.h;
      vx = vw = press = vp = landing = 0;
    }
    if (first) warmSvgs();
  };

  const travelTo = (target          , from           )          => {
    if (!canRun()) return false;
    const dst = toVisible(target);
    if (from && !active) {
      const src = toVisible(from);
      curX = src.x;
      curW = src.w;
      curY = src.y;
      curH = src.h;
      hasAnchor = true;
    }
    if (!hasAnchor) {
      anchor(target);
      return false;
    }
    if (!active && Math.abs(dst.x - curX) < 1 && Math.abs(dst.w - curW) < 1) {
      anchor(target);
      return false;
    }
    holding = false;
    targetX = dst.x;
    targetW = dst.w;
    targetY = dst.y;
    targetH = dst.h;
    return startLoop();
  };

  const beginHold = (start          )          => {
    if (!canRun()) return false;
    const r = toVisible(start);
    if (!active) {
      curX = targetX = r.x;
      curW = targetW = r.w;
      curY = targetY = r.y;
      curH = targetH = r.h;
      vx = vw = 0;
    }
    hasAnchor = true;
    holding = true;
    armedLanding = false;
    landing = 0;
    dirty = true;
    return startLoop();
  };

  const dragTo = (centerX        , width        , y         , h         ) => {
    if (!holding) return;
    targetW = Math.max(16, width);
    targetX = centerX - targetW * 0.5;
    if (y !== undefined) targetY = y;
    if (h !== undefined) targetH = h;
    if (!raf && active) {
      lastTick = performance.now();
      raf = requestAnimationFrame(tick);
    }
  };

  const endHold = (target          ) => {
    const dst = toVisible(target);
    holding = false;
    targetX = dst.x;
    targetW = dst.w;
    targetY = dst.y;
    targetH = dst.h;
    armedLanding = true;
    if (!active && canRun()) {
      startLoop();
      return;
    }
    if (active && !raf) {
      lastTick = performance.now();
      raf = requestAnimationFrame(tick);
    }
  };

  const cancel = () => {
    if (raf) {
      cancelAnimationFrame(raf);
      raf = 0;
    }
    holding = false;
    vx = vw = press = vp = landing = 0;
    armedLanding = false;
    setActive(false);
  };

  function markDirty() {
    geometry.clear();
    dirty = true;
    if (active && !raf) {
      lastTick = performance.now();
      raf = requestAnimationFrame(tick);
    }
  }

  function markPixelsDirty() {
    dirty = true;
    if (active && !raf) {
      lastTick = performance.now();
      raf = requestAnimationFrame(tick);
    }
  }

  const ro = new ResizeObserver(markDirty);
  ro.observe(host);
  const preferences = matchMedia(
    '(prefers-reduced-motion: reduce), (prefers-reduced-transparency: reduce), (forced-colors: active), (prefers-contrast: more)',
  );
  const onPreferences = () => {
    if (active && !canRun()) cancel();
  };
  preferences.addEventListener('change', onPreferences);
  host.addEventListener('scroll', markDirty, { passive: true });
  const mo = new MutationObserver((records) => {
    if (active && !canRun()) cancel();
    if (
      records.some(
        (record) =>
          record.attributeName === 'data-theme' ||
          record.attributeName === 'data-glass',
      )
    )
      markDirty();
  });
  mo.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme', 'data-glass'],
  });
  const hostMo = new MutationObserver((records) => {
    const onlyOverlay = records.every(
      (r) =>
        (r.target instanceof Element && r.target.closest('.travel-lens-canvas')) ||
        [...r.addedNodes, ...r.removedNodes].every(
          (n) =>
            n instanceof Element && n.classList.contains('travel-lens-canvas'),
        ),
    );
    if (!onlyOverlay) markDirty();
  });
  hostMo.observe(host, {
    attributes: true,
    attributeFilter: ['class', 'aria-selected'],
    childList: true,
    subtree: true,
  });

  document.fonts?.ready.then(() => {
    if (!disposed) markDirty();
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancel();
    ro.disconnect();
    preferences.removeEventListener('change', onPreferences);
    mo.disconnect();
    hostMo.disconnect();
    host.removeEventListener('scroll', markDirty);
    overlay.remove();
    frontCanvas.width = 0;
    frontCanvas.height = 0;
    overlay.width = 0;
    overlay.height = 0;
    activeInstances.delete(dispose);
    if (activeInstances.size === 0) releaseSharedGL();
  };

  activeInstances.add(dispose);
  return {
    canRun,
    isActive: () => active,
    anchor,
    travelTo,
    beginHold,
    dragTo,
    endHold,
    cancel,
    markDirty,
    dispose,
  };
}

window.TravelLens = { attachTravelLens, stepLensSpring, computeLensPadding, LENS_SPRINGS, LENS_EXPAND };
})();
