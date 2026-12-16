import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePid, readPidFile, runNginxTest } from '../src/nginx-cmd.js';

test('reads a single pid and rejects other file contents', async () => {
  assert.deepEqual(parsePid('42\n'), { ok: true, pid: 42 });
  assert.equal(parsePid('42 43').ok, false);
  assert.equal(parsePid('nope').ok, false);

  const dir = await mkdtemp(path.join(tmpdir(), 'nginx-monitor-pid-'));
  const file = path.join(dir, 'nginx.pid');
  try {
    await writeFile(file, '99\n');
    assert.deepEqual(await readPidFile(file), { ok: true, pid: 99 });
    assert.deepEqual(await readPidFile(path.join(dir, 'missing.pid')), { ok: false, reason: 'pid file cannot be read: ENOENT' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runs nginx -t with an argument array and trims stderr on failure', async () => {
  const ok = await runNginxTest('nginx', {
    execFileImpl: async (bin, args) => {
      assert.equal(bin, 'nginx');
      assert.deepEqual(args, ['-t']);
      return { stdout: '', stderr: 'nginx: the configuration file syntax is ok' };
    },
  });
  assert.deepEqual(ok, { ok: true });

  const failed = await runNginxTest('nginx', {
    execFileImpl: async () => {
      const error = new Error('failed');
      error.stderr = `bad directive\n${'x'.repeat(400)}`;
      throw error;
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.reason.length, 300);
  assert.equal(failed.reason.startsWith('bad directive'), true);
});

test('an nginx -t failure names its cause and skips the warnings before it', async () => {
  const reason = async (fields) => {
    const execFileImpl = async () => { throw Object.assign(new Error('failed'), fields); };
    return (await runNginxTest('nginx', { timeoutMs: 50, execFileImpl })).reason;
  };
  const warning = 'nginx: [warn] conflicting server name "a" on 0.0.0.0:80, ignored\n';
  const emerg = 'nginx: [emerg] unknown directive "x" in /etc/nginx/nginx.conf:3';
  assert.equal(await reason({ code: 1, stderr: warning.repeat(9) + emerg }), emerg);
  assert.equal(await reason({ code: 1, stderr: warning }), warning.trim());
  assert.equal(await reason({ killed: true, code: null, stderr: '' }), 'timeout after 50 ms');
  assert.equal(await reason({ code: 1, stderr: '' }), 'exit code 1');
  // The real execFile, so the error has the shape that Node gives it.
  const missing = await runNginxTest('nginx-monitor-no-such-binary');
  assert.deepEqual(missing, { ok: false, reason: 'ENOENT' });
});
