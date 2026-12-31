import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createContext, runCycle } from '../nginx-monitor.js';
import { lockHistory } from '../src/history.js';
import { loadConfig } from '../src/config.js';
import { loadQueue } from '../src/slack.js';

const child = process.argv[2];
const dir = child || await mkdtemp(path.join(tmpdir(), 'nginx-crash-'));
const file = path.join(dir, 'state');
const config = loadConfig({ STATUS_LOG_FILE: file, PERSIST_SLACK_QUEUE: 'true',
  SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/mock' });
if (child) {
  await lockHistory(file);
  await runCycle(createContext(config, {
    fetchImpl: async (url) => {
      if (url !== config.slackWebhookUrl) return new Response('', { status: 503 });
      process.kill(process.pid, 'SIGKILL');
    },
  }));
} else {
  try {
    const proc = spawn(process.execPath, [process.argv[1], dir], { stdio: 'inherit' });
    const [, signal] = await once(proc, 'exit');
    assert.equal(signal, 'SIGKILL');
    const lock = await lockHistory(file);
    try {
      const pending = await loadQueue(file + '.queue', config);
      assert.equal(Object.values(pending)[0].kind, 'down');
      const posts = [];
      const ctx = createContext(config, { undelivered: pending,
        fetchImpl: async (url, options) => {
          if (url !== config.slackWebhookUrl) {
            return new Response('Active connections: 1\nserver accepts handled requests\n 1 1 1\nReading: 0 Writing: 1 Waiting: 0\n');
          }
          posts.push(options.body);
          return new Response('ok');
        },
      });
      await runCycle(ctx);
      await runCycle(ctx);
      assert.equal(posts.length, 1);
      assert.deepEqual(await loadQueue(file + '.queue', config), {});
    } finally {
      lock?.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
