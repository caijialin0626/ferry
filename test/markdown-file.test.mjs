import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { hasMarkdownReference, readMarkdownFile } from '../src/attachments.mjs';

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

test('hasMarkdownReference matches file:// links, relative/absolute links, and inline code', () => {
  const target = '/tmp/plans/auto-release-tech-design.md';
  assert.equal(hasMarkdownReference(`详见 [auto-release-tech-design.md](file://${target})`, target), true);
  assert.equal(hasMarkdownReference(`详见 [design](file://${target}#L23-L40)`, target), true);
  assert.equal(hasMarkdownReference(`详见 [design](${target})`, target), true);
  assert.equal(hasMarkdownReference(`详见 \`${target}:23\``, target), true);
  assert.equal(hasMarkdownReference('详见 [other](/tmp/plans/other.md)', target), false);
});

test('readMarkdownFile reads UTF-8 markdown including empty files and rejects binary files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ferry-md-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const valid = join(dir, 'doc.md');
  await writeFile(valid, '# 标题\n\n正文内容\n');
  const doc = await readMarkdownFile(valid);
  assert.equal(doc?.content, '# 标题\n\n正文内容\n');
  assert.equal(doc?.size, Buffer.byteLength('# 标题\n\n正文内容\n'));

  const empty = join(dir, 'empty.md');
  await writeFile(empty, '');
  const emptyDoc = await readMarkdownFile(empty);
  assert.equal(emptyDoc?.content, '');
  assert.equal(emptyDoc?.size, 0);

  const binary = join(dir, 'bin.md');
  await writeFile(binary, Buffer.from([0x23, 0x00, 0x41]));
  assert.equal(await readMarkdownFile(binary), undefined);
});

