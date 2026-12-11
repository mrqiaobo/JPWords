// 批量粘贴解析、备份导出与导入
import { emptyState, newId, DEFAULT_SETTINGS } from './store.js';

// 按分隔符最多切成 n 段，剩余部分（可能含逗号）都归入最后一段
function splitN(s, re, n) {
  const out = [];
  let rest = s;
  while (out.length < n - 1) {
    const m = rest.match(re);
    if (!m) break;
    out.push(rest.slice(0, m.index));
    rest = rest.slice(m.index + m[0].length);
  }
  out.push(rest);
  return out.map(x => x.trim());
}

// 每行：写法,读音,意思 或 写法,意思；Tab 分隔优先（从 Excel 复制）
export function parseBulk(text) {
  const items = [];
  const errors = [];
  text.split(/\r?\n/).forEach((line, i) => {
    const t = line.trim();
    if (!t) return;
    const sep = t.includes('\t') ? /\t+/ : /\s*[,，]\s*/;
    const p = splitN(t, sep, 3);
    let item = null;
    if (p.length === 3) item = { kanji: p[0], kana: p[1], meaning: p[2] };
    else if (p.length === 2) item = { kanji: p[0], kana: '', meaning: p[1] };
    if (item && item.kanji && item.meaning) items.push(item);
    else errors.push({ line: i + 1, text: line });
  });
  return { items, errors };
}

export function serialize(state, now = Date.now()) {
  return JSON.stringify({
    app: 'jpwords',
    version: 1,
    exportedAt: new Date(now).toISOString(),
    settings: state.settings,
    settingsUpdatedAt: state.settingsUpdatedAt || 0,
    words: state.words,
    history: state.history,
    tombstones: state.tombstones || {},
  }, null, 2);
}

function normalizeTombstones(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    const at = Number(value);
    if (id && Number.isFinite(at) && at > 0) out[id] = at;
  }
  return out;
}

function normalizeWord(w) {
  return {
    id: String(w.id || newId()),
    kanji: String(w.kanji).trim(),
    kana: String(w.kana ?? '').trim(),
    meaning: String(w.meaning).trim(),
    order: Number(w.order) || 0,
    createdAt: w.createdAt ?? 0,
    updatedAt: w.updatedAt ?? w.createdAt ?? 0,
    marked: !!w.marked,
    markedAt: w.marked ? (w.markedAt ?? 0) : null,
    testCount: w.testCount | 0,
    wrongCount: w.wrongCount | 0,
    lastTestedAt: w.lastTestedAt ?? null,
  };
}

export function parseBackup(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('文件不是有效的 JSON');
  }
  if (!data || !Array.isArray(data.words)) throw new Error('文件中没有单词数据');
  return {
    words: data.words.filter(w => w && w.kanji && w.meaning).map(normalizeWord),
    history: Array.isArray(data.history) ? data.history.filter(h => h && h.id) : [],
    settings: data.settings && typeof data.settings === 'object' ? data.settings : {},
    settingsUpdatedAt: Number(data.settingsUpdatedAt) || 0,
    tombstones: normalizeTombstones(data.tombstones),
  };
}

const wordKey = w => `${w.kanji}|${w.kana || ''}`;

// merge：按「写法+读音」去重，重复时保留更新时间较新的一份；replace：完全用备份替换
export function mergeState(current, incoming, mode = 'merge') {
  const sorted = incoming.words.slice().sort((a, b) => a.order - b.order);

  if (mode === 'replace') {
    const tombstones = normalizeTombstones(incoming.tombstones);
    const restored = sorted.filter(w => !(tombstones[w.id] && (w.updatedAt || 0) <= tombstones[w.id]));
    const words = restored.map((w, i) => ({ ...w, order: i + 1 }));
    const state = {
      ...emptyState(),
      settings: { ...DEFAULT_SETTINGS, ...current.settings, ...incoming.settings },
      settingsUpdatedAt: Math.max(current.settingsUpdatedAt || 0, incoming.settingsUpdatedAt || 0),
      words,
      history: incoming.history.slice(),
      tombstones,
      nextOrder: words.length + 1,
    };
    return { state, added: words.length, updated: 0 };
  }

  const next = structuredClone(current);
  next.tombstones = normalizeTombstones(next.tombstones);
  for (const [id, at] of Object.entries(normalizeTombstones(incoming.tombstones))) {
    next.tombstones[id] = Math.max(next.tombstones[id] || 0, at);
  }

  const byKey = new Map(next.words.map((w, i) => [wordKey(w), i]));
  const ids = new Set(next.words.map(w => w.id));
  let added = 0;
  let updated = 0;
  for (const w of sorted) {
    const tombstone = next.tombstones[w.id];
    if (tombstone && (w.updatedAt || 0) <= tombstone) continue;
    const i = byKey.get(wordKey(w));
    if (i === undefined) {
      const nw = { ...w, id: ids.has(w.id) ? newId() : w.id, order: next.nextOrder++ };
      next.words.push(nw);
      ids.add(nw.id);
      byKey.set(wordKey(nw), next.words.length - 1);
      added++;
    } else if ((w.updatedAt || 0) > (next.words[i].updatedAt || 0)) {
      const cur = next.words[i];
      next.words[i] = { ...w, id: cur.id, order: cur.order };
      updated++;
    }
  }

  const hids = new Set(next.history.map(h => h.id));
  for (const h of incoming.history) {
    if (!hids.has(h.id)) {
      next.history.push(h);
      hids.add(h.id);
    }
  }
  next.history.sort((a, b) => (a.finishedAt || 0) - (b.finishedAt || 0));

  // 墓碑：删除时间不早于单词更新时间就删掉；否则视为删除后又改过，保留单词并清除墓碑
  next.words = next.words.filter(w => {
    const at = next.tombstones[w.id];
    if (!at) return true;
    if ((w.updatedAt || 0) <= at) return false;
    delete next.tombstones[w.id];
    return true;
  });

  if ((incoming.settingsUpdatedAt || 0) > (current.settingsUpdatedAt || 0)) {
    next.settings = { ...DEFAULT_SETTINGS, ...incoming.settings };
  }
  next.settingsUpdatedAt = Math.max(current.settingsUpdatedAt || 0, incoming.settingsUpdatedAt || 0);
  next.nextOrder = Math.max(
    next.nextOrder || 1,
    incoming.nextOrder || 1,
    ...next.words.map(w => (Number(w.order) || 0) + 1),
  );
  return { state: next, added, updated };
}
