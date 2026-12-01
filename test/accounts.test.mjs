import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { hashPassword, verifyPassword } from '../src/accounts.mjs';

async function freePort() {
  const srv = createServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise(resolve => srv.close(resolve));
  return port;
}

function startProc(t, script, env) {
  const child = spawn(process.execPath, [script], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode) return;
    const exit = once(child, 'exit');
    child.kill('SIGTERM');
    await exit;
  });
  return { child, stderr: () => stderr };
}

async function waitHttp(url) {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(url);
      if (r.status > 0) return;
    } catch {}
    await delay(100);
  }
  throw new Error('Timed out waiting for ' + url);
}

test('hashPassword and verifyPassword validate scrypt hashes safely', () => {
  const hash = hashPassword('correct-horse-battery');
  assert.match(hash, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.equal(verifyPassword('correct-horse-battery', hash), true);
  assert.equal(verifyPassword('wrong-password', hash), false);
  assert.equal(verifyPassword('', hash), false);
  assert.equal(verifyPassword('correct-horse-battery', 'plaintext'), false);
});

test('multi-account Web authenticates users independently and isolates backends and sessions', { timeout: 20000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ferry-accounts-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const [portA, portB, webPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const tokenA = randomBytes(24).toString('hex');
  const tokenB = randomBytes(24).toString('hex');
  const cli = join(dir, 'fake-codex');
  await writeFile(cli, '#!/usr/bin/env node\nif (process.argv.includes("--version")) console.log("codex-test");\n', { mode: 0o700 });

  const hostEnv = (port, token, dataDir) => ({
    FERRY_HOST_BIND: '127.0.0.1',
    FERRY_HOST_PORT: String(port),
    FERRY_HOST_TOKEN: token,
    FERRY_HOST_DATA: dataDir,
    FERRY_CODEX_BIN: cli,
    FERRY_CLAUDE_BIN: join(dir, 'absent-claude'),
    FERRY_AGY_BIN: join(dir, 'absent-agy'),
    FERRY_DSH_BIN: join(dir, 'absent-dsh'),
    FERRY_CODEX_APP_SERVER_SOCKET: join(dir, 'absent.sock'),
  });
  startProc(t, 'src/host.mjs', hostEnv(portA, tokenA, join(dir, 'host-a')));
  startProc(t, 'src/host.mjs', hostEnv(portB, tokenB, join(dir, 'host-b')));

  const webData = join(dir, 'web-data');
  const accountsFile = join(dir, 'accounts.json');
  await writeFile(accountsFile, JSON.stringify([
    {
      username: 'garycai',
      passwordHash: hashPassword('gary-secret-pass'),
      canPair: true,
      hosts: [
        { id: 'local', url: `http://127.0.0.1:${portA}`, token: tokenA },
        { id: 'company', url: `http://127.0.0.1:${portB}`, token: tokenB },
      ],
    },
    {
      username: 'tyy',
      passwordHash: hashPassword('tyy-secret-pass'),
      canPair: false,
      hosts: [
        { id: 'local', url: `http://127.0.0.1:${portB}`, token: tokenB },
      ],
    },
  ]), { mode: 0o600 });

  const origin = `http://127.0.0.1:${webPort}`;
  startProc(t, 'src/web.mjs', {
    FERRY_WEB_BIND: '127.0.0.1',
    FERRY_WEB_PORT: String(webPort),
    FERRY_WEB_ORIGIN: origin,
    FERRY_WEB_DATA: webData,
    FERRY_WEB_ACCOUNTS_FILE: accountsFile,
  });

  await Promise.all([
    waitHttp(`http://127.0.0.1:${portA}/api/machine`),
    waitHttp(`http://127.0.0.1:${portB}/api/machine`),
    waitHttp(`${origin}/api/auth`),
  ]);

  const unauth = await (await fetch(`${origin}/api/auth`)).json();
  assert.deepEqual(unauth, { signedIn: false, mode: 'account', user: null });
  assert.equal((await fetch(`${origin}/api/machines`)).status, 401);

  const badLogin = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ username: 'tyy', password: 'wrong' }),
  });
  assert.equal(badLogin.status, 401);

  async function loginAs(username, password) {
    const res = await fetch(`${origin}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ username, password }),
    });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const body = await res.json();
    return { cookie, body };
  }

  const gary = await loginAs('garycai', 'gary-secret-pass');
  assert.deepEqual(gary.body, { signedIn: true, user: { username: 'garycai', displayName: 'garycai', canPair: true } });

  const tyy = await loginAs('tyy', 'tyy-secret-pass');
  assert.deepEqual(tyy.body, { signedIn: true, user: { username: 'tyy', displayName: 'tyy', canPair: false } });

  const garyMachines = await (await fetch(`${origin}/api/machines`, { headers: { cookie: gary.cookie } })).json();
  assert.deepEqual(garyMachines.machines.map(m => m.id), ['local', 'company']);

  const tyyMachines = await (await fetch(`${origin}/api/machines`, { headers: { cookie: tyy.cookie } })).json();
  assert.deepEqual(tyyMachines.machines.map(m => m.id), ['local']);

  // Create a session as garycai on local (hostA)
  const garySessionRes = await fetch(`${origin}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, cookie: gary.cookie },
    body: JSON.stringify({ project: null, agent: 'codex' }),
  });
  assert.equal(garySessionRes.status, 201);
  const garySession = await garySessionRes.json();

  // tyy cannot see garycai's session on tyy's local (hostB), cannot access company, and cannot pair machines
  const tyyOverview = await (await fetch(`${origin}/api/overview`, { headers: { cookie: tyy.cookie } })).json();
  assert.equal(tyyOverview.sessions.some(s => s.id === garySession.id), false);
  assert.equal((await fetch(`${origin}/api/sessions/${garySession.id}`, { headers: { cookie: tyy.cookie } })).status, 404);
  assert.equal((await fetch(`${origin}/api/overview?machine=company`, { headers: { cookie: tyy.cookie } })).status, 404);
  const tyyPair = await fetch(`${origin}/api/machines/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, cookie: tyy.cookie },
    body: JSON.stringify({ address: 'http://127.0.0.1:9999', code: '12345678' }),
  });
  assert.equal(tyyPair.status, 403);

  // Logout clears cookie
  const logoutRes = await fetch(`${origin}/api/logout`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin, cookie: tyy.cookie },
    body: '{}',
  });
  assert.equal(logoutRes.status, 200);
  assert.match(logoutRes.headers.get('set-cookie'), /Max-Age=0/);
});
