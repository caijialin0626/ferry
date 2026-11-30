import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const usernamePattern = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const hostIdPattern = /^[a-z][a-z0-9-]{0,31}$/;
const scryptOptions = { N: 16384, r: 8, p: 1 };

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 6 || password.length > 256) {
    throw new Error('Password must be 6 to 256 characters.');
  }
  const salt = randomBytes(16).toString('hex');
  const derived = scryptSync(password, salt, 32, scryptOptions).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || !password || password.length > 256 || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt' || !parts[1] || !parts[2]) return false;
  let expected;
  try { expected = Buffer.from(parts[2], 'hex'); } catch { return false; }
  if (expected.length !== 32) return false;
  const actual = scryptSync(password, parts[1], 32, scryptOptions);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function validateHostEntry(entry) {
  if (!entry || typeof entry !== 'object') throw new Error('Invalid account host configuration.');
  const url = new URL(entry.url);
  if (!hostIdPattern.test(entry.id || '')
    || !['https:', 'http:'].includes(url.protocol) || url.username || url.password
    || typeof entry.token !== 'string' || entry.token.length < 24) {
    throw new Error('Invalid execution machine configuration for account.');
  }
  return {
    id: entry.id,
    url,
    token: entry.token,
    ...(typeof entry.name === 'string' && entry.name.trim() ? { lastKnownName: entry.name.trim().slice(0, 255) } : {}),
  };
}

export async function loadSessionSecret(webData) {
  const fromEnv = process.env.FERRY_WEB_SESSION_SECRET?.trim();
  if (fromEnv) {
    if (fromEnv.length < 24) throw new Error('FERRY_WEB_SESSION_SECRET must contain at least 24 characters');
    return fromEnv;
  }
  await mkdir(webData, { recursive: true, mode: 0o700 });
  const file = join(webData, 'session-secret');
  try {
    const existing = (await readFile(file, 'utf8')).trim();
    if (existing.length >= 24) return existing;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const generated = randomBytes(32).toString('hex');
  try {
    await writeFile(file, generated + '\n', { mode: 0o600, flag: 'wx' });
    return generated;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return (await readFile(file, 'utf8')).trim();
  }
}

export async function loadAccounts(webData, globalHosts) {
  let raw;
  const inline = process.env.FERRY_WEB_ACCOUNTS?.trim();
  const explicitFile = process.env.FERRY_WEB_ACCOUNTS_FILE?.trim();
  if (inline) {
    raw = inline;
  } else if (explicitFile) {
    raw = await readFile(explicitFile, 'utf8');
  } else {
    try {
      raw = await readFile(join(webData, 'accounts.json'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  const parsed = JSON.parse(raw);
  const list = Array.isArray(parsed) ? parsed : parsed?.accounts;
  if (!Array.isArray(list) || !list.length) {
    throw new Error('Account configuration must be a non-empty array of accounts.');
  }
  const accounts = new Map();
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') throw new Error('Invalid account entry.');
    const username = typeof entry.username === 'string' ? entry.username.trim().toLowerCase() : '';
    if (!usernamePattern.test(username) || accounts.has(username)) {
      throw new Error('Invalid or duplicate account username: ' + username);
    }
    const passwordHash = typeof entry.passwordHash === 'string' && entry.passwordHash.startsWith('scrypt$')
      ? entry.passwordHash
      : typeof entry.password === 'string' ? hashPassword(entry.password) : '';
    if (!passwordHash) throw new Error('Account ' + username + ' requires passwordHash or password.');
    const displayName = typeof entry.displayName === 'string' && entry.displayName.trim()
      ? entry.displayName.trim().slice(0, 64)
      : username;
    const canPair = entry.canPair === true || entry.role === 'admin';
    const accountHosts = new Map();
    const hasCustomHosts = Array.isArray(entry.hosts);
    const hasMachineAllowlist = Array.isArray(entry.machines);
    if (hasCustomHosts) {
      for (const hostEntry of entry.hosts) {
        const validated = validateHostEntry(hostEntry);
        if (accountHosts.has(validated.id)) throw new Error(`Duplicate machine ${validated.id} for account ${username}.`);
        accountHosts.set(validated.id, validated);
      }
    }
    if (hasMachineAllowlist) {
      for (const id of entry.machines) {
        if (typeof id !== 'string' || !globalHosts.has(id)) {
          throw new Error(`Unknown machine "${id}" for account ${username}.`);
        }
        if (!accountHosts.has(id)) accountHosts.set(id, globalHosts.get(id));
      }
    }
    if (!hasCustomHosts && !hasMachineAllowlist) {
      for (const [id, host] of globalHosts) accountHosts.set(id, host);
    }
    const primaryMachine = accountHosts.has('local') ? 'local' : (accountHosts.keys().next().value || 'local');
    accounts.set(username, { username, displayName, passwordHash, canPair, hosts: accountHosts, primaryMachine });
  }
  return accounts;
}
