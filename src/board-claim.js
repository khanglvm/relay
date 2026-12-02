import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isSameProcess, processIdentity } from './process-identity.js';

export function claimBoard(directory, id) {
  const base = path.join(directory, `${id}.claim`);
  const owner = { ...processIdentity(process.pid), pid: process.pid, nonce: crypto.randomUUID() };
  const contents = JSON.stringify(owner);
  const candidate = `${base}.${owner.nonce}.tmp`;
  fs.writeFileSync(candidate, contents, { flag: 'wx', mode: 0o600 });
  try {
    // link(2) publishes a complete claim exclusively. A successor never unlinks the file another contender read.
    for (let generation = 0; ; generation++) {
      const file = `${base}.${generation}`;
      const next = `${base}.${generation + 1}`;
      if (fs.existsSync(next)) continue;
      try {
        fs.linkSync(candidate, file);
        return claimHandle(file, next, contents);
      } catch (err) {
        if (err.code !== 'EEXIST') throw err;
      }
      const holder = readClaim(file);
      if (!fs.existsSync(next) && holder && !fs.existsSync(`${file}.released`) && isSameProcess(holder)) throw alreadyServing(id, holder.pid);
    }
  } finally {
    fs.unlinkSync(candidate);
  }
}

function readClaim(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT' || err instanceof SyntaxError) return null;
    throw err;
  }
}

function claimHandle(file, next, contents) {
  const released = `${file}.released`;
  const owns = () => !fs.existsSync(next) && !fs.existsSync(released)
    && JSON.stringify(readClaim(file)) === contents && !fs.existsSync(next);
  return {
    owns,
    release() {
      if (owns()) fs.closeSync(fs.openSync(released, 'a', 0o600));
    },
  };
}

export const alreadyServing = (id, pid) => new Error(`board ${id} is already served by process ${pid}.`);
