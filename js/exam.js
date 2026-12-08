// 考试逻辑：抽词、判定、每日考试会话

// 本地日期，如 "2026-12-08"
export function dayKey(ts = Date.now()) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// 抽词规则：
// 1. 标记为「没记住」的单词优先（先标记的先考），超出题数的顺延到下次
// 2. 其余单词：从未考过的 → 最久没考过的，相同时按录入顺序
// 3. 标记词排在前面，每组内部按设置打乱或按录入顺序排列
export function selectWords(words, { dailyCount, order }, { exclude = new Set(), rng = Math.random } = {}) {
  const pool = words.filter(w => !exclude.has(w.id));
  const marked = pool
    .filter(w => w.marked)
    .sort((a, b) => (a.markedAt ?? 0) - (b.markedAt ?? 0) || a.order - b.order);
  const rest = pool
    .filter(w => !w.marked)
    .sort((a, b) => (a.lastTestedAt ?? -1) - (b.lastTestedAt ?? -1) || a.order - b.order);

  const n = Math.max(1, dailyCount | 0);
  const pickedMarked = marked.slice(0, n);
  const pickedRest = rest.slice(0, n - pickedMarked.length);
  const arrange = g => (order === 'shuffle' ? shuffle(g, rng) : g.slice().sort((a, b) => a.order - b.order));
  return [...arrange(pickedMarked), ...arrange(pickedRest)].map(w => w.id);
}

// 输入作答的答案规范化：全/半角统一（NFKC）、片假名转平假名、去掉所有空白
export function normalizeAnswer(s) {
  return String(s ?? '')
    .normalize('NFKC')
    .replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 0x60))
    .replace(/\s+/g, '');
}

// 是否含汉字（含々）：纯假名、纯片假名的单词不算
export function hasKanji(s) {
  return /[\u3400-\u4dbf\u4e00-\u9fff\u3005]/u.test(String(s ?? ''));
}

// 这道题要核对哪几项：返回 null 表示该项不比较
// - 读音没录入时，纯假名单词用自己的写法当读音
// - 写法里没有汉字时，不比较汉字
export function answerTargets(w) {
  const kanji = hasKanji(w.kanji) ? w.kanji : null;
  const kana = w.kana ? w.kana : (kanji ? null : w.kanji);
  return { kana, kanji };
}

// 核对中→日的输入答案（假名 + 汉字），返回逐项结果
export function checkAnswerDetail(w, { kana = '', kanji = '' } = {}) {
  const t = answerTargets(w);
  const kanaOk = t.kana == null ? null : !!normalizeAnswer(kana) && normalizeAnswer(kana) === normalizeAnswer(t.kana);
  const kanjiOk = t.kanji == null ? null : !!normalizeAnswer(kanji) && normalizeAnswer(kanji) === normalizeAnswer(t.kanji);
  return { ok: (kanaOk ?? true) && (kanjiOk ?? true), kanaOk, kanjiOk };
}

// 两项都对才算对
export function checkAnswer(w, input) {
  return checkAnswerDetail(w, input).ok;
}

// 没记住 → 标记（已标记的保留原标记时间，保持优先级）；记住了 → 取消标记
export function applyResult(word, remembered, now = Date.now()) {  const w = { ...word, testCount: word.testCount + 1, lastTestedAt: now, updatedAt: now };
  if (remembered) {
    w.marked = false;
    w.markedAt = null;
  } else {
    w.wrongCount = word.wrongCount + 1;
    w.marked = true;
    w.markedAt = word.marked ? word.markedAt : now;
  }
  return w;
}

export function sessionStats(session) {
  const r = Object.values(session.results);
  return { total: r.length, correct: r.filter(Boolean).length };
}

// extra = 今天的考试已完成后「再来一组」，尽量避开今天考过的单词
export function startSession(state, now = Date.now(), { extra = false, rng } = {}) {
  const today = dayKey(now);
  const exclude = extra
    ? new Set(state.words.filter(w => w.lastTestedAt != null && dayKey(w.lastTestedAt) === today).map(w => w.id))
    : new Set();
  let ids = selectWords(state.words, state.settings, { exclude, rng });
  if (!ids.length) ids = selectWords(state.words, state.settings, { rng });
  const markedSet = new Set(state.words.filter(w => w.marked).map(w => w.id));
  state.session = {
    id: `s${now}`,
    date: today,
    wordIds: ids,
    markedIds: ids.filter(id => markedSet.has(id)),
    index: 0,
    results: {},
    startedAt: now,
    finishedAt: null,
  };
  return state.session;
}

function finishSession(state, now) {
  const s = state.session;
  s.finishedAt = now;
  const { total, correct } = sessionStats(s);
  if (total > 0) state.history.push({ id: s.id, date: s.date, total, correct, finishedAt: now });
}

// 返回当前要考的单词；跳过考试中途被删除的单词，全部考完时结束会话
export function currentWord(state, now = Date.now()) {
  const s = state.session;
  if (!s || s.finishedAt) return null;
  while (s.index < s.wordIds.length) {
    const w = state.words.find(x => x.id === s.wordIds[s.index]);
    if (w) return w;
    s.index++;
  }
  finishSession(state, now);
  return null;
}

export function answerCurrent(state, remembered, now = Date.now()) {
  const w = currentWord(state, now);
  if (!w) return;
  state.words[state.words.indexOf(w)] = applyResult(w, remembered, now);
  const s = state.session;
  s.results[w.id] = remembered;
  s.index++;
  if (s.index >= s.wordIds.length) finishSession(state, now);
}

// 新的一天：丢弃前一天的会话；没考完的部分也记入历史
export function closeStaleSession(state, now = Date.now()) {
  const s = state.session;
  if (!s || s.date === dayKey(now)) return false;
  if (!s.finishedAt) {
    const { total, correct } = sessionStats(s);
    if (total > 0) state.history.push({ id: s.id, date: s.date, total, correct, finishedAt: now, partial: true });
  }
  state.session = null;
  return true;
}
