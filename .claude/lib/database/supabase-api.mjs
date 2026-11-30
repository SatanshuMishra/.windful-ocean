import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';

export const MANAGEMENT_TOKEN_SERVICE = 'claude-supabase-management';
export const DEFAULT_MANAGEMENT_API_BASE_URL = 'https://api.supabase.com';
export const DEFAULT_TOKEN_PROFILE = 'default';
export const LONGEST_RATE_LIMIT_PAUSE_MS = 60_000;

const KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE = 44;
const PROFILE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const PROJECT_REF_PATTERN = /^[a-z]{20}$/;
const LONGEST_RESPONSE_MESSAGE = 500;
const SHORTEST_REDACTED_TOKEN_PART = 4;
const ROW_VALUE_TAIL = /\s*(?:\b(?:DETAIL|HINT|CONTEXT|WHERE|QUERY|LOCATION|LINE \d+)\s*:|\bKey \(|\bFailing row contains)[\s\S]*$/;
const QUOTED = /"(?:[^"]|"")*"/g;
const NAMES_AN_OBJECT = /\b(?:relation|table|column|index|constraint|type|schema|function|procedure|view|sequence|role|database|extension|policy|trigger|operator|domain|collation|rule|tablespace|publication|subscription)\s*$/i;

export function withheldRowValues(text) {
  const firstLine = `${text}`.trim().split(/\r?\n/)[0];
  return firstLine
    .replace(ROW_VALUE_TAIL, '')
    .replace(QUOTED, (quoted, offset, whole) => (NAMES_AN_OBJECT.test(whole.slice(0, offset)) ? quoted : '"[value withheld]"'));
}

function validProfile(profile) {
  if (typeof profile !== 'string' || !PROFILE_PATTERN.test(profile)) {
    throw new Error('Management API token profile must be 1 to 64 letters, digits, dots, underscores or hyphens');
  }
  return profile;
}

function storeTokenCommand(profile) {
  return `security add-generic-password -s ${MANAGEMENT_TOKEN_SERVICE} -a ${profile} -w`;
}

function runSecurity(args, env) {
  return new Promise((resolve) => {
    const child = execFile('security', args, { env, encoding: 'utf8', shell: false }, (error, stdout) => {
      resolve({ error, stdout });
    });
    child.stdin.end();
  });
}

export async function readManagementToken({ profile = DEFAULT_TOKEN_PROFILE, env = process.env } = {}) {
  const account = validProfile(profile);
  if (!env || typeof env.PATH !== 'string' || env.PATH === '') {
    throw new Error('Reading the Management API token needs PATH set to find the security command');
  }
  const { error, stdout } = await runSecurity(
    ['find-generic-password', '-s', MANAGEMENT_TOKEN_SERVICE, '-a', account, '-w'],
    env,
  );
  if (error) {
    if (error.code === KEYCHAIN_ITEM_NOT_FOUND_EXIT_CODE) {
      throw new Error(
        `No Management API token is stored in the Keychain for profile ${account}. ` +
          `Store it once in your own terminal with: ${storeTokenCommand(account)}`,
      );
    }
    if (typeof error.code === 'number') {
      throw new Error(`security find-generic-password failed with exit code ${error.code}`);
    }
    throw new Error(`security find-generic-password could not run: ${error.code ?? 'unknown failure'}`);
  }
  const token = stdout.replace(/\r?\n$/, '');
  if (token === '') {
    throw new Error(`The Keychain item ${MANAGEMENT_TOKEN_SERVICE} for profile ${account} is empty`);
  }
  return token;
}

function validToken(token) {
  if (typeof token !== 'string' || token === '' || /\s/.test(token)) {
    throw new Error('createManagementApi needs a non-empty Management API token with no whitespace');
  }
  return token;
}

function validBaseUrl(baseUrl) {
  if (baseUrl === undefined) return DEFAULT_MANAGEMENT_API_BASE_URL;
  let parsed;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error('createManagementApi baseUrl is not a valid URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('createManagementApi baseUrl must use http or https');
  }
  return parsed.href.replace(/\/+$/, '');
}

function validProjectRef(ref) {
  if (typeof ref !== 'string' || !PROJECT_REF_PATTERN.test(ref)) {
    throw new Error('Supabase project ref must be 20 lowercase letters');
  }
  return ref;
}

