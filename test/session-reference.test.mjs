import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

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

test('session reference links any session ID into a new chat, injects context once, and supports cross-machine handoff', { timeout: 25000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ferry-ref-test-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const promptLog = join(dir, 'prompts.jsonl');
  const fakeDsh = join(dir, 'fake-dsh');
  await writeFile(fakeDsh, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('0.2.2-test'); process.exit(0); }
if (args.includes('--dump-config')) {
  console.log(\`- id: agent-default-model
  config:
    provider: test-provider
    model: test-model
- id: llm-pi-ai
  config:
    providers:
      test-provider:
        models:
          - id: test-model
            name: Test Model
\`);
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const sessIdx = args.indexOf('--session-id');
const resumed = sessIdx >= 0 ? args[sessIdx + 1] : '';
const sid = resumed || ('session-' + Math.random().toString(16).slice(2));
fs.appendFileSync(${JSON.stringify(promptLog)}, JSON.stringify({ sid, resumed, prompt }) + '\\n');
console.log(JSON.stringify({ type: 'session', sessionId: sid, cwd: process.cwd() }));
console.log(JSON.stringify({ type: 'tool_call', callId: 't1', tool: 'read', input: { file_path: 'src/app.ts' } }));
const reply = 'Handled: ' + prompt.split('\\n').pop();
console.log(JSON.stringify({ type: 'text', text: reply }));
console.log(JSON.stringify({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: reply }));
`, { mode: 0o700 });

  const [hostPort, webPort] = await Promise.all([freePort(), freePort()]);
  const hostToken = randomBytes(24).toString('hex');
  const loginToken = randomBytes(24).toString('hex');

  startProc(t, 'src/host.mjs', {
    FERRY_HOST_BIND: '127.0.0.1',
    FERRY_HOST_PORT: String(hostPort),
    FERRY_HOST_TOKEN: hostToken,
    FERRY_HOST_DATA: join(dir, 'host-data'),
    FERRY_CODEX_BIN: join(dir, 'absent-codex'),
    FERRY_CLAUDE_BIN: join(dir, 'absent-claude'),
    FERRY_AGY_BIN: join(dir, 'absent-agy'),
    FERRY_DSH_BIN: fakeDsh,
    FERRY_CODEX_APP_SERVER_SOCKET: join(dir, 'absent.sock'),
  });
  startProc(t, 'src/web.mjs', {
    FERRY_WEB_BIND: '127.0.0.1',
    FERRY_WEB_PORT: String(webPort),
    FERRY_WEB_ORIGIN: `http://127.0.0.1:${webPort}`,
    FERRY_WEB_LOGIN_TOKEN: loginToken,
    FERRY_WEB_DATA: join(dir, 'web-data'),
    FERRY_HOST_URL: `http://127.0.0.1:${hostPort}`,
    FERRY_HOST_TOKEN: hostToken,
  });

  const webBase = `http://127.0.0.1:${webPort}`;
  await Promise.all([waitHttp(`${webBase}/api/auth`), waitHttp(`http://127.0.0.1:${hostPort}/api/machine`)]);

  const loginRes = await fetch(`${webBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webBase },
    body: JSON.stringify({ code: loginToken }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const apiPost = (path, payload) => fetch(`${webBase}/api/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webBase, cookie },
    body: JSON.stringify(payload),
  });
  const apiGet = path => fetch(`${webBase}/api/${path}`, { headers: { cookie } });

  async function sendAndWait(sessionId, text) {
    const res = await apiPost(`sessions/${sessionId}/send`, { id: randomUUID(), text });
    assert.equal(res.status, 202);
    for (let i = 0; i < 60; i++) {
      await delay(100);
      const detail = await (await apiGet(`sessions/${sessionId}`)).json();
      if (detail.session.state === 'idle') return detail;
    }
    throw new Error('Timed out waiting for turn');
  }

  // 1. Create source session and run a turn
  const sourceRes = await apiPost('sessions', { project: null, agent: 'dsh' });
  assert.equal(sourceRes.status, 201);
  const source = await sourceRes.json();
  await sendAndWait(source.id, 'Implemented auth middleware in src/app.ts');

  // 2. Verify GET /api/sessions/:id/handoff
  const handoffRes = await apiGet(`sessions/${source.id}/handoff`);
  assert.equal(handoffRes.status, 200);
  const handoff = await handoffRes.json();
  assert.equal(handoff.sourceId, source.id);
  assert.equal(handoff.sourceAgent, 'dsh');
  assert.match(handoff.transcript, /Implemented auth middleware/);
  assert.match(handoff.transcript, /Read · src\/app\.ts/);

  // 3. Invalid & nonexistent reference IDs fail cleanly
  const badId = await apiPost('sessions', { project: null, agent: 'dsh', referenceSessionId: 'not-a-uuid' });
  assert.equal(badId.status, 400);
  const missingId = await apiPost('sessions', { project: null, agent: 'dsh', referenceSessionId: randomUUID() });
  assert.equal(missingId.status, 404);

  // 4. Create reviewer session referencing source.id
  const revRes = await apiPost('sessions', { project: null, agent: 'dsh', referenceSessionId: source.id });
  assert.equal(revRes.status, 201);
  const reviewer = await revRes.json();
  assert.equal(reviewer.reference?.id, source.id);
  assert.ok(reviewer.reference?.handoffPath?.endsWith('.md'));

  // 5. Handoff transcript file is readable via /api/sessions/:id/file
  const fileRes = await apiGet(`sessions/${reviewer.id}/file?` + new URLSearchParams({ path: reviewer.reference.handoffPath }));
  assert.equal(fileRes.status, 200);
  const fileDoc = await fileRes.json();
  assert.match(fileDoc.content, new RegExp(source.id));
  assert.match(fileDoc.content, /Implemented auth middleware/);

  // 6. Send Turn 1 and Turn 2 on reviewer session
  const revTurn1 = await sendAndWait(reviewer.id, 'Please review the auth middleware.');
  assert.equal(revTurn1.session.reference?.id, source.id);
  const userMsg1 = revTurn1.messages.find(m => m.role === 'user');
  assert.equal(userMsg1.text, 'Please review the auth middleware.');

  await sendAndWait(reviewer.id, 'Any edge cases left?');

  const prompts = (await readFile(promptLog, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(prompts.length, 3);
  // Turn 1 of reviewer received injected <referenced_session> block
  assert.match(prompts[1].prompt, /<referenced_session>/);
  assert.match(prompts[1].prompt, new RegExp('Source Session ID: ' + source.id));
  assert.match(prompts[1].prompt, /Implemented auth middleware/);
  assert.match(prompts[1].prompt, /Please review the auth middleware\./);
  // Turn 2 of reviewer did NOT re-inject <referenced_session>
  assert.equal(prompts[2].prompt, 'Any edge cases left?');

  // 7. Cross-machine handoff payload via referenceHandoff
  const crossRes = await apiPost('sessions', { project: null, agent: 'dsh', referenceHandoff: handoff });
  assert.equal(crossRes.status, 201);
  const cross = await crossRes.json();
  assert.equal(cross.reference?.id, source.id);
});
