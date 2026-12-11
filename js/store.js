// 数据存储：整个应用状态以一个 JSON 存在 localStorage 中
const KEY = 'jpwords-v1';

export const DEFAULT_SETTINGS = {
  dailyCount: 20,      // 每次考试的题数
  order: 'shuffle',    // 'shuffle' 打乱 | 'entry' 按录入顺序
  direction: 'jp2cn',  // 'jp2cn' 日→中 | 'cn2jp' 中→日
  showKana: true,      // 题目上是否显示假名读音
  answerMode: 'flip',  // 'flip' 翻卡自评 | 'type' 输入作答（仅中→日）
};

export function emptyState() {
  return {
    version: 1,
    words: [],
    settings: { ...DEFAULT_SETTINGS },
    settingsUpdatedAt: 0, // 设置最后修改时间（同步时取较新的一份）
    session: null,   // 当前（或今天已完成的）考试
    history: [],     // 已完成的考试记录
    tombstones: {},  // 已删除单词：id → 删除时间（同步用，避免旧设备把单词带回来）
    nextOrder: 1,    // 下一个单词的录入序号
  };
}

export function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return emptyState();
    const s = JSON.parse(raw);
    return { ...emptyState(), ...s, settings: { ...DEFAULT_SETTINGS, ...s.settings } };
  } catch {
    return emptyState();
  }
}

export function save(state) {
  localStorage.setItem(KEY, JSON.stringify(state));
}

export function newId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

export function addWord(state, { kanji, kana = '', meaning }, now = Date.now()) {
  const w = {
    id: newId(),
    kanji: kanji.trim(),
    kana: (kana || '').trim(),
    meaning: meaning.trim(),
    order: state.nextOrder++,
    createdAt: now,
    updatedAt: now,
    marked: false,
    markedAt: null,
    testCount: 0,
    wrongCount: 0,
    lastTestedAt: null,
  };
  state.words.push(w);
  return w;
}

export function updateWord(state, id, patch, now = Date.now()) {
  const w = state.words.find(x => x.id === id);
  if (!w) return null;
  const wasMarked = w.marked;
  Object.assign(w, patch, { updatedAt: now });
  if (w.marked && !wasMarked) w.markedAt = now;
  if (!w.marked) w.markedAt = null;
  return w;
}

export function deleteWord(state, id, now = Date.now()) {
  const word = state.words.find(w => w.id === id);
  if (!word) return;
  state.words = state.words.filter(w => w.id !== id);
  state.tombstones = { ...(state.tombstones || {}), [id]: now };
}

export function touchSettings(state, now = Date.now()) {
  state.settingsUpdatedAt = now;
}

export function findDuplicate(state, kanji, kana = '') {
  return state.words.find(w => w.kanji === kanji.trim() && (w.kana || '') === (kana || '').trim());
}
