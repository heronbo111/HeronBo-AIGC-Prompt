'use strict';
// 按文案里已经写好的镜头来拆，不替用户重新创作结构。
// 覆盖三种常见写法：
//   【0-6秒】画面…旁白：「…」      —— 时间块，口播短剧最常用
//   镜头1 / 分镜2 / 镜3：画面…      —— 编号镜头
//   片段1（26s）…                  —— 片段级，几个镜头合成一段
// 拆出来的每一项都能直接变成一个图片节点 + 一个视频节点。

const CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

// 行首的镜头标记：时间块优先，其次编号镜头。
const MARK = /^\s*(?:[-*•\d.、\s]*)?(?:【\s*(\d+(?:\.\d+)?)\s*[-–~—到]\s*(\d+(?:\.\d+)?)\s*(?:秒|s|S)\s*】|\[\s*(\d+(?:\.\d+)?)\s*[-–~—到]\s*(\d+(?:\.\d+)?)\s*(?:秒|s|S)\s*\]|(镜头|分镜|片段|镜|SHOT|Shot|shot)\s*([0-9一二三四五六七八九十两]+)\s*(?:[（(]\s*(\d+(?:\.\d+)?)\s*(?:秒|s|S)\s*[）)])?\s*[:：]?\s*)/;

function cleanText(s) {
  return String(s || '').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

/** 从一段镜头正文里把旁白分出来，剩下的就是画面描述。 */
function splitNarration(body) {
  const text = cleanText(body);
  if (!text) return { description: '', narration: '' };
  // 旁白：「…」/ 旁白：“…” / 旁白：…（到段末）
  const m = /旁白[：:]\s*[「“"']([^」”"']+)[」”"']/.exec(text);
  if (m) {
    return {
      description: cleanText(text.replace(m[0], '')),
      narration: cleanText(m[1]),
    };
  }
  const plain = /旁白[：:]\s*([^\n]+)/.exec(text);
  if (plain) {
    return {
      description: cleanText(text.replace(plain[0], '')),
      narration: cleanText(plain[1]),
    };
  }
  return { description: text, narration: '' };
}

function parseShots(input) {
  const text = String(input || '').replace(/\r\n?/g, '\n');
  if (!text.trim()) return [];
  const lines = text.split('\n');
  const shots = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    // 时间块常常一行写完，画面和旁白都在标记后面，所以标题行和正文要一起拆。
    const full = [current.head, ...current.body].join('\n');
    const { description, narration } = splitNarration(full);
    shots.push({
      index: shots.length + 1,
      label: current.label || `镜头${shots.length + 1}`,
      start: current.start,
      end: current.end,
      duration: current.start != null && current.end != null ? Math.max(0, current.end - current.start) : (current.duration || 0),
      title: description.replace(/[：:，。；;].*$/, '').slice(0, 40) || `镜头${shots.length + 1}`,
      description: description.slice(0, 2000),
      narration,
    });
    current = null;
  };

  for (const line of lines) {
    const m = MARK.exec(line);
    if (m && (m[1] !== undefined || m[5] !== undefined)) {
      flush();
      let start = null; let end = null; let duration = 0; let label = '';
      if (m[1] !== undefined || m[3] !== undefined) {
        start = Number(m[1] !== undefined ? m[1] : m[3]);
        end = Number(m[2] !== undefined ? m[2] : m[4]);
        label = `镜头${shots.length + 1}`;
      } else {
        const raw = m[6];
        const num = /^\d+$/.test(raw) ? Number(raw) : (CN_NUM[raw] || shots.length + 1);
        label = (m[5] === '片段' ? '片段' : '镜头') + num;
        if (m[7]) duration = Number(m[7]);
      }
      current = {
        label, start, end, duration,
        head: line.slice(m[0].length).trim(),
        body: [],
      };
    } else if (current) {
      current.body.push(line);
    }
    // 标记之前的总说明（风格、比例、音色要求）不进任何镜头，由调用方单独取用。
  }
  flush();
  return shots;
}

/** 标记之前的总说明：风格、比例、禁止字幕这类全局要求，出图时要带着。 */
function parsePreamble(input) {
  const text = String(input || '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const kept = [];
  for (const line of lines) {
    if (MARK.test(line)) break;
    kept.push(line);
  }
  return cleanText(kept.join('\n'));
}

function formatTime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const mm = Math.floor(s / 60);
  const ss = Math.round((s % 60) * 10) / 10;
  return `${String(mm).padStart(2, '0')}:${String(ss.toFixed(1)).padStart(4, '0')}`;
}

module.exports = { parseShots, parsePreamble, splitNarration, formatTime };
