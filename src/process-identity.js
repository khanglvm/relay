import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const PROCESS_INFO = `
require 'fiddle/import'
module LibProc
  extend Fiddle::Importer
  dlload '/usr/lib/libproc.dylib'
  extern 'int proc_pidinfo(int, int, unsigned long long, void*, int)'
end
# Darwin's PROC_PIDTBSDINFO returns proc_bsdinfo, ending with a microsecond start time.
info = "\\0" * 136
exit 1 unless LibProc.proc_pidinfo(Integer(ARGV[0]), 3, 0, info, info.bytesize) == info.bytesize
exit 1 if info.unpack1('x4L') == 5
puts info.unpack('x120Q2').join('.')
`;

/** @param {number} pid */
function psIdentity(pid) {
  const output = execFileSync('ps', ['-o', 'stat=', '-o', 'lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    env: { ...process.env, LC_ALL: 'C' },
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  const match = /^(\S+)\s+(.+)$/.exec(output);
  return match && !match[1].startsWith('Z') ? match[2] : null;
}

/** @param {number} pid */
export function processIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  try {
    if (process.platform === 'darwin') {
      const birth = execFileSync('/usr/bin/ruby', ['-e', PROCESS_INFO, String(pid)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return { pid, birth: `darwin:${birth}` };
    }
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // comm can contain spaces and parentheses. The fields after it start at field 3.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[0] === 'Z' || !fields[19] ? null : { pid, birth: `linux:${fields[19]}` };
    }
    process.kill(pid, 0);
    const birth = psIdentity(pid);
    return birth ? { pid, birth } : null;
  } catch (err) {
    if (process.platform === 'win32' && err.code === 'ENOENT') return { pid, birth: null };
    return null;
  }
}

/** @param {{ pid: number, birth?: string | null, startedAt?: string } | null} saved */
export function isSameProcess(saved) {
  if (!saved) return false;
  const current = processIdentity(saved.pid);
  if (!current) return false;
  if (saved.birth === current.birth) return true;
  if (saved.birth && /^(darwin|linux):/.test(saved.birth)) return false;
  try {
    // Existing running boards and claims may still carry the ps start date.
    const legacyBirth = psIdentity(saved.pid);
    if (saved.birth !== undefined) return saved.birth === legacyBirth;
    const birthMs = Date.parse(legacyBirth || '');
    const announcedMs = Date.parse(saved.startedAt || '');
    return legacyBirth !== null && (!Number.isFinite(announcedMs) || birthMs <= announcedMs);
  } catch {
    return false;
  }
}
