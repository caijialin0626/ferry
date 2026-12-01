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
import { parseDshConfig } from '../src/agents.mjs';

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

test('parseDshConfig extracts default model and custom pi-ai provider models', () => {
  const sample = `# == @deepseek-ai/dsh-base
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: volcengine-agent-plan
    model: deepseek-v4-pro
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      volcengine-agent-plan:
        displayName: Volcengine Agent Plan
        api: openai-completions
        baseURL: https://ark.cn-beijing.volces.com/api/plan/v3
        models:
          - id: deepseek-v4-pro
            name: DeepSeek V4 Pro
            contextWindow: 1048576
            reasoningEfforts:
              off:
              high: high
              max: max
          - id: doubao-seed-2.1-pro
            name: 'Doubao Seed 2.1 Pro'
            contextWindow: 1048576
`;
  const parsed = parseDshConfig(sample);
  assert.equal(parsed.defaultProvider, 'volcengine-agent-plan');
  assert.equal(parsed.defaultModel, 'deepseek-v4-pro');
  assert.equal(parsed.providers.length, 1);
  assert.equal(parsed.providers[0].id, 'volcengine-agent-plan');
  assert.deepEqual(parsed.providers[0].models, [
    { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', efforts: ['high', 'max'] },
    { id: 'doubao-seed-2.1-pro', name: 'Doubao Seed 2.1 Pro', efforts: [] },
  ]);
});

test('dsh adapter discovers models, streams tool calls and replies, switches models via --patch, and resumes sessions', { timeout: 20000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ferry-dsh-test-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const recordFile = join(dir, 'invocations.jsonl');
  const fakeDsh = join(dir, 'fake-dsh');
  await writeFile(fakeDsh, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('0.2.2-test');
  process.exit(0);
}
if (args.includes('--dump-config')) {
  console.log(\`- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: volcengine-agent-plan
    model: deepseek-v4-pro
- id: llm-pi-ai
  name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      volcengine-agent-plan:
        displayName: Volcengine Agent Plan
        models:
          - id: deepseek-v4-pro
            name: DeepSeek V4 Pro
          - id: doubao-seed-2.1-pro
            name: Doubao Seed 2.1 Pro
\`);
  process.exit(0);
}
const prompt = fs.readFileSync(0, 'utf8');
const patchIdx = args.indexOf('--patch');
const patchText = patchIdx >= 0 ? fs.readFileSync(args[patchIdx + 1], 'utf8') : '';
const sessIdx = args.indexOf('--session-id');
const resumed = sessIdx >= 0 ? args[sessIdx + 1] : '';
const sid = resumed || 'session-dsh-12345';
fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ args, prompt, patchText, resumed }) + '\\n');
console.log(JSON.stringify({ type: 'session', sessionId: sid, cwd: process.cwd() }));
console.log(JSON.stringify({ type: 'tool_call', callId: 'c1', tool: 'read', input: { file_path: 'README.md' } }));
const reply = resumed ? 'Resumed reply: ' + prompt : 'First reply: ' + prompt;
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

  const overview = await (await fetch(`${webBase}/api/overview`, { headers: { cookie } })).json();
  const dshAgent = overview.agents.find(a => a.id === 'dsh');
  assert.equal(dshAgent?.available, true);
  assert.equal(dshAgent?.name, 'DeepSeek Harness');
  assert.equal(dshAgent?.videoInput, false);

  const options = await (await fetch(`${webBase}/api/agents/dsh/options`, { headers: { cookie } })).json();
  assert.deepEqual(options.models.map(m => m.id), [
    '',
    'volcengine-agent-plan/deepseek-v4-pro',
    'volcengine-agent-plan/doubao-seed-2.1-pro',
  ]);
  assert.equal(options.models[0].name, 'Default · DeepSeek V4 Pro');
  assert.equal(options.models[0].imageInput, false);

  const sessRes = await fetch(`${webBase}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webBase, cookie },
    body: JSON.stringify({ project: null, agent: 'dsh' }),
  });
  assert.equal(sessRes.status, 201);
  const session = await sessRes.json();

  async function sendAndWait(text, model) {
    const res = await fetch(`${webBase}/api/sessions/${session.id}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: webBase, cookie },
      body: JSON.stringify({ id: randomUUID(), text, model }),
    });
    assert.equal(res.status, 202);
    for (let i = 0; i < 60; i++) {
      await delay(100);
      const detail = await (await fetch(`${webBase}/api/sessions/${session.id}`, { headers: { cookie } })).json();
      if (detail.session.state === 'idle') return detail;
    }
    throw new Error('Timed out waiting for dsh turn to complete');
  }

  const turn1 = await sendAndWait('hello dsh', 'volcengine-agent-plan/doubao-seed-2.1-pro');
  assert.equal(turn1.session.native_id, 'session-dsh-12345');
  assert.ok(turn1.messages.some(m => m.role === 'tool' && m.text === 'Read · README.md'));
  assert.ok(turn1.messages.some(m => m.role === 'agent' && m.text.includes('First reply: hello dsh')));

  const turn2 = await sendAndWait('follow up', 'volcengine-agent-plan/deepseek-v4-pro');
  assert.ok(turn2.messages.some(m => m.role === 'agent' && m.text.includes('Resumed reply: follow up')));

  const invocations = (await readFile(recordFile, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  assert.equal(invocations.length, 2);
  assert.match(invocations[0].patchText, /provider: "volcengine-agent-plan"/);
  assert.match(invocations[0].patchText, /model: "doubao-seed-2.1-pro"/);
  assert.equal(invocations[0].resumed, '');
  assert.equal(invocations[1].resumed, 'session-dsh-12345');
  assert.match(invocations[1].patchText, /model: "deepseek-v4-pro"/);
});