test('GET /api/sessions/:id/file serves project and linked Markdown files while enforcing isolation', { timeout: 20000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'ferry-md-e2e-')));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const projectDir = join(dir, 'project');
  const docsDir = join(projectDir, 'docs');
  const outsideDir = join(dir, 'outside');
  await mkdir(docsDir, { recursive: true });
  await mkdir(outsideDir, { recursive: true });

  const projectDoc = join(docsDir, 'fornax-secretary.md');
  await writeFile(projectDoc, '# Fornax Secretary\n\nLine 2\n');
  await writeFile(join(projectDir, 'secret.txt'), 'not markdown');

  const outsideLinked = join(outsideDir, 'auto-release-tech-design.md');
  await writeFile(outsideLinked, '# Tech Design V2\n\nApproved.\n');
  const outsideUnlinked = join(outsideDir, 'private.md');
  await writeFile(outsideUnlinked, '# Private\n');
  await symlink(outsideUnlinked, join(projectDir, 'escape.md'));

  const [hostPort, webPort] = await Promise.all([freePort(), freePort()]);
  const hostToken = randomBytes(24).toString('hex');
  const loginToken = randomBytes(24).toString('hex');
  const hostData = join(dir, 'host-data');
  const webData = join(dir, 'web-data');
  const cli = join(dir, 'fake-codex');
  await writeFile(cli, '#!/usr/bin/env node\nif (process.argv.includes("--version")) console.log("codex-test");\n', { mode: 0o700 });

  startProc(t, 'src/host.mjs', {
    FERRY_HOST_BIND: '127.0.0.1',
    FERRY_HOST_PORT: String(hostPort),
    FERRY_HOST_TOKEN: hostToken,
    FERRY_HOST_DATA: hostData,
    FERRY_CODEX_BIN: cli,
    FERRY_CLAUDE_BIN: join(dir, 'absent-claude'),
    FERRY_AGY_BIN: join(dir, 'absent-agy'),
    FERRY_DSH_BIN: join(dir, 'absent-dsh'),
    FERRY_CODEX_APP_SERVER_SOCKET: join(dir, 'absent.sock'),
  });
  startProc(t, 'src/web.mjs', {
    FERRY_WEB_BIND: '127.0.0.1',
    FERRY_WEB_PORT: String(webPort),
    FERRY_WEB_ORIGIN: `http://127.0.0.1:${webPort}`,
    FERRY_WEB_LOGIN_TOKEN: loginToken,
    FERRY_WEB_DATA: webData,
    FERRY_HOST_URL: `http://127.0.0.1:${hostPort}`,
    FERRY_HOST_TOKEN: hostToken,
  });

  const webBase = `http://127.0.0.1:${webPort}`;
  await waitHttp(`${webBase}/api/auth`);
  await waitHttp(`http://127.0.0.1:${hostPort}/api/machine`);

  const loginRes = await fetch(`${webBase}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webBase },
    body: JSON.stringify({ code: loginToken }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];

  const projRes = await fetch(`${webBase}/api/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webBase, cookie },
    body: JSON.stringify({ path: projectDir }),
  });
  assert.equal(projRes.status, 201);
  const project = await projRes.json();

  const sessRes = await fetch(`${webBase}/api/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: webBase, cookie },
    body: JSON.stringify({ project: project.id, agent: 'codex', title: 'MD Viewer Test' }),
  });
  assert.equal(sessRes.status, 201);
  const session = await sessRes.json();

  // Seed an agent message linking the outside-project Markdown file (simulating artifact/plan links)
  const sqlite = new DatabaseSync(join(hostData, 'sessions.sqlite'));
  sqlite.prepare(
    "INSERT INTO messages (session, id, role, text, created_at, updated_at) VALUES (?, ?, 'agent', ?, ?, ?)"
  ).run(session.id, randomUUID(), `详见：[auto-release-tech-design.md](${pathToFileURL(outsideLinked).href})`, Date.now(), Date.now());
  sqlite.close();

  const fetchFile = path => fetch(
    `${webBase}/api/sessions/${session.id}/file?` + new URLSearchParams({ path }),
    { headers: { cookie } },
  );

  // 1. Relative Markdown file inside project
  const r1 = await fetchFile('docs/fornax-secretary.md');
  assert.equal(r1.status, 200);
  const d1 = await r1.json();
  assert.equal(d1.name, 'fornax-secretary.md');
  assert.equal(d1.relativePath, 'docs/fornax-secretary.md');
  assert.equal(d1.content, '# Fornax Secretary\n\nLine 2\n');

  // 2. file:// URL with line fragment inside project
  const r2 = await fetchFile(pathToFileURL(projectDoc).href + '#L2');
  assert.equal(r2.status, 200);
  const d2 = await r2.json();
  assert.equal(d2.relativePath, 'docs/fornax-secretary.md');

  // 3. Outside-project Markdown file explicitly linked by agent in this session
  const r3 = await fetchFile(outsideLinked);
  assert.equal(r3.status, 200);
  const d3 = await r3.json();
  assert.equal(d3.name, 'auto-release-tech-design.md');
  assert.equal(d3.content, '# Tech Design V2\n\nApproved.\n');

  // 4. Outside-project Markdown file NOT linked -> 404
  const r4 = await fetchFile(outsideUnlinked);
  assert.equal(r4.status, 404);

  // 5. Path traversal -> 404
  const r5 = await fetchFile('../outside/private.md');
  assert.equal(r5.status, 404);

  // 6. Symlink inside project pointing outside -> 404
  const r6 = await fetchFile('escape.md');
  assert.equal(r6.status, 404);

  // 7. Non-Markdown file -> 400
  const r7 = await fetchFile('secret.txt');
  assert.equal(r7.status, 400);

  // 8. Vendored Mermaid asset is served and CSP permits Mermaid inline SVG styles
  const mermaidRes = await fetch(`${webBase}/vendor/mermaid.min.js`);
  assert.equal(mermaidRes.status, 200);
  assert.match(mermaidRes.headers.get('content-type') || '', /text\/javascript/);
  assert.match(mermaidRes.headers.get('content-security-policy') || '', /style-src 'self' 'unsafe-inline'/);
  await mermaidRes.body?.cancel();
});
