import { execFileSync } from 'node:child_process';

/** @param {number} pid */
export function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch {
    return null;
  }
  try {
    const output = execFileSync('ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const match = /^(\S+)\s+(.+)$/.exec(output);
    if (!match || match[1].startsWith('Z')) return null;
    return { pid, birth: match[2] };
  } catch (err) {
    if (err.code !== 'ENOENT') return null;
    return { pid, birth: null };
  }
}

/** @param {{ pid: number, birth?: string | null, startedAt?: string } | null} saved */
export function isSameProcess(saved) {
  if (!saved) return false;
  const current = processIdentity(saved.pid);
  if (!current) return false;
  if (saved.birth !== undefined) return saved.birth === current.birth;
  const birthMs = Date.parse(current.birth || '');
  const announcedMs = Date.parse(saved.startedAt || '');
  return !Number.isFinite(birthMs) || !Number.isFinite(announcedMs) || birthMs <= announcedMs;
}
