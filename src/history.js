import { randomBytes } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function withSnapshot(history, snapshot, maxHistory) {
  return [snapshot, ...history].slice(0, maxHistory);
}

export async function readHistoryFile(file, readFileImpl = readFile) {
  try {
    const text = await readFileImpl(file, 'utf8');
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

export async function writeHistory(file, snapshot, maxHistory, fs = {
  readFile,
  writeFile,
  rename,
  unlink,
}) {
  let history = [];
  try {
    history = await readHistoryFile(file, fs.readFile);
  } catch (error) {
    if (error.name !== 'SyntaxError') throw error;
    console.error('status history is unreadable');
  }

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
