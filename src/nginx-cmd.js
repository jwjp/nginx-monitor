import { execFile as execFileCallback } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCallback);

// The contract requires a timeout and does not name a configuration variable.
export const NGINX_TEST_TIMEOUT_MS = 10_000;
const STDERR_LIMIT = 300;

export function parsePid(text) {
  const trimmed = text.trim();
  const pid = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (!Number.isSafeInteger(pid)) return { ok: false, reason: 'pid file does not hold a single pid' };
  return { ok: true, pid };
}

export async function readPidFile(file, readFileImpl = readFile) {
  try {
    const text = await readFileImpl(file, 'utf8');
    return parsePid(text);
  } catch (error) {
    return { ok: false, reason: `pid file cannot be read: ${error?.code ?? 'unknown error'}` };
  }
}

function stderrText(error) {
  if (typeof error?.stderr === 'string') return error.stderr;
  if (Buffer.isBuffer(error?.stderr)) return error.stderr.toString('utf8');
  return '';
}

// Warnings come first in the output, and a few of them would use up the limit
// before the line that explains the failure.
function failureReason(error, timeoutMs) {
  const lines = stderrText(error).trim().split(/\r?\n/);
  const errors = lines.filter((line) => !/\[(warn|notice|info)\]/.test(line));
  const stderr = (errors.length > 0 ? errors : lines).join('\n')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\b(authorization|password|token|secret|api[_-]?key)\b[^\n]*/gi, '[redacted]')
    .slice(0, STDERR_LIMIT);
  if (stderr) return stderr;
  if (error?.killed) return `timeout after ${timeoutMs} ms`;
  // A string code such as ENOENT means that the command never ran.
  return typeof error?.code === 'string' ? error.code : `exit code ${error?.code ?? 'unknown'}`;
}

export async function runNginxTest(bin, {
  timeoutMs = NGINX_TEST_TIMEOUT_MS,
  execFileImpl = execFileAsync,
} = {}) {
  try {
    await execFileImpl(bin, ['-t'], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: failureReason(error, timeoutMs) };
  }
}

export async function workerIds(pid, read = readFile) {
  const children = await read('/proc/' + pid + '/task/' + pid + '/children', 'utf8');
  const ids = children.trim().split(/\s+/).filter((id) => /^\d+$/.test(id));
  const workers = await Promise.all(ids.map(async (id) => {
    try {
      const command = await read('/proc/' + id + '/cmdline', 'utf8');
      return command.startsWith('nginx: worker process') && !command.includes('shutting down') ? id : null;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  }));
  return workers.filter(Boolean).sort();
}
