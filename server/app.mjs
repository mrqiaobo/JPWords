import { createHash, randomBytes, randomInt } from 'node:crypto';
import { transaction } from './db.mjs';

export const USER_ID = 'default';
export const MAX_STATE_BYTES = 2 * 1024 * 1024;
const MAX_BODY_BYTES = MAX_STATE_BYTES + 64 * 1024;
const PAIR_TTL_MS = 10 * 60 * 1000;
const PAIR_WINDOW_MS = 60 * 1000;
const PAIR_ATTEMPTS = 10;

const hashToken = (token) => createHash('sha256').update(token).digest('hex');

function json(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function empty(res, status) {
  res.writeHead(status, { 'Cache-Control': 'no-store' });
  res.end();
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function readJson(req, limit = MAX_BODY_BYTES) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new HttpError(413, '请求体过大');
    }
    chunks.push(chunk);
  }
  if (size === 0) {
    throw new HttpError(400, '请求体必须是 JSON');
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求体不是有效的 JSON');
  }
}

function parseIfMatch(value) {
  if (value == null) {
    return null;
  }
  const raw = String(value).trim().replace(/^"(.*)"$/, '$1');
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  return Number(raw);
}

function newCode(db, now) {
  for (let i = 0; i < 20; i++) {
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const exists = db.prepare('SELECT 1 FROM pair_codes WHERE code = ?').get(code);
    if (!exists) {
      return code;
    }
  }
  throw new Error('无法生成配对码');
}

export function issuePairCode(db, now = Date.now()) {
  const code = newCode(db, now);
  db.prepare(
    'INSERT INTO pair_codes (code, user_id, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, NULL)',
  ).run(code, USER_ID, now, now + PAIR_TTL_MS);
  return { code, expiresAt: now + PAIR_TTL_MS };
}

