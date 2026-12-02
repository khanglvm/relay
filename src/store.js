import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { pruneBoards, resolveRetentionDays } from './retention.js';

// All state lives under one dir so multiple boards/instances never collide.
// RLY_HOME override exists for tests and sandboxed agents.
export const HOME = process.env.RLY_HOME || path.join(os.homedir(), '.relay');
export const BOARDS_DIR = path.join(HOME, 'boards');
export const RUNNING_DIR = path.join(HOME, 'running');

export function ensureDirs() {
  fs.mkdirSync(BOARDS_DIR, { recursive: true });
  fs.mkdirSync(RUNNING_DIR, { recursive: true });
}

export function newId() {
  const t = Date.now().toString(36).slice(-5);
  const r = Math.random().toString(36).slice(2, 5);
  return `b-${t}${r}`;
}

/**
 * Writes through a temp file in the same folder and renames it over the target,
 * so a crash mid-write leaves the old file, never half a new one.
 */
function writeFileAtomic(file, data) {
  const temp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, file);
  } catch (err) {
    try { fs.unlinkSync(temp); } catch { /* never written */ }
    throw err;
  }
}

const boardPath = (id) => path.join(BOARDS_DIR, `${id}.json`);
const runningPath = (id) => path.join(RUNNING_DIR, `${id}.json`);
export const artifactDirPath = (id) => path.join(BOARDS_DIR, `${id}.artifacts`);

export function saveBoardArtifact(id, bytes, ext = 'png') {
  ensureDirs();
  if (!/^b-[a-z0-9]+$/i.test(String(id))) throw new Error('invalid board id');
  const cleanExt = /^(?:png|jpe?g|webp)$/i.test(String(ext)) ? String(ext).toLowerCase() : 'png';
  const dir = artifactDirPath(id);
  fs.mkdirSync(dir, { recursive: true });
  const file = `region-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}.${cleanExt}`;
  const target = path.join(dir, file);
  fs.writeFileSync(target, bytes);
  return target;
}

/** The roots a stored board was created under; a board saved before roots existed keeps its authoring folder. */
export function boardFileRoots(record) {
  return Array.isArray(record.fileRoots) ? record.fileRoots : [record.cwd || process.cwd()];
}

/**
 * @param {any} spec a normalized spec
 * @param {{ cwd?: string, fileRoots?: string[], retentionDays?: number | string | boolean }} [options] `fileRoots`: the roots the spec was read under; the live server opens only files inside them. `retentionDays`: how long old boards stay (see `resolveRetentionDays`)
 */
export function createBoard(spec, { cwd = process.cwd(), fileRoots, retentionDays } = {}) {
  // A bad retention setting throws here, before any file is written.
  const days = resolveRetentionDays(retentionDays);
  ensureDirs();
  const record = {
    id: newId(),
    createdAt: new Date().toISOString(),
    title: spec.title,
    // The directory the board was authored in. Relative file paths an agent
    // writes into the spec (markdown links, ~/… paths) resolve against this, so
    // the live server can open them in the user's default app (POST /api/open).
    cwd,
    fileRoots: fileRoots ?? [cwd],
    spec,
    draft: null,
    result: null,
  };
  saveBoard(record);
  pruneOldBoards(days);
  return record;
}

/**
 * Removes boards unchanged for `days`, except those a live server still serves.
 * A failed sweep never blocks the board being created, so errors stay here.
 * @returns {string[]} the ids removed
 */
export function pruneOldBoards(days, { force = false } = {}) {
  try {
    return pruneBoards({
      home: HOME,
      boardsDir: BOARDS_DIR,
      days,
      keep: new Set(listRunning().map((r) => r.id)),
      remove: deleteBoard,
      force,
    });
  } catch {
    return [];
  }
}

export function saveBoard(record) {
  ensureDirs();
  writeFileAtomic(boardPath(record.id), JSON.stringify(record, null, 2));
}

export function loadBoard(id) {
  try {
    return JSON.parse(fs.readFileSync(boardPath(id), 'utf8'));
  } catch {
    return null;
  }
}

// Write the full result to its own file (just the result, not the whole board
// record with its bulky spec). An agent's shell may truncate `rly wait`/`result`
// stdout for a board with many annotations — this file is the complete payload
// it can read with a file tool instead. Returns the path (null on failure).
export function saveResultFile(id, result) {
  try {
    ensureDirs();
    const p = path.join(BOARDS_DIR, `${id}.result.json`);
    writeFileAtomic(p, JSON.stringify(result, null, 2));
    return p;
  } catch {
    return null;
  }
}

