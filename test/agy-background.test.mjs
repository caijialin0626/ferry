import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { adapters } from '../src/agents.mjs';

async function runFakeAgy(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'ferry-agy-bg-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'agy');
  await writeFile(file, `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const send = value => console.log(JSON.stringify({ jsonrpc: '2.0', ...value }));
const lines = createInterface({ input: process.stdin });
if (process.argv.includes('--version')) { console.log('1.5.18'); process.exit(0); }
(async () => {
${body}
})().catch(error => { console.error(error); process.exit(1); });
`);
  await chmod(file, 0o755);
  const emitted = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  await adapters.get('agy').run({
    file,
    cwd: dir,
    prompt: 'start',
    signal: controller.signal,
    saveNative: () => {},
    emit: (type, value) => emitted.push([type, value]),
  });
  return emitted;
}

test('agy reports background task status when replying with an active tool and clears on completion', { timeout: 5000 }, async t => {
  const emitted = await runFakeAgy(t, `
for await (const line of lines) {
  const { id, method } = JSON.parse(line);
  const update = value => send({ method: 'session/update', params: { sessionId: 'bg-1', update: value } });
  if (method === 'initialize') send({ id, result: { agentCapabilities: { promptCapabilities: { image: true } } } });
  else if (method === 'session/new') send({ id, result: { sessionId: 'bg-1' } });
  else if (method === 'session/prompt') {
    update({ sessionUpdate: 'tool_call', toolCallId: 'bg-cmd', status: 'in_progress', title: 'Run E2E', rawInput: { CommandLine: 'npm test', toolSummary: 'Run full E2E suite' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running E2E in background...' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'check-1', status: 'in_progress', title: 'Run manage_task' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'check-1', status: 'completed', title: 'Run manage_task' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\nStill waiting on E2E...' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-cmd', status: 'completed', title: 'Run E2E', rawInput: { CommandLine: 'npm test', toolSummary: 'Run full E2E suite' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '\\nAll done.' } });
    send({ id, result: { stopReason: 'end_turn' } });
    break;
  }
}
`);
  const backgrounds = emitted.filter(([type]) => type === 'background').map(([, value]) => value);
  assert.deepEqual(backgrounds, [
    'Antigravity replied; background task still running: Run full E2E suite',
    '',
    'Antigravity replied; background task still running: Run full E2E suite',
    '',
  ]);
});

test('agy tracks multiple concurrent background tasks and ignores completed sync tools', { timeout: 5000 }, async t => {
  const emitted = await runFakeAgy(t, `
for await (const line of lines) {
  const { id, method } = JSON.parse(line);
  const update = value => send({ method: 'session/update', params: { sessionId: 'bg-2', update: value } });
  if (method === 'initialize') send({ id, result: { agentCapabilities: { promptCapabilities: { image: true } } } });
  else if (method === 'session/new') send({ id, result: { sessionId: 'bg-2' } });
  else if (method === 'session/prompt') {
    // Sync tool finishes before assistant text: should never emit background status.
    update({ sessionUpdate: 'tool_call', toolCallId: 'sync-1', status: 'in_progress', title: 'Check git' });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'sync-1', status: 'completed', title: 'Check git' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Git checked.' } });

    // Two concurrent background tasks remain in_progress across an assistant reply.
    update({ sessionUpdate: 'tool_call', toolCallId: 'bg-a', status: 'in_progress', title: 'Run schedule' });
    update({ sessionUpdate: 'tool_call', toolCallId: 'bg-b', status: 'in_progress', title: 'Build app', rawInput: { CommandLine: 'npm run build', toolSummary: 'Build bundle' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Waiting on timer and build.' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-b', status: 'completed', title: 'Build app', rawInput: { CommandLine: 'npm run build', toolSummary: 'Build bundle' } });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'bg-a', status: 'completed', title: 'Run schedule' });
    send({ id, result: { stopReason: 'end_turn' } });
    break;
  }
}
`);
  const backgrounds = emitted.filter(([type]) => type === 'background').map(([, value]) => value);
  assert.deepEqual(backgrounds, [
    'Antigravity replied; 2 background tasks still running: Build bundle',
    'Antigravity replied; background task still running: Run schedule',
    '',
  ]);
});

test('i18n translates Antigravity background task waiting statuses to Chinese', async () => {
  const origNav = globalThis.navigator;
  const origStorage = globalThis.localStorage;
  try {
    Object.defineProperty(globalThis, 'navigator', { value: { languages: ['zh-CN'], language: 'zh-CN' }, configurable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => 'zh' }, configurable: true });
    const { translateServer } = await import(`../public/i18n.js?test=${Date.now()}`);
    assert.equal(
      translateServer('Antigravity replied; background tasks are still running'),
      'Antigravity 已回复，后台任务仍在运行',
    );
    assert.equal(
      translateServer('Antigravity replied; background task still running: Run schedule'),
      'Antigravity 已回复，后台任务仍在运行：Run schedule',
    );
    assert.equal(
      translateServer('Antigravity replied; 2 background tasks still running: Build bundle'),
      'Antigravity 已回复，2 个后台任务仍在运行：Build bundle',
    );
  } finally {
    if (origNav === undefined) delete globalThis.navigator;
    else Object.defineProperty(globalThis, 'navigator', { value: origNav, configurable: true });
    if (origStorage === undefined) delete globalThis.localStorage;
    else Object.defineProperty(globalThis, 'localStorage', { value: origStorage, configurable: true });
  }
});
