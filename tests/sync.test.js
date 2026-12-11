import test from 'node:test';
import assert from 'node:assert/strict';
import { emptyState, addWord, deleteWord } from '../js/store.js';
import { syncOnce, syncableState } from '../js/sync.js';

function respond(status, body) {
  return { status, text: async () => JSON.stringify(body) };
}

function startServer(initial = { version: 0, state: null }) {
  const server = { ...initial, puts: 0, conflicts: 0, forcedConflict: false };
  globalThis.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname;
    if (path === '/v1/state' && (options.method || 'GET') === 'GET') {
      return respond(200, { version: server.version, state: server.state });
    }
    if (path === '/v1/state' && options.method === 'PUT') {
      const body = JSON.parse(options.body);
      const match = Number(String(options.headers['If-Match']).replace(/"/g, ''));
      if (server.forcedConflict) {
        server.forcedConflict = false;
        server.version++;
        server.state = { ...body.state, words: [] };
        server.conflicts++;
        return respond(409, { version: server.version, state: server.state });
      }
      if (match !== server.version) {
        server.conflicts++;
        return respond(409, { version: server.version, state: server.state });
      }
      server.version++;
      server.state = body.state;
      server.puts++;
      return respond(200, { version: server.version });
    }
    return respond(404, {});
  };
  return server;
}

const config = { url: 'http://server.test', token: 'token' };

test('pushes local changes and returns the new version', async () => {
  const server = startServer();
  const local = emptyState();
  addWord(local, { kanji: '猫', meaning: '猫咪' }, 10);

  const result = await syncOnce(local, config);
  assert.equal(server.puts, 1);
  assert.equal(server.version, 1);
  assert.equal(result.version, 1);
  assert.equal(result.changed, true);
  assert.equal(server.state.words.length, 1);
  assert.equal(result.state.words.length, 1);
});

test('pulls remote changes without pushing', async () => {
  const remote = emptyState();
  addWord(remote, { kanji: '犬', meaning: '狗' }, 10);
  const server = startServer({ version: 3, state: syncableState(remote) });

  const result = await syncOnce(emptyState(), config);
  assert.equal(server.puts, 0);
  assert.equal(result.changed, false);
  assert.deepEqual(result.state.words.map(w => w.kanji), ['犬']);
});

test('a remote tombstone removes the local word', async () => {
  const remote = emptyState();
  const word = addWord(remote, { kanji: '猫', meaning: '猫咪' }, 10);
  remote.words = [];
  remote.tombstones[word.id] = 20;
  const server = startServer({ version: 1, state: syncableState(remote) });

  const local = emptyState();
  addWord(local, { kanji: '猫', meaning: '猫咪' }, 10);
  local.words[0].id = word.id;
  local.words[0].updatedAt = 10;

  const result = await syncOnce(local, config);
  assert.equal(result.state.words.length, 0);
  assert.equal(server.puts, 0);
});

test('local delete is pushed as a tombstone', async () => {
  const local = emptyState();
  const word = addWord(local, { kanji: '猫', meaning: '猫咪' }, 10);
  deleteWord(local, word.id, 20);
  const server = startServer();

  const result = await syncOnce(local, config);
  assert.equal(result.state.words.length, 0);
  assert.equal(server.state.tombstones[word.id], 20);
});

test('retries once after a 409 and succeeds', async () => {
  const server = startServer();
  server.forcedConflict = true;
  const local = emptyState();
  addWord(local, { kanji: '猫', meaning: '猫咪' }, 10);

  const result = await syncOnce(local, config);
  assert.equal(server.conflicts, 1);
  assert.equal(server.puts, 1);
  assert.equal(result.changed, true);
});

test('keeps the local session out of the payload', async () => {
  const local = emptyState();
  addWord(local, { kanji: '猫', meaning: '猫咪' }, 10);
  local.session = { id: 's1', date: '2026-12-10', wordIds: [], results: {} };
  const server = startServer();

  const result = await syncOnce(local, config);
  assert.equal(result.state.session.id, 's1');
  assert.equal(server.state.session, undefined);
});

test('does nothing when both sides already match', async () => {
  const local = emptyState();
  addWord(local, { kanji: '猫', meaning: '猫咪' }, 10);
  const server = startServer({ version: 1, state: syncableState(local) });

  const result = await syncOnce(local, config);
  assert.equal(server.puts, 0);
  assert.equal(result.changed, false);
});

test('first upload keeps local settings even without a settings timestamp', async () => {
  const local = emptyState();
  local.settings.dailyCount = 7;
  local.settingsUpdatedAt = 0;
  addWord(local, { kanji: '猫', meaning: '猫咪' }, 10);
  const server = startServer();

  await syncOnce(local, config);
  assert.equal(server.state.settings.dailyCount, 7);
});

test('legacy remote settings without a timestamp are preserved', async () => {
  const remote = syncableState(emptyState());
  remote.settings.dailyCount = 9;
  delete remote.settingsUpdatedAt;
  const server = startServer({ version: 1, state: remote });

  const result = await syncOnce(emptyState(), config);
  assert.equal(result.state.settings.dailyCount, 9);
  assert.equal(server.puts, 0);
});
