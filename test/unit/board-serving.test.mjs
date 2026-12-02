import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../../bin/rly.js', import.meta.url));
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rly-serving-'));
const HOME = path.join(TMP, 'home');
const RUNNING = path.join(HOME, 'running');
process.env.RLY_HOME = HOME;
const { createBoard, isAlive, loadBoard, loadRunning, removeRunning, saveRunning } = await import('../../src/store.js');
const { normalizeSpec } = await import('../../src/spec/index.js');

const started = [];
after(() => {
  for (const pid of started) {
    const args = commandLine(pid);
    if (args.includes(BIN) && args.includes('__serve')) process.kill(pid, 'SIGKILL');
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const env = { ...process.env, HOME: TMP, RLY_LINK: 'off', RLY_OPEN: '0', RLY_OPEN_CMD: ':' };
const rly = (args) => spawnSync(process.execPath, [BIN, ...args], { env, encoding: 'utf8', timeout: 5000 });
const commandLine = (pid) => spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout;
const stop = (id) => rly(['stop', id]);

function detachedBoard(args = []) {
  const res = rly(['ask', '-q', 'ok?::yesno', '--detach', '--no-open', '--timeout', '0', ...args]);
  assert.equal(res.status, 0, res.stderr);
  const info = JSON.parse(res.stdout);
  started.push(loadRunning(info.boardId).pid);
  return info;
}

function savedBoard() {
  return createBoard(normalizeSpec({ title: 'Fixture', questions: [{ id: 'ok', type: 'yesno', label: 'OK?' }] }));
}

function start(t, args) {
  const child = spawn(process.execPath, [BIN, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const output = { stdout: '', stderr: '' };
  child.stdout.on('data', (chunk) => { output.stdout += chunk; });
  child.stderr.on('data', (chunk) => { output.stderr += chunk; });
  const done = once(child, 'close');
  t.after(() => child.kill('SIGKILL'));
  return { child, output, done };
}

function serve(t, id, port = 0, args = []) {
  return start(t, ['__serve', '--id', id, '--port', String(port), '--no-open', '--timeout', '0', ...args]);
}

async function until(check) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const result = check();
    if (result) return result;
    await delay(20);
  }
  assert.fail('timed out waiting for fixture');
}

function request(port, url, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: url, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('a detached server names its real port on its command line', () => {
  const info = detachedBoard();
  const { pid, port } = loadRunning(info.boardId);
  assert.ok(port > 0);
  assert.match(commandLine(pid), new RegExp(`--port ${port}\\b`));
});

test('concurrent starters elect one server, including after an interrupted claim', { timeout: 6000 }, async (t) => {
  const { id } = savedBoard();
  fs.writeFileSync(path.join(RUNNING, `${id}.claim`), '');
  fs.writeFileSync(path.join(RUNNING, `${id}.claim.incomplete.tmp`), '{');
  const first = serve(t, id);
  const second = serve(t, id);
  const [[code], loser] = await Promise.race([
    first.done.then((result) => [result, first]),
    second.done.then((result) => [result, second]),
  ]);
  assert.notEqual(code, 0);
  assert.match(loser.output.stderr, /already served/);
  const winner = await until(() => loadRunning(id));
  assert.notEqual(winner.pid, loser.child.pid);
  assert.equal((await request(winner.port, '/api/status')).status, 200);
});

test('stopping the board releases a real claim and reopening a finished board archives its result', async () => {
  const info = detachedBoard();
  const base = `${info.boardId}.claim`;
  assert.ok(fs.readdirSync(RUNNING).some((file) => file.startsWith(base)));
  const stopped = stop(info.boardId);
  assert.equal(stopped.status, 0, stopped.stderr);
  assert.equal(loadRunning(info.boardId), null);
  assert.equal(loadBoard(info.boardId).result.status, 'cancelled');
  const again = rly(['reopen', info.boardId, '--detach', '--no-open', '--timeout', '0']);
  assert.equal(again.status, 0, again.stderr);
  const reopened = loadRunning(info.boardId);
  started.push(reopened.pid);
  assert.equal(reopened.port, info.port);
  assert.equal(loadBoard(info.boardId).result, null);
  assert.equal(loadBoard(info.boardId).pastResults.at(-1).status, 'cancelled');
  assert.equal((await request(reopened.port, '/api/status')).status, 200);
});

test('a dead claim is recovered and an existing server is not replaced', { timeout: 7000 }, async (t) => {
  const { id } = savedBoard();
  const first = serve(t, id);
  await until(() => loadRunning(id));
  first.child.kill('SIGKILL');
  await first.done;
  const replacement = serve(t, id);
  await until(() => loadRunning(id)?.pid === replacement.child.pid);
  const duplicate = serve(t, id);
  assert.notEqual((await duplicate.done)[0], 0);
  assert.match(duplicate.output.stderr, /already served/);
  assert.equal(loadRunning(id).pid, replacement.child.pid);
});

test('a closing server removes only its own running entry', () => {
  saveRunning({ id: 'b-owner', pid: 4242424, port: 1, url: 'u', startedAt: 'now' });
  removeRunning('b-owner', process.pid);
  assert.equal(loadRunning('b-owner')?.pid, 4242424);
  removeRunning('b-owner', 4242424);
  assert.equal(loadRunning('b-owner'), null);
});

test('an unreaped zombie counts as gone', { skip: process.platform === 'win32' }, async (t) => {
  const parent = spawn(process.execPath, ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stdout.write(String(child.pid) + '\\n');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => {
    parent.kill('SIGCONT');
    parent.kill('SIGTERM');
  });
  const [pidText] = await once(parent.stdout, 'data');
  const pid = Number(pidText);
  parent.kill('SIGSTOP');
  process.kill(pid, 'SIGKILL');
  await until(() => spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).stdout.trim().startsWith('Z'));
  assert.equal(isAlive(pid), false);
});

test('rescue prints immediately by default and waits for submit with --wait', { timeout: 10000 }, async (t) => {
  const info = detachedBoard();
  assert.equal(stop(info.boardId).status, 0);
  const res = rly(['rescue', info.boardId, '--timeout', '0']);
  if (loadRunning(info.boardId)) started.push(loadRunning(info.boardId).pid);
  assert.equal(res.status, 0, res.error?.message || res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, 'open');
  assert.equal(out.port, info.port);
  assert.equal(stop(info.boardId).status, 0);
  const { child, output, done } = start(t, ['rescue', info.boardId, '--wait', '--timeout', '0']);
  const blocked = await until(() => loadRunning(info.boardId));
  assert.equal(blocked.pid, child.pid);
  assert.equal(output.stdout, '');
  assert.equal((await request(info.port, '/api/submit', { method: 'POST', body: '{}' })).status, 200);
  assert.equal((await done)[0], 0, output.stderr);
  assert.equal(JSON.parse(output.stdout).status, 'submitted');
});

test('a server that lost its claim cannot cancel or overwrite the board', async (t) => {
  const { id } = savedBoard();
  const old = serve(t, id);
  await until(() => loadRunning(id));
  fs.writeFileSync(path.join(RUNNING, `${id}.claim.1`), JSON.stringify({ pid: process.pid }));
  old.child.kill('SIGINT');
  await old.done;
  assert.equal(loadBoard(id).result, null);
});

test('a reused PID does not count as a running board', async () => {
  const { id } = savedBoard();
  saveRunning({ id, pid: process.pid, birth: 'different process', port: 1, url: 'u', startedAt: '2000-01-01T00:00:00Z' });
  const res = rly(['reopen', id, '--detach', '--no-open', '--timeout', '0']);
  assert.equal(res.status, 0, res.stderr);
  const info = loadRunning(id);
  assert.notEqual(info.pid, process.pid);
  started.push(info.pid);
  assert.equal((await request(info.port, '/api/status')).status, 200);
});

test('a restart keeps the published URL and original collaborator token', async (t) => {
  const base = 'https://relay.example.test:{port}';
  const info = detachedBoard(['--public-url', base]);
  const old = loadRunning(info.boardId);
  process.kill(old.pid, 'SIGKILL');
  await until(() => !isAlive(old.pid));
  const restarted = serve(t, info.boardId, info.port, ['--link', base]);
  const running = await until(() => loadRunning(info.boardId)?.pid === restarted.child.pid && loadRunning(info.boardId));
  assert.equal(running.url, info.url);
  const original = new URL(info.url);
  const page = await request(info.port, original.pathname + original.search, { headers: { 'x-forwarded-host': original.host } });
  assert.match(page.body, /"role":"collab"/);
});

test('a detached server outlives the shell that launched it', async () => {
  const shell = spawnSync('/bin/sh', ['-c', '"$@"', 'relay-fixture', process.execPath, BIN, 'ask', '-q', 'ok?::yesno', '--detach', '--no-open', '--timeout', '0'], {
    env, encoding: 'utf8', timeout: 5000,
  });
  assert.equal(shell.status, 0, shell.stderr);
  const info = JSON.parse(shell.stdout);
  started.push(loadRunning(info.boardId).pid);
  assert.equal((await request(info.port, '/api/status')).status, 200);
});

test('an iframe or cross-origin no-cors request cannot submit a local board', async () => {
  const info = detachedBoard();
  const page = await request(info.port, '/', { headers: { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'cross-site' } });
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  const submit = await request(info.port, '/api/submit', {
    method: 'POST',
    headers: { 'content-type': 'text/plain', origin: 'https://other.example.test', 'sec-fetch-mode': 'no-cors', 'sec-fetch-site': 'cross-site' },
    body: '{}',
  });
  assert.equal(submit.status, 403);
  assert.equal(loadBoard(info.boardId).result, null);
});

test('a malformed request target does not kill the server', async () => {
  const info = detachedBoard();
  assert.equal((await request(info.port, 'http://[')).status, 400);
  assert.equal((await request(info.port, '/api/status')).status, 200);
});

test('a closed result-hook pipe does not kill a board on soft timeout', async () => {
  const info = detachedBoard(['--timeout', '1', '--on-result', 'exit 0']);
  assert.equal((await request(info.port, '/api/draft', {
    method: 'POST',
    body: JSON.stringify({ comment: 'a'.repeat(512 * 1024) }),
  })).status, 200);
  await until(() => loadBoard(info.boardId).result?.status === 'timeout');
  await delay(200);
  const status = await request(info.port, '/api/status');
  assert.equal(status.status, 200);
  assert.equal(JSON.parse(status.body).softTimedOut, true);
});

test('closed stderr does not kill a foreground board before it can save a result', async (t) => {
  const { child, output, done } = start(t, ['ask', '-q', 'ok?::yesno', '--no-open', '--timeout', '0']);
  child.stderr.destroy();
  const info = await until(() => {
    if (!fs.existsSync(RUNNING)) return null;
    return fs.readdirSync(RUNNING).filter((name) => name.endsWith('.json'))
      .map((name) => JSON.parse(fs.readFileSync(path.join(RUNNING, name), 'utf8')))
      .find((running) => running.pid === child.pid);
  });
  assert.equal((await request(info.port, '/api/submit', { method: 'POST', body: '{}' })).status, 200);
  assert.equal((await done)[0], 0);
  assert.equal(JSON.parse(output.stdout).status, 'submitted');
});
