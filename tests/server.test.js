import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../server/db.mjs';
import { createApp, issuePairCode, MAX_STATE_BYTES } from '../server/app.mjs';

const ORIGIN = 'https://mrqiaobo.github.io';

async function start() {
  const dir = mkdtempSync(join(tmpdir(), 'jpwords-server-'));
  const db = openDb(join(dir, 'test.db'));
  const server = createServer(createApp({ db, allowedOrigins: [ORIGIN] }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    db,
    base,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function call(base, path, { method = 'GET', token, body, headers = {} } = {}) {
  const res = await fetch(base + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

test('health and auth', async () => {
  const ctx = await start();
  try {
    const health = await call(ctx.base, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.data.ok, true);

    const unauth = await call(ctx.base, '/v1/state');
    assert.equal(unauth.status, 401);
  } finally {
    await ctx.close();
  }
});

test('pair, get, put and version conflict', async () => {
  const ctx = await start();
  try {
    const code = issuePairCode(ctx.db).code;
    const paired = await call(ctx.base, '/v1/pair', {
      method: 'POST',
      body: { code, label: 'iPhone' },
    });
    assert.equal(paired.status, 200);
    assert.ok(paired.data.token);
    const token = paired.data.token;

    const empty = await call(ctx.base, '/v1/state', { token });
    assert.equal(empty.status, 200);
    assert.equal(empty.data.version, 0);
    assert.equal(empty.data.state, null);

    const first = await call(ctx.base, '/v1/state', {
      method: 'PUT',
      token,
      headers: { 'If-Match': '0' },
      body: { state: { words: [{ id: 'w1' }], history: [] } },
    });
    assert.equal(first.status, 200);
    assert.equal(first.data.version, 1);

    const read = await call(ctx.base, '/v1/state', { token });
    assert.equal(read.data.version, 1);
    assert.equal(read.data.state.words[0].id, 'w1');

    const stale = await call(ctx.base, '/v1/state', {
      method: 'PUT',
      token,
      headers: { 'If-Match': '0' },
      body: { state: { words: [] } },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.data.version, 1);
    assert.equal(stale.data.state.words[0].id, 'w1');

    const next = await call(ctx.base, '/v1/state', {
      method: 'PUT',
      token,
      headers: { 'If-Match': '1' },
      body: { state: { words: [] } },
    });
    assert.equal(next.status, 200);
    assert.equal(next.data.version, 2);
  } finally {
    await ctx.close();
  }
});

test('pair code is single use and expires', async () => {
  const ctx = await start();
  try {
    const { code } = issuePairCode(ctx.db);
    const ok = await call(ctx.base, '/v1/pair', {
      method: 'POST',
      body: { code, label: 'Mac' },
    });
    assert.equal(ok.status, 200);

    const again = await call(ctx.base, '/v1/pair', {
      method: 'POST',
      body: { code, label: 'Other' },
    });
    assert.equal(again.status, 410);

    const bad = await call(ctx.base, '/v1/pair', {
      method: 'POST',
      body: { code: '000000', label: 'X' },
    });
    assert.equal(bad.status, 410);
  } finally {
    await ctx.close();
  }
});

test('state size and body validation', async () => {
  const ctx = await start();
  try {
    const token = (
      await call(ctx.base, '/v1/pair', {
        method: 'POST',
        body: { code: issuePairCode(ctx.db).code, label: 'Mac' },
      })
    ).data.token;

    const tooLarge = await call(ctx.base, '/v1/state', {
      method: 'PUT',
      token,
      headers: { 'If-Match': '0' },
      body: { state: { blob: 'x'.repeat(MAX_STATE_BYTES + 1) } },
    });
    assert.equal(tooLarge.status, 413);

    const noMatch = await call(ctx.base, '/v1/state', {
      method: 'PUT',
      token,
      body: { state: {} },
    });
    assert.equal(noMatch.status, 428);

    const array = await call(ctx.base, '/v1/state', {
      method: 'PUT',
      token,
      headers: { 'If-Match': '0' },
      body: { state: [] },
    });
    assert.equal(array.status, 400);
  } finally {
    await ctx.close();
  }
});

test('CORS only allows configured origins', async () => {
  const ctx = await start();
  try {
    const allowed = await call(ctx.base, '/v1/state', {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN },
    });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), ORIGIN);

    const other = await call(ctx.base, '/v1/state', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(other.status, 204);
    assert.equal(other.headers.get('access-control-allow-origin'), null);
  } finally {
    await ctx.close();
  }
});

test('devices can be listed and revoked', async () => {
  const ctx = await start();
  try {
    const first = await call(ctx.base, '/v1/pair', {
      method: 'POST',
      body: { code: issuePairCode(ctx.db).code, label: 'Mac' },
    });
    const second = await call(ctx.base, '/v1/pair', {
      method: 'POST',
      body: { code: issuePairCode(ctx.db).code, label: 'iPhone' },
    });
    const token = first.data.token;

    const list = await call(ctx.base, '/v1/devices', { token });
    assert.equal(list.status, 200);
    assert.equal(list.data.devices.length, 2);

    const revoke = await call(ctx.base, `/v1/devices/${second.data.deviceId}`, {
      method: 'DELETE',
      token,
    });
    assert.equal(revoke.status, 200);

    const revoked = await call(ctx.base, '/v1/state', { token: second.data.token });
    assert.equal(revoked.status, 401);
  } finally {
    await ctx.close();
  }
});

test('authenticated device can issue a pairing code', async () => {
  const ctx = await start();
  try {
    const token = (
      await call(ctx.base, '/v1/pair', {
        method: 'POST',
        body: { code: issuePairCode(ctx.db).code, label: 'Mac' },
      })
    ).data.token;

    const issued = await call(ctx.base, '/v1/pair/code', { method: 'POST', token });
    assert.equal(issued.status, 200);
    assert.match(issued.data.code, /^\d{6}$/);
    assert.ok(issued.data.expiresAt > Date.now());
  } finally {
    await ctx.close();
  }
});
