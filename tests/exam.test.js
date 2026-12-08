import test from 'node:test';
import assert from 'node:assert/strict';
import { selectWords, applyResult, startSession, answerCurrent, currentWord, closeStaleSession, dayKey } from '../js/exam.js';
import { emptyState, addWord, deleteWord } from '../js/store.js';

const DAY1 = new Date(2026, 11, 8, 10).getTime();
const DAY2 = new Date(2026, 11, 9, 10).getTime();

function mk(n) {
  const s = emptyState();
  for (let i = 1; i <= n; i++) addWord(s, { kanji: `w${i}`, kana: '', meaning: `m${i}` }, 1000);
  return s;
}
const w = (s, k) => s.words.find(x => x.kanji === k);
const names = (s, ids) => ids.map(id => s.words.find(x => x.id === id).kanji);

test('dayKey uses local date', () => {
  assert.equal(dayKey(DAY1), '2026-12-08');
});

test('marked words come first, oldest-marked first', () => {
  const s = mk(10);
  Object.assign(w(s, 'w8'), { marked: true, markedAt: 1 });
  Object.assign(w(s, 'w5'), { marked: true, markedAt: 2 });
  const ids = selectWords(s.words, { dailyCount: 4, order: 'entry' });
  assert.deepEqual(names(s, ids), ['w5', 'w8', 'w1', 'w2']);
});

test('marked beyond daily count carry over to next time', () => {
  const s = mk(10);
  [5, 4, 3, 2, 1].forEach((n, i) => Object.assign(w(s, `w${n}`), { marked: true, markedAt: i + 1 }));
  const ids = selectWords(s.words, { dailyCount: 3, order: 'entry' });
  assert.deepEqual(names(s, ids), ['w3', 'w4', 'w5']);
});

test('never-tested words before least-recently-tested', () => {
  const s = mk(4);
  w(s, 'w1').lastTestedAt = 500;
  w(s, 'w2').lastTestedAt = 100;
  // 选中 w3、w4（未考过）和 w2（最久没考），再按录入顺序排列
  assert.deepEqual(names(s, selectWords(s.words, { dailyCount: 3, order: 'entry' })), ['w2', 'w3', 'w4']);
});

test('shuffle keeps marked group in front and returns each word once', () => {
  const s = mk(20);
  Object.assign(w(s, 'w15'), { marked: true, markedAt: 1 });
  Object.assign(w(s, 'w16'), { marked: true, markedAt: 2 });
  let seed = 42;
  const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const ids = selectWords(s.words, { dailyCount: 10, order: 'shuffle' }, { rng });
  assert.equal(ids.length, 10);
  assert.equal(new Set(ids).size, 10);
  assert.deepEqual(new Set(names(s, ids.slice(0, 2))), new Set(['w15', 'w16']));
});

test('applyResult: wrong marks (keeping first mark time), right clears', () => {
  const s = mk(1);
  const a = applyResult(s.words[0], false, 10);
  assert.equal(a.marked, true);
  assert.equal(a.markedAt, 10);
  assert.equal(a.wrongCount, 1);
  const b = applyResult(a, false, 20);
  assert.equal(b.markedAt, 10);
  const c = applyResult(b, true, 30);
  assert.equal(c.marked, false);
  assert.equal(c.markedAt, null);
  assert.equal(c.testCount, 3);
  assert.equal(c.lastTestedAt, 30);
});

test('full day flow: wrong words are prioritized the next day', () => {
  const s = mk(5);
  s.settings = { ...s.settings, dailyCount: 3, order: 'entry' };
  startSession(s, DAY1);
  assert.deepEqual(names(s, s.session.wordIds), ['w1', 'w2', 'w3']);
  answerCurrent(s, true, DAY1);
  answerCurrent(s, false, DAY1);
  answerCurrent(s, true, DAY1);
  assert.ok(s.session.finishedAt);
  assert.deepEqual(s.history.map(h => [h.total, h.correct]), [[3, 2]]);
  assert.equal(closeStaleSession(s, DAY1), false);

  assert.equal(closeStaleSession(s, DAY2), true);
  assert.equal(s.session, null);
  startSession(s, DAY2);
  assert.deepEqual(names(s, s.session.wordIds), ['w2', 'w4', 'w5']);
  assert.deepEqual(names(s, s.session.markedIds), ['w2']);
});

test('extra round avoids words already tested today', () => {
  const s = mk(5);
  s.settings = { ...s.settings, dailyCount: 3, order: 'entry' };
  startSession(s, DAY1);
  for (let i = 0; i < 3; i++) answerCurrent(s, false, DAY1);
  startSession(s, DAY1, { extra: true });
  assert.deepEqual(names(s, s.session.wordIds), ['w4', 'w5']);
});

test('unfinished session from yesterday is logged as partial', () => {
  const s = mk(5);
  s.settings = { ...s.settings, dailyCount: 3 };
  startSession(s, DAY1);
  answerCurrent(s, true, DAY1);
  closeStaleSession(s, DAY2);
  assert.equal(s.session, null);
  assert.deepEqual(s.history.map(h => [h.total, h.correct, h.partial]), [[1, 1, true]]);
});

test('words deleted mid-session are skipped', () => {
  const s = mk(3);
  s.settings = { ...s.settings, dailyCount: 3, order: 'entry' };
  startSession(s, DAY1);
  deleteWord(s, w(s, 'w1').id);
  assert.equal(currentWord(s, DAY1).kanji, 'w2');
  deleteWord(s, w(s, 'w2').id);
  deleteWord(s, w(s, 'w3').id);
  assert.equal(currentWord(s, DAY1), null);
  assert.ok(s.session.finishedAt);
  assert.equal(s.history.length, 0);
});
