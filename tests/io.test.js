import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBulk, serialize, parseBackup, mergeState } from '../js/io.js';
import { emptyState, addWord, deleteWord } from '../js/store.js';

test('parseBulk handles commas, full-width commas, tabs and 2-column lines', () => {
  const { items, errors } = parseBulk([
    '勉強,べんきょう,学习',
    '先生，せんせい，老师',
    '食べる\tたべる\t吃',
    '猫,猫咪',
    '',
    '学校,がっこう,学校, 学堂',
    '只有一列',
  ].join('\n'));
  assert.deepEqual(items, [
    { kanji: '勉強', kana: 'べんきょう', meaning: '学习' },
    { kanji: '先生', kana: 'せんせい', meaning: '老师' },
    { kanji: '食べる', kana: 'たべる', meaning: '吃' },
    { kanji: '猫', kana: '', meaning: '猫咪' },
    { kanji: '学校', kana: 'がっこう', meaning: '学校, 学堂' },
  ]);
  assert.deepEqual(errors.map(e => e.line), [7]);
});

test('parseBulk keeps 、 inside meanings', () => {
  assert.deepEqual(parseBulk('勉強,学习、用功').items, [{ kanji: '勉強', kana: '', meaning: '学习、用功' }]);
});

test('parseBackup rejects invalid files', () => {
  assert.throws(() => parseBackup('not json'), /JSON/);
  assert.throws(() => parseBackup('{"foo":1}'), /没有单词/);
});

test('export then replace-import restores everything', () => {
  const s = emptyState();
  addWord(s, { kanji: '勉強', kana: 'べんきょう', meaning: '学习' }, 1);
  addWord(s, { kanji: '先生', kana: 'せんせい', meaning: '老师' }, 2);
  s.words[1].marked = true;
  s.words[1].markedAt = 5;
  s.history.push({ id: 's1', date: '2026-12-08', total: 2, correct: 1, finishedAt: 9 });
  s.settings.dailyCount = 7;

  const { state } = mergeState(emptyState(), parseBackup(serialize(s)), 'replace');
  assert.deepEqual(state.words.map(w => [w.kanji, w.marked]), [['勉強', false], ['先生', true]]);
  assert.equal(state.nextOrder, 3);
  assert.equal(state.history.length, 1);
  assert.equal(state.settings.dailyCount, 7);
});

test('merge adds new words, updates newer ones, keeps newer local ones, unions history', () => {
  const local = emptyState();
  addWord(local, { kanji: 'A', kana: 'a', meaning: 'local-old' }, 10);
  addWord(local, { kanji: 'B', kana: 'b', meaning: 'local-new' }, 50);
  local.history.push({ id: 's1', finishedAt: 1 });

  const remote = emptyState();
  addWord(remote, { kanji: 'A', kana: 'a', meaning: 'remote-new' }, 20);
  addWord(remote, { kanji: 'B', kana: 'b', meaning: 'remote-old' }, 30);
  addWord(remote, { kanji: 'C', kana: 'c', meaning: 'only-remote' }, 30);
  remote.history.push({ id: 's1', finishedAt: 1 }, { id: 's2', finishedAt: 2 });

  const before = JSON.stringify(local);
  const { state, added, updated } = mergeState(local, parseBackup(serialize(remote)), 'merge');
  assert.equal(JSON.stringify(local), before, 'merge must not mutate current state');
  assert.equal(added, 1);
  assert.equal(updated, 1);
  assert.deepEqual(state.words.map(w => [w.kanji, w.meaning, w.order]), [
    ['A', 'remote-new', 1],
    ['B', 'local-new', 2],
    ['C', 'only-remote', 3],
  ]);
  assert.equal(state.words[0].id, local.words[0].id);
  assert.equal(state.nextOrder, 4);
  assert.deepEqual(state.history.map(h => h.id), ['s1', 's2']);
});

test('deleteWord writes a tombstone and export round-trips it', () => {
  const s = emptyState();
  const w = addWord(s, { kanji: '猫', meaning: '猫咪' }, 10);
  deleteWord(s, w.id, 20);
  assert.deepEqual(s.tombstones, { [w.id]: 20 });
  assert.equal(s.words.length, 0);

  const parsed = parseBackup(serialize(s, 30));
  assert.deepEqual(parsed.tombstones, { [w.id]: 20 });
  assert.equal(parsed.words.length, 0);
  assert.equal(parsed.settingsUpdatedAt, 0);
});

test('merge applies a tombstone and does not resurrect the word', () => {
  const base = emptyState();
  const w = addWord(base, { kanji: '猫', meaning: '猫咪' }, 10);

  const incoming = emptyState();
  incoming.tombstones[w.id] = 20;

  const { state } = mergeState(base, incoming);
  assert.equal(state.words.length, 0);
  assert.equal(state.tombstones[w.id], 20);
});

test('a word changed after the tombstone survives and clears it', () => {
  const base = emptyState();
  const w = addWord(base, { kanji: '猫', meaning: '猫咪' }, 30);

  const incoming = emptyState();
  incoming.tombstones[w.id] = 20;

  const { state } = mergeState(base, incoming);
  assert.equal(state.words.length, 1);
  assert.equal(state.tombstones[w.id], undefined);
});

test('settings follow the newer settingsUpdatedAt', () => {
  const base = emptyState();
  base.settings.dailyCount = 20;
  base.settingsUpdatedAt = 10;

  const incoming = emptyState();
  incoming.settings.dailyCount = 5;
  incoming.settingsUpdatedAt = 20;

  assert.equal(mergeState(base, incoming).state.settings.dailyCount, 5);
  assert.equal(mergeState(incoming, base).state.settings.dailyCount, 5);
});

test('an old backup without tombstone fields still imports', () => {
  const parsed = parseBackup('{"words":[{"kanji":"猫","meaning":"猫咪"}]}');
  assert.deepEqual(parsed.tombstones, {});
  assert.equal(parsed.settingsUpdatedAt, 0);
  assert.equal(parsed.words.length, 1);
});

test('a tombstoned word inside the same incoming state is skipped', () => {
  const incoming = emptyState();
  const w = addWord(incoming, { kanji: '猫', meaning: '猫咪' }, 10);
  incoming.tombstones[w.id] = 20;

  const { state } = mergeState(emptyState(), incoming);
  assert.equal(state.words.length, 0);
});
