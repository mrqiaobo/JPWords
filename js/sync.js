// 同步客户端：与自建服务器交换整份状态，冲突时用现有合并规则重试
import { emptyState, DEFAULT_SETTINGS } from './store.js';
import { mergeState } from './io.js';

const CONFIG_KEY = 'jpwords-sync';

export function loadSyncConfig() {
  try {
    const raw = localStorage.getItem(CONFIG_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function saveSyncConfig(config) {
  localStorage.setItem(CONFIG_KEY, JSON.stringify(config));
}

export function clearSyncConfig() {
  localStorage.removeItem(CONFIG_KEY);
}

export function isConnected(config) {
  return Boolean(config?.url && config?.token);
}

export function normalizeServerUrl(url) {
  const value = String(url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(value)) {
    throw new Error('服务器地址要以 http:// 或 https:// 开头');
  }
  return value;
}

async function request(config, path, { method = 'GET', body, headers = {} } = {}) {
  const res = await fetch(normalizeServerUrl(config.url) + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(config.token ? { Authorization: `Bearer ${config.token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }
  return { status: res.status, data };
}

export async function pairDevice({ url, code, label }) {
  const config = { url: normalizeServerUrl(url) };
  const res = await request(config, '/v1/pair', {
    method: 'POST',
    body: { code: String(code || '').trim(), label: String(label || '').trim().slice(0, 40) },
  });
  if (res.status === 200) {
    return {
      url: config.url,
      token: res.data.token,
      deviceId: res.data.deviceId,
      label: res.data.label,
      lastSyncedAt: 0,
    };
  }
  if (res.status === 410) throw new Error('配对码过期或已使用');
  if (res.status === 429) throw new Error('尝试太频繁，请稍后再试');
  throw new Error(`配对失败（${res.status}）`);
}

export async function issuePairCode(config) {
  const res = await request(config, '/v1/pair/code', { method: 'POST' });
  if (res.status === 200) return res.data;
  if (res.status === 401) throw new Error('登录已失效，请重新配对');
  throw new Error(`生成配对码失败（${res.status}）`);
}

export function syncableState(state) {
  return {
    settings: state.settings,
    settingsUpdatedAt: state.settingsUpdatedAt || 0,
    words: state.words,
    history: state.history,
    tombstones: state.tombstones || {},
    nextOrder: state.nextOrder,
  };
}

function normalize(state) {
  const normalized = mergeState(emptyState(), {
    ...state,
    words: Array.isArray(state.words) ? state.words : [],
    history: Array.isArray(state.history) ? state.history : [],
    tombstones: state.tombstones || {},
  }).state;
  // 旧数据没有 settingsUpdatedAt：保留它自己的设置，不要被默认值盖掉
  if (!(Number(state.settingsUpdatedAt) || 0)) {
    normalized.settings = { ...DEFAULT_SETTINGS, ...(state.settings || {}) };
  }
  return normalized;
}

async function fetchRemote(config) {
  const res = await request(config, '/v1/state');
  if (res.status === 200) return res.data;
  if (res.status === 401) throw new Error('登录已失效，请重新配对');
  throw new Error(`读取失败（${res.status}）`);
}

export async function syncOnce(localState, config, { retries = 3 } = {}) {
  if (!isConnected(config)) throw new Error('还没有连接服务器');
  const local = syncableState(localState);

  for (let attempt = 0; attempt <= retries; attempt++) {
    const remote = await fetchRemote(config);
    const remoteState = remote.state ? normalize(remote.state) : emptyState();
    // 第一次上传统一用本机的设置：空服务器的设置时间是 0，和旧数据打平会丢掉自定义设置
    const localForMerge = remote.state ? local : { ...local, settingsUpdatedAt: Math.max(local.settingsUpdatedAt || 0, 1) };
    const merged = mergeState(remoteState, localForMerge, 'merge').state;
    const mergedSync = syncableState(merged);
    const remoteSync = syncableState(remoteState);

    if (JSON.stringify(mergedSync) === JSON.stringify(remoteSync)) {
      return { state: { ...merged, session: localState.session }, version: remote.version, changed: false };
    }

    const res = await request(config, '/v1/state', {
      method: 'PUT',
      headers: { 'If-Match': String(remote.version) },
      body: { state: mergedSync },
    });

    if (res.status === 200) {
      return { state: { ...merged, session: localState.session }, version: res.data.version, changed: true };
    }
    if (res.status === 409) {
      continue;
    }
    if (res.status === 401) throw new Error('登录已失效，请重新配对');
    if (res.status === 413) throw new Error('数据超过服务器上限（2 MB），请先导出备份');
    throw new Error(`上传失败（${res.status}）`);
  }

  throw new Error('同步冲突，请稍后再试');
}
