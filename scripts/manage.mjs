import { readFile, writeFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import dotenv from 'dotenv';
import { loadConfig, validateFetchUrl } from '../src/config.js';

async function setup() {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const url = (await terminal.question('Local status URL [http://127.0.0.1/nginx_status] ')).trim()
      || 'http://127.0.0.1/nginx_status';
    validateFetchUrl(url, { allowRemote: false, label: 'STATUS_URL' });
    const file = (await terminal.question('Absolute Slack webhook secret file path ')).trim();
    if (!/^\/[A-Za-z0-9_./-]+$/.test(file) || /[\s#?]/.test(url)) throw new Error();
    const text = 'STATUS_URL=' + new URL(url).href + '\nSLACK_WEBHOOK_URL_FILE=' + file + '\n';
    loadConfig(dotenv.parse(text));
    await writeFile('.env', text, { flag: 'wx', mode: 0o600 });
    console.log('Created .env. Run npm run doctor.');
  } finally {
    terminal.close();
  }
}

async function migrate() {
  const original = await readFile('.env', 'utf8');
  const existing = dotenv.parse(original);
  const defaults = dotenv.parse(await readFile('.env.example'));
  const lines = Object.entries(defaults).filter(([key]) => !(key in existing))
    .map(([key, value]) => key + '=' + value);
  const text = original + '\n' + lines.join('\n') + '\n';
  loadConfig({ ...dotenv.parse(text), ...process.env });
  await writeFile('.env.migrated', text, { mode: 0o600, flag: 'wx' });
  console.log('Review .env.migrated before replacing .env. Original preserved.');
}

async function updates() {
  const installed = JSON.parse(await readFile('package.json')).version;
  const response = await fetch('https://api.github.com/repos/jwjp/nginx-monitor/releases/latest', {
    redirect: 'error', signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error();
  const latest = (await response.json()).tag_name;
  if (!/^v\d+\.\d+\.\d+$/.test(latest)) throw new Error();
  console.log('Installed', installed, 'latest', latest);
}

try {
  await ({ setup, migrate, updates })[process.argv[2]]();
} catch {
  console.error('Operation failed. Check inputs, permissions and existing output files.');
  process.exitCode = 1;
}