export function createApp({ db, allowedOrigins = ['https://mrqiaobo.github.io'], now = Date.now } = {}) {
  const pairAttempts = new Map();

  const allowPair = (ip) => {
    const current = now();
    const state = pairAttempts.get(ip);
    if (!state || state.resetAt <= current) {
      pairAttempts.set(ip, { count: 1, resetAt: current + PAIR_WINDOW_MS });
      return true;
    }
    if (state.count >= PAIR_ATTEMPTS) {
      return false;
    }
    state.count++;
    return true;
  };

  const currentState = () => {
    const row = db
      .prepare('SELECT version, data, updated_at FROM states WHERE user_id = ?')
      .get(USER_ID);
    if (!row) {
      return { version: 0, state: null, updatedAt: null };
    }
    return { version: row.version, state: JSON.parse(row.data), updatedAt: row.updated_at };
  };

  const authenticate = (req) => {
    const header = req.headers.authorization || '';
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) {
      return null;
    }
    const device = db
      .prepare('SELECT id, user_id, label FROM devices WHERE token_hash = ?')
      .get(hashToken(match[1].trim()));
    if (!device) {
      return null;
    }
    db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(now(), device.id);
    return device;
  };

  const applyCors = (req, res) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Authorization,Content-Type,If-Match');
      res.setHeader('Access-Control-Max-Age', '600');
    }
  };

  return async function handler(req, res) {
    applyCors(req, res);

    if (req.method === 'OPTIONS') {
      return empty(res, 204);
    }

    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      return json(res, 400, { error: 'bad-url' });
    }
    const path = url.pathname;

    try {
      if (req.method === 'GET' && path === '/health') {
        return json(res, 200, { ok: true, version: 1 });
      }

      if (req.method === 'POST' && path === '/v1/pair') {
        const ip = req.socket.remoteAddress || 'unknown';
        if (!allowPair(ip)) {
          return json(res, 429, { error: 'rate-limited' });
        }
        const body = await readJson(req, 8 * 1024);
        const code = typeof body?.code === 'string' ? body.code.trim() : '';
        const label = typeof body?.label === 'string' ? body.label.trim().slice(0, 40) : '';
        if (!/^\d{6}$/.test(code) || !label) {
          return json(res, 400, { error: 'invalid-input' });
        }
        const result = transaction(db, () => {
          const row = db
            .prepare('SELECT code, expires_at, used_at FROM pair_codes WHERE code = ?')
            .get(code);
          if (!row || row.used_at != null || row.expires_at <= now()) {
            return null;
          }
          db.prepare('UPDATE pair_codes SET used_at = ? WHERE code = ?').run(now(), code);
          const token = randomBytes(32).toString('base64url');
          const deviceId = `dev_${randomBytes(8).toString('hex')}`;
          db.prepare(
            'INSERT INTO devices (id, token_hash, user_id, label, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)',
          ).run(deviceId, hashToken(token), USER_ID, label, now(), now());
          return { token, deviceId, userId: USER_ID, label };
        });
        return result ? json(res, 200, result) : json(res, 410, { error: 'code-expired' });
      }

      if (req.method === 'POST' && path === '/v1/pair/code') {
        if (!authenticate(req)) {
          return json(res, 401, { error: 'unauthorized' });
        }
        return json(res, 200, issuePairCode(db, now()));
      }

      if (req.method === 'GET' && path === '/v1/state') {
        if (!authenticate(req)) {
          return json(res, 401, { error: 'unauthorized' });
        }
        return json(res, 200, currentState());
      }

      if (req.method === 'PUT' && path === '/v1/state') {
        if (!authenticate(req)) {
          return json(res, 401, { error: 'unauthorized' });
        }
        const ifMatch = parseIfMatch(req.headers['if-match']);
        if (ifMatch == null) {
          return json(res, 428, { error: 'if-match-required' });
        }
        const body = await readJson(req);
        const state = body?.state;
        if (!state || typeof state !== 'object' || Array.isArray(state)) {
          return json(res, 400, { error: 'invalid-state' });
        }
        const text = JSON.stringify(state);
        if (Buffer.byteLength(text) > MAX_STATE_BYTES) {
          return json(res, 413, { error: 'state-too-large' });
        }
        const result = transaction(db, () => {
          const row = db
            .prepare('SELECT version, data FROM states WHERE user_id = ?')
            .get(USER_ID);
          const current = row ? row.version : 0;
          if (current !== ifMatch) {
            return {
              conflict: true,
              version: current,
              state: row ? JSON.parse(row.data) : null,
            };
          }
          const next = current + 1;
          db.prepare(
            `INSERT INTO states (user_id, version, data, updated_at) VALUES (?, ?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET version = excluded.version, data = excluded.data, updated_at = excluded.updated_at`,
          ).run(USER_ID, next, text, now());
          return { version: next };
        });
        return result.conflict ? json(res, 409, result) : json(res, 200, result);
      }

      if (req.method === 'GET' && path === '/v1/devices') {
        if (!authenticate(req)) {
          return json(res, 401, { error: 'unauthorized' });
        }
        const devices = db
          .prepare('SELECT id, label, created_at, last_seen_at FROM devices WHERE user_id = ? ORDER BY created_at')
          .all(USER_ID);
        return json(res, 200, { devices });
      }

      const deviceMatch = /^\/v1\/devices\/([A-Za-z0-9_-]{1,64})$/.exec(path);
      if (req.method === 'DELETE' && deviceMatch) {
        if (!authenticate(req)) {
          return json(res, 401, { error: 'unauthorized' });
        }
        const result = db
          .prepare('DELETE FROM devices WHERE id = ? AND user_id = ?')
          .run(deviceMatch[1], USER_ID);
        return result.changes ? json(res, 200, { ok: true }) : json(res, 404, { error: 'not-found' });
      }

      return json(res, 404, { error: 'not-found' });
    } catch (error) {
      if (error instanceof HttpError) {
        return json(res, error.status, { error: error.message });
      }
      console.error(error);
      return json(res, 500, { error: 'internal' });
    }
  };
}