export function deleteBoard(id) {
  try {
    fs.unlinkSync(boardPath(id));
    try { fs.unlinkSync(path.join(BOARDS_DIR, `${id}.result.json`)); } catch { /* no sidecar */ }
    try { fs.rmSync(artifactDirPath(id), { recursive: true, force: true }); } catch { /* no artifacts */ }
    return true;
  } catch {
    return false;
  }
}

export function listBoards(limit = 20) {
  ensureDirs();
  const records = [];
  for (const f of fs.readdirSync(BOARDS_DIR)) {
    if (!f.endsWith('.json') || f.endsWith('.result.json')) continue; // skip result sidecars
    try {
      records.push(JSON.parse(fs.readFileSync(path.join(BOARDS_DIR, f), 'utf8')));
    } catch {
      // ignore corrupt entries
    }
  }
  records.sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));
  return limit > 0 ? records.slice(0, limit) : records;
}

export function saveRunning(info) {
  ensureDirs();
  writeFileAtomic(runningPath(info.id), JSON.stringify(info, null, 2));
}

export function loadRunning(id) {
  try {
    return JSON.parse(fs.readFileSync(runningPath(id), 'utf8'));
  } catch {
    return null;
  }
}

// The URL this machine uses to talk to a running board. `url` may be a
// cross-device link (a link provider, a proxy) that only people open.
export function controlUrl(running) {
  return running.localUrl || running.url;
}

/**
 * Drops a board's running entry. With `ownerPid` the entry goes only when that
 * server wrote it, so a server that is closing never erases the entry of
 * another live server of the same board.
 */
export function removeRunning(id, ownerPid) {
  if (ownerPid !== undefined && loadRunning(id)?.pid !== ownerPid) return;
  try {
    fs.unlinkSync(runningPath(id));
  } catch {
    // already gone
  }
}

const claimPath = (id) => path.join(RUNNING_DIR, `${id}.claim`);

/**
 * Takes the right to serve a board, so two servers never run one board: a
 * second one would share its record, and stopping either would cancel it.
 * The claim is an exclusive file naming the server's pid; one left by a dead
 * process is taken over.
 * @returns {{ release: () => void }}
 * @throws {Error} when another live process already serves the board
 */
export function claimBoard(id, pid = process.pid) {
  ensureDirs();
  const file = claimPath(id);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(file, String(pid), { flag: 'wx' });
      return { release: () => releaseClaim(file, pid) };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
      const holder = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
      if (holder === pid) return { release: () => releaseClaim(file, pid) };
      if (isAlive(holder)) throw new Error(`board ${id} is already served by process ${holder}.`);
      try { fs.unlinkSync(file); } catch { /* another starter removed it first */ }
    }
  }
  throw new Error(`board ${id} is being started by another process.`);
}

function releaseClaim(file, pid) {
  try {
    if (Number.parseInt(fs.readFileSync(file, 'utf8'), 10) === pid) fs.unlinkSync(file);
  } catch {
    // already gone
  }
}

// Cross-board UI preferences (e.g. theme). Boards run on random ports, so
// localStorage alone can't persist choices across boards — this file can.
const prefPath = () => path.join(HOME, 'ui-pref.json');

export function loadPref() {
  try {
    return JSON.parse(fs.readFileSync(prefPath(), 'utf8'));
  } catch {
    return {};
  }
}

export function savePref(patch) {
  ensureDirs();
  writeFileAtomic(prefPath(), JSON.stringify({ ...loadPref(), ...patch }, null, 2));
}

/**
 * Whether `pid` is a running process. A zombie (killed, but its parent has not
 * collected it, as with an app Devlink started and killed) still answers a
 * signal, so it is checked by state and counts as gone.
 */
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().startsWith('Z');
  } catch {
    return true; // no ps (Windows) or the process just exited: the signal check stands
  }
}

export function listRunning() {
  ensureDirs();
  const out = [];
  for (const f of fs.readdirSync(RUNNING_DIR)) {
    if (!f.endsWith('.json')) continue;
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(path.join(RUNNING_DIR, f), 'utf8'));
    } catch {
      continue;
    }
    if (info && isAlive(info.pid)) {
      out.push(info);
    } else {
      // stale entry from a killed process
      try {
        fs.unlinkSync(path.join(RUNNING_DIR, f));
      } catch {
        // ignore
      }
    }
  }
  out.sort((a, b) => (a.startedAt || '').localeCompare(b.startedAt || ''));
  return out;
}
