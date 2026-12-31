import { createServer } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function withSnapshot(history, snapshot, maxHistory) {
  return [snapshot, ...history].slice(0, maxHistory);
}

export function compatible(rows) {
  if (rows.some((row) => row?.schemaVersion != null && row.schemaVersion !== 1)) {
    throw Object.assign(new Error('unsupported state schema, upgrade before writing'), { code: 'ESCHEMA' });
  }
  return rows;
}

export function recoverLegacy(error) {
  if (error.code === 'ESCHEMA') throw error;
  return [];
}

export async function readHistoryFile(file, readFileImpl = readFile) {
  try {
    const text = await readFileImpl(file, 'utf8');
    const parsed = JSON.parse(text);
    return compatible(Array.isArray(parsed) ? parsed : []);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function readSnapshots(file, reader = readFile) {
  try {
    const parsed = JSON.parse(await reader(file, 'utf8'));
    if (!Array.isArray(parsed)) throw new SyntaxError();
    return compatible(parsed);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.name !== 'SyntaxError') throw error;
    if (error.name === 'SyntaxError') console.error('status history is unreadable');
    return readHistoryFile(file + '.bak', reader).catch(recoverLegacy);
  }
}

// Linux releases abstract sockets even when the owner receives SIGKILL.
export async function lockHistory(file) {
  if (process.platform !== 'linux') return null;
  const lock = createServer((socket) => socket.destroy());
  const name = createHash('sha256').update(path.resolve(file)).digest('hex');
  await new Promise((resolve, reject) => {
    lock.once('error', () => reject(new Error('cannot lock history, check for another monitor')));
    lock.listen('\0nginx-monitor-' + name, resolve);
  });
  return lock;
}

export async function writeHistory(file, snapshot, maxHistory, fs = {
  readFile,
  writeFile,
  rename,
  unlink,
}) {
  const history = await readSnapshots(file, fs.readFile);
  if (history.length && maxHistory >= 1) await writePrivateJson(file + '.bak', history.slice(0, maxHistory), fs);

  const next = withSnapshot(history, snapshot, maxHistory);
  await writePrivateJson(file, next, fs);
}

export async function writePrivateJson(file, value, fs = { writeFile, rename, unlink }) {
  const tmp = path.join(
    path.dirname(file),
    `${path.basename(file)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );
  try {
    // The whole file is rewritten every cycle, so it is stored without indentation.
    await fs.writeFile(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' });
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}
