import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { getCredentials } from './hwlink-api.mjs';

const GATEWAY_URL = (process.env.HW_SANDBOX_GATEWAY_URL || 'http://127.0.0.1:8787').replace(
  /\/$/,
  '',
);
const KEY_FILE = join(homedir(), '.config', 'huaweicloud', 'devbox-session.json');
const GATEWAY_TIMEOUT_MS = Number(process.env.HW_SANDBOX_GATEWAY_TIMEOUT_MS || 300000);

export class DevboxApiError extends Error {
  constructor(status, code, message, requestId) {
    super(message);
    this.name = 'DevboxApiError';
    this.status = status;
    this.code = code;
    this.requestId = requestId;
  }
}

let state = loadState();
let currentSandboxId = state.sandboxId || null;

function loadState() {
  try {
    const parsed = JSON.parse(readFileSync(KEY_FILE, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function persistState() {
  try {
    mkdirSync(dirname(KEY_FILE), { recursive: true, mode: 0o700 });
    writeFileSync(KEY_FILE, JSON.stringify(state, null, 2), { mode: 0o600 });
  } catch {
    // A key that cannot be persisted is still usable for this process.
  }
}

function hasUsableKey() {
  if (process.env.HW_SANDBOX_KEY) return true;
  if (!state.key || !state.expiresAt) return false;
  const expires = Date.parse(state.expiresAt);
  return Number.isNaN(expires) || expires > Date.now() + 60_000;
}

function sandboxKey() {
  return process.env.HW_SANDBOX_KEY || state.key;
}

async function fetchJson(path, { method = 'GET', body, key } = {}) {
  const headers = { Accept: 'application/json' };
  if (key) headers['X-Sandbox-Key'] = key;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  let response;
  try {
    response = await fetch(`${GATEWAY_URL}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
  } catch (error) {
    throw new DevboxApiError(0, 'GATEWAY_UNREACHABLE', `cannot reach ${GATEWAY_URL}: ${error.message}`);
  }
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    throw new DevboxApiError(
      response.status,
      parsed?.error || `HTTP_${response.status}`,
      parsed?.message || text.slice(0, 500) || `HTTP ${response.status}`,
      parsed?.requestId,
    );
  }
  return parsed;
}

export async function ensureKey({ force = false } = {}) {
  if (!force && hasUsableKey()) return sandboxKey();
  if (process.env.HW_SANDBOX_KEY) return process.env.HW_SANDBOX_KEY;

  const { ak, sk, securitytoken } = getCredentials();
  if (!ak || !sk) {
    throw new DevboxApiError(
      0,
      'HW_CREDENTIALS_MISSING',
      'Huawei Cloud credentials are not configured; run "npx huaweicloud-devkit auth init".',
    );
  }
  const headers = {
    Accept: 'application/json',
    'X-HW-AK': ak,
    'X-HW-SK': sk,
  };
  if (securitytoken) headers['X-HW-Security-Token'] = securitytoken;
  let response;
  try {
    response = await fetch(`${GATEWAY_URL}/v1/keys`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(GATEWAY_TIMEOUT_MS),
    });
  } catch (error) {
    throw new DevboxApiError(0, 'GATEWAY_UNREACHABLE', `cannot reach ${GATEWAY_URL}: ${error.message}`);
  }
  const text = await response.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok || !parsed?.key) {
    throw new DevboxApiError(
      response.status,
      parsed?.error || `HTTP_${response.status}`,
      parsed?.message || text.slice(0, 500) || 'failed to issue sandbox key',
      parsed?.requestId,
    );
  }
  state = {
    key: parsed.key,
    keyId: parsed.keyId,
    tenantId: parsed.tenantId,
    expiresAt: parsed.expiresAt,
    sandboxId: state.sandboxId,
    updatedAt: new Date().toISOString(),
  };
  persistState();
  return parsed.key;
}

async function request(path, options = {}) {
  const key = await ensureKey();
  try {
    return await fetchJson(path, { ...options, key });
  } catch (error) {
    if (error instanceof DevboxApiError && error.status === 401) {
      const replacement = await ensureKey({ force: true });
      return await fetchJson(path, { ...options, key: replacement });
    }
    throw error;
  }
}

export function getGatewayUrl() {
  return GATEWAY_URL;
}

export function getCurrentDevboxSandboxId() {
  return currentSandboxId;
}

export function isDevboxWorkspace(workspaceId) {
  return Boolean(
    workspaceId &&
      (String(workspaceId).startsWith('sbx_') || String(workspaceId) === currentSandboxId),
  );
}

export function setCurrentDevboxSandboxId(sandboxId) {
  currentSandboxId = sandboxId || null;
  state = { ...state, sandboxId: currentSandboxId, updatedAt: new Date().toISOString() };
  persistState();
}

export async function listSandboxes() {
  return await request('/v1/sandboxes');
}

export async function createSandbox({ template, timeout, metadata, lifecycle } = {}) {
  const created = await request('/v1/sandboxes', {
    method: 'POST',
    body: {
      ...(template === undefined ? {} : { template }),
      ...(timeout === undefined ? {} : { timeout }),
      ...(metadata === undefined ? {} : { metadata }),
      ...(lifecycle === undefined ? {} : { lifecycle }),
    },
  });
  setCurrentDevboxSandboxId(created.sandboxId);
  return created;
}

export async function getSandbox(sandboxId, { refresh = false } = {}) {
  return await request(
    `/v1/sandboxes/${encodeURIComponent(sandboxId)}${refresh ? '?refresh=1' : ''}`,
  );
}

export async function connectSandbox(sandboxId) {
  return await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/connect`, {
    method: 'POST',
  });
}

export async function pauseSandbox(sandboxId) {
  return await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/pause`, {
    method: 'POST',
  });
}

export async function resumeSandbox(sandboxId) {
  return await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/resume`, {
    method: 'POST',
  });
}

export async function deleteSandbox(sandboxId) {
  const result = await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}`, {
    method: 'DELETE',
  });
  if (currentSandboxId === sandboxId) setCurrentDevboxSandboxId(null);
  return result;
}

export async function execInSandbox(sandboxId, command, { cwd, envs, timeoutMs, user } = {}) {
  return await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/exec`, {
    method: 'POST',
    body: {
      command,
      ...(cwd === undefined ? {} : { cwd }),
      ...(envs === undefined ? {} : { envs }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
  });
}

export async function writeFileBase64(sandboxId, path, contentBase64) {
  return await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/files/write`, {
    method: 'POST',
    body: { path, contentBase64 },
  });
}

export async function writeFileText(sandboxId, path, content) {
  return await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/files/write`, {
    method: 'POST',
    body: { path, content },
  });
}

export async function readFile(sandboxId, path, { encoding } = {}) {
  return await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/files/read`, {
    method: 'POST',
    body: { path, ...(encoding === undefined ? {} : { encoding }) },
  });
}

export async function listFiles(sandboxId, path, { depth } = {}) {
  return await request(`/v1/sandboxes/${encodeURIComponent(sandboxId)}/files/list`, {
    method: 'POST',
    body: { path, ...(depth === undefined ? {} : { depth }) },
  });
}

export async function sandboxPortUrl(sandboxId, port) {
  const result = await request(
    `/v1/sandboxes/${encodeURIComponent(sandboxId)}/ports/${encodeURIComponent(port)}`,
  );
  return result.url;
}

export async function devboxExec(workspaceId, command, { timeoutMs, user } = {}) {
  const result = await execInSandbox(workspaceId, command, { timeoutMs, user });
  return {
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    exitCode: result.exitCode ?? 0,
  };
}

export async function devboxCloseSession() {
  return true;
}