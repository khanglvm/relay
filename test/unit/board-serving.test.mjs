// A detached board must stay reachable: restartable by a link provider, served by one process, and never mistaken for a dead one.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'rly.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rly-serving-'));
const HOME = path.join(TMP, 'home');
process.env.RLY_HOME = HOME;
const { claimBoard, isAlive, loadRunning, removeRunning, saveRunning } = await import('../../src/store.js');

const started = [];
after(() => {
  for (const id of started) spawnSync(process.execPath, [BIN, 'stop', id], { env: { ...process.env, RLY_HOME: HOME } });
  fs.rmSync(TMP, { recursive: true, force: true });
});

const rly = (args) => spawnSync(process.execPath, [BIN, ...args], { env: { ...process.env, RLY_HOME: HOME, HOME: TMP }, encoding: 'utf8' });

function detachedBoard() {
  const res = rly(['ask', '-q', 'ok?::yesno', '--detach', '--no-open', '--timeout', '60']);
  assert.equal(res.status, 0, res.stderr);
  const info = JSON.parse(res.stdout);
  started.push(info.boardId);
  return info;
}

const commandLine = (pid) => spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout;

test('a detached server names its real port on its command line, so a restart by a link provider binds the same port', () => {
  const info = detachedBoard();
  const { pid, port } = loadRunning(info.boardId);
  assert.ok(port > 0);
  assert.match(commandLine(pid), new RegExp(`--port ${port}\\b`));
});

test('a second server for a board that is already served refuses to start and leaves the first one running', async () => {
  const info = detachedBoard();
  const first = loadRunning(info.boardId);
  const second = spawn(process.execPath, [BIN, '__serve', '--id', info.boardId, '--port', '0', '--no-open'], { env: { ...process.env, RLY_HOME: HOME }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  second.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => second.once('exit', resolve));
  assert.notEqual(code, 0);
  assert.match(stderr, /already served/);
  assert.equal(loadRunning(info.boardId).pid, first.pid);
  assert.ok(isAlive(first.pid));
});

test('stopping the board clears its claim, so it can be served again', () => {
  const info = detachedBoard();
  assert.equal(rly(['stop', info.boardId]).status, 0);
  assert.equal(fs.existsSync(path.join(HOME, 'running', `${info.boardId}.claim`)), false);
  const again = rly(['reopen', info.boardId, '--detach', '--no-open']);
  assert.equal(again.status, 0, again.stderr);
});

test('a claim left by a dead process is taken over, and one held by a live process is not', () => {
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' });
  const deadPid = Number(dead.stdout);
  const claimFile = path.join(HOME, 'running', 'b-claimtest.claim');
  fs.mkdirSync(path.dirname(claimFile), { recursive: true });
  fs.writeFileSync(claimFile, String(deadPid));
  const mine = claimBoard('b-claimtest');
  assert.equal(fs.readFileSync(claimFile, 'utf8'), String(process.pid));
  mine.release();
  assert.equal(fs.existsSync(claimFile), false);
  fs.writeFileSync(claimFile, String(process.ppid));
  assert.throws(() => claimBoard('b-claimtest'), /already served by process/);
  fs.unlinkSync(claimFile);
});

test('a closing server removes only its own running entry', () => {
  saveRunning({ id: 'b-owner', pid: 4242424, port: 1, url: 'u', startedAt: 'now' });
  removeRunning('b-owner', process.pid);
  assert.equal(loadRunning('b-owner')?.pid, 4242424);
  removeRunning('b-owner', 4242424);
  assert.equal(loadRunning('b-owner'), null);
});

test('a killed process its parent has not collected counts as gone', async () => {
  const parent = spawn(process.execPath, ['-e', `
    const { spawn } = require('node:child_process');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    process.stdout.write(String(child.pid) + '\\n');
    child.kill('SIGKILL');
    setTimeout(() => {}, 4000);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  const pid = await new Promise((resolve) => parent.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(isAlive(pid), false);
  parent.kill();
});

test('rescue serves detached and prints the board url instead of holding the shell', () => {
  const info = detachedBoard();
  rly(['stop', info.boardId]);
  const res = rly(['rescue', info.boardId]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.status, 'open');
  assert.equal(out.port, info.port);
});