function validSql(sql) {
  if (typeof sql !== 'string' || sql.trim() === '') {
    throw new Error('Management API query needs non-empty SQL text');
  }
  return sql;
}

function redactToken(text, token) {
  let redacted = text;
  for (let length = token.length; length >= SHORTEST_REDACTED_TOKEN_PART; length -= 1) {
    for (let start = 0; start + length <= token.length; start += 1) {
      const part = token.slice(start, start + length);
      if (redacted.includes(part)) redacted = redacted.split(part).join('[redacted]');
    }
  }
  return redacted;
}

function responseMessage(text) {
  let message = text;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.message === 'string') message = parsed.message;
  } catch {
    message = text;
  }
  const trimmed = withheldRowValues(message).trim();
  if (trimmed === '') return 'no message';
  return trimmed.length > LONGEST_RESPONSE_MESSAGE ? `${trimmed.slice(0, LONGEST_RESPONSE_MESSAGE)}...` : trimmed;
}

function rateLimitPauseMs(resetHeader, nowMs) {
  if (resetHeader === null || !/^\d+(\.\d+)?$/.test(resetHeader.trim())) return null;
  const reset = Number(resetHeader.trim());
  const nowSeconds = nowMs / 1000;
  const pauseMs = reset > nowSeconds ? reset * 1000 - nowMs : reset * 1000;
  return Math.max(0, Math.ceil(pauseMs));
}

export function createManagementApi({
  token,
  baseUrl,
  fetch: fetchImpl = globalThis.fetch,
  delay = (ms) => sleep(ms),
} = {}) {
  const bearer = validToken(token);
  const origin = validBaseUrl(baseUrl);
  if (typeof fetchImpl !== 'function') throw new Error('createManagementApi needs a fetch function');
  if (typeof delay !== 'function') throw new Error('createManagementApi needs a delay function');

  const failure = (method, path, detail) =>
    new Error(`Management API ${method} ${path} ${redactToken(detail, bearer)}`);

  async function send(method, path, body) {
    const init = {
      method,
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    };
    try {
      return await fetchImpl(`${origin}${path}`, init);
    } catch (error) {
      const cause = error?.cause?.code ?? error?.cause?.message ?? error?.message ?? 'unknown network failure';
      throw failure(method, path, `could not be reached: ${cause}`);
    }
  }

  async function readText(method, path, response) {
    try {
      return await response.text();
    } catch (error) {
      throw failure(method, path, `response could not be read: ${error?.message ?? 'unknown failure'}`);
    }
  }

  async function request(method, path, body) {
    let response = await send(method, path, body);
    if (response.status === 429) {
      const text = await readText(method, path, response);
      const pauseMs = rateLimitPauseMs(response.headers.get('x-ratelimit-reset'), Date.now());
      if (pauseMs === null) {
        throw failure(method, path, `was rate limited (status 429) with no usable X-RateLimit-Reset: ${responseMessage(text)}`);
      }
      if (pauseMs > LONGEST_RATE_LIMIT_PAUSE_MS) {
        throw failure(
          method,
          path,
          `was rate limited (status 429) for ${Math.ceil(pauseMs / 1000)} seconds, longer than ${LONGEST_RATE_LIMIT_PAUSE_MS / 1000}: ${responseMessage(text)}`,
        );
      }
      await delay(pauseMs);
      response = await send(method, path, body);
      if (response.status === 429) {
        const retryText = await readText(method, path, response);
        throw failure(method, path, `was rate limited again (status 429) after one retry: ${responseMessage(retryText)}`);
      }
    }
    const text = await readText(method, path, response);
    if (!response.ok) {
      throw failure(method, path, `failed with status ${response.status}: ${responseMessage(text)}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw failure(method, path, `returned status ${response.status} with a body that is not JSON`);
    }
  }

  return Object.freeze({
    listProjects: async () => request('GET', '/v1/projects'),
    getProject: async (ref) => request('GET', `/v1/projects/${validProjectRef(ref)}`),
    listBackups: async (ref) => request('GET', `/v1/projects/${validProjectRef(ref)}/database/backups`),
    readOnlyQuery: async (ref, sql) =>
      request('POST', `/v1/projects/${validProjectRef(ref)}/database/query/read-only`, { query: validSql(sql) }),
    writeQuery: async (ref, sql) =>
      request('POST', `/v1/projects/${validProjectRef(ref)}/database/query`, { query: validSql(sql), read_only: false }),
  });
}
