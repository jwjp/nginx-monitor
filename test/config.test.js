import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, inMaintenance, loadConfig, ownRequestCounts, validateFetchUrl } from '../src/config.js';

const WEBHOOK = 'https://hooks.slack.com/services/T/B/X';

function env(overrides = {}) {
  return { SLACK_WEBHOOK_URL: WEBHOOK, ...overrides };
}

test('guards every probe and counts requests from all matching probes', () => {
  const cfg = loadConfig(env({ PROBE_URLS: 'http://localhost/a,https://127.0.0.1/b' }));
  assert.equal(cfg.ownRequestsByUrl[cfg.statusUrls[0]], 3);
  for (const overrides of [
    { PROBE_URLS: 'http://localhost/,https://example.org' },
    { PROBE_URLS: 'https://user@example.org', ALLOW_REMOTE_PROBE: 'true' },
    { PROBE_URLS: 'http://localhost/?a,http://localhost/?b' },
    { PROBE_URLS: Array.from({ length: 9 }, (_, i) => 'http://localhost/' + i).join(',') },
    { PROBE_URLS: 'http://localhost', PROBE_HOSTS: 'a,b' },
    { PROBE_URLS: 'http://localhost', PROBE_HOSTS: 'bad/name' },
    { HEARTBEAT_URL: 'http://example.org' },
    { HEARTBEAT_URL: 'https://user@example.org' },
    { MAINTENANCE_WINDOW: '00:00-24:00' },
    { MAINTENANCE_WINDOW: '00:00-00:00' },
  ]) assert.throws(() => loadConfig(env(overrides)), ConfigError);
});

test('maintenance uses local time with inclusive start and exclusive end', () => {
  const cfg = loadConfig(env({ CRON_TIMEZONE: 'Asia/Seoul', MAINTENANCE_WINDOW: '09:00-10:00' }));
  assert.equal(inMaintenance(cfg, 0), true);
  assert.equal(inMaintenance(cfg, 3600000), false);
  assert.equal(inMaintenance(loadConfig(env()), 0), false);
});

test('accepts loopback status URLs and rejects a public host, userinfo, and a remote probe', () => {
  assert.equal(loadConfig(env({ STATUS_URL: 'http://127.0.0.1/nginx_status' })).statusUrls[0], 'http://127.0.0.1/nginx_status');
  assert.equal(loadConfig(env({ STATUS_URL: 'http://localhost/nginx_status' })).statusUrls[0], 'http://localhost/nginx_status');
  assert.equal(loadConfig(env({ STATUS_URL: 'http://[::1]/nginx_status' })).statusUrls[0], 'http://[::1]/nginx_status');

  assert.throws(
    () => loadConfig(env({ STATUS_URL: 'http://example.com/nginx_status' })),
    ConfigError,
  );
  assert.throws(
    () => validateFetchUrl('http://user:secret@127.0.0.1/nginx_status', { allowRemote: true, label: 'status URL' }),
    (error) => error instanceof ConfigError && !error.message.includes('secret'),
  );
  assert.equal(
    loadConfig(env({
      STATUS_URL: 'https://example.com/nginx_status',
      ALLOW_REMOTE_STATUS: 'true',
    })).statusUrls[0],
    'https://example.com/nginx_status',
  );
  assert.throws(
    () => loadConfig(env({
      PROBE_URL: 'https://example.com/health',
      ALLOW_REMOTE_STATUS: 'true',
    })),
    ConfigError,
  );
  assert.equal(
    loadConfig(env({
      PROBE_URL: 'https://example.com/health',
      ALLOW_REMOTE_PROBE: 'yes',
    })).probeUrl,
    'https://example.com/health',
  );
});

test('parses booleans, numbers, duplicate URLs, and the schedule', () => {
  const config = loadConfig(env({
    WEB_ENABLED: 'YES',
    RUN_ONCE: '0',
    REQUEST_STALL_ENABLED: '',
    PORT: 'nope',
    STATUS_URLS: 'http://127.0.0.1/nginx_status, http://127.0.0.1/other',
    CRON_SCHEDULE: '*/1 8-19 * * 1-5',
    CRON_TIMEZONE: 'America/New_York',
  }));
  assert.equal(config.webEnabled, true);
  assert.equal(config.runOnce, false);
  assert.equal(config.requestStallEnabled, false);
  assert.equal(config.port, 3032);
  assert.deepEqual(config.statusUrls, ['http://127.0.0.1/nginx_status', 'http://127.0.0.1/other']);
  assert.equal(config.cronSchedule, '*/1 8-19 * * 1-5');
  assert.equal(config.cronTimezone, 'America/New_York');
  assert.equal(config.droppedConnectionsMin, 1);
});

test('rejects an invalid webhook, too many URLs, a bad cron expression, and a bad time zone', () => {
  assert.throws(() => loadConfig(env({ SLACK_WEBHOOK_URL: 'http://hooks.slack.com/services/T/B/X' })), ConfigError);
  assert.throws(() => loadConfig(env({ SLACK_WEBHOOK_URL: 'https://example.com/services/T/B/X' })), ConfigError);
  const urls = Array.from({ length: 8 }, (_, index) => `http://127.0.0.1/${index}`).join(',');
  assert.throws(() => loadConfig(env({ STATUS_URLS: urls })), ConfigError);
  assert.throws(() => loadConfig(env({ CRON_SCHEDULE: '* * * *' })), ConfigError);
  assert.throws(() => loadConfig(env({ CRON_SCHEDULE: '* * * * * *' })), ConfigError);
  assert.throws(() => loadConfig(env({ CRON_TIMEZONE: 'Not/AZone' })), ConfigError);
});

test('accepts a finite decimal number and keeps PORT an integer port', () => {
  const config = loadConfig(env({
    THROTTLE_DURATION_MS: '1.5',
    STATUS_TIMEOUT_MS: '-1',
    PORT: '3032.5',
  }));
  assert.equal(config.throttleDurationMs, 1.5);
  assert.equal(config.statusTimeoutMs, 5000);
  assert.equal(config.port, 3032);
  assert.equal(loadConfig(env({ PORT: '70000' })).port, 3032);
  assert.equal(loadConfig(env({ PORT: '8080' })).port, 8080);
});

test('counts the monitor own requests per status origin', () => {
  const same = loadConfig(env({
    STATUS_URLS: 'http://127.0.0.1/a',
    PROBE_URL: 'http://127.0.0.1/health',
  }));
  assert.equal(same.ownRequestsByUrl['http://127.0.0.1/nginx_status'], 3);
  assert.equal(same.ownRequestsByUrl['http://127.0.0.1/a'], 3);

  const split = ownRequestCounts(
    ['http://127.0.0.1/nginx_status', 'http://127.0.0.1:8080/nginx_status'],
    'http://127.0.0.1:8080/health',
  );
  assert.equal(split['http://127.0.0.1/nginx_status'], 1);
  assert.equal(split['http://127.0.0.1:8080/nginx_status'], 2);

  // Another scheme or port is usually the same NGINX and the same counter.
  const status = 'http://127.0.0.1/nginx_status';
  assert.equal(ownRequestCounts([status], 'https://127.0.0.1/health')[status], 2);
  assert.equal(ownRequestCounts([status], 'https://localhost:8443/health')[status], 2);
  assert.equal(ownRequestCounts([status], 'https://example.com/health')[status], 1);
  assert.equal(loadConfig(env()).readingConnectionsThreshold, 0);
  assert.equal(loadConfig(env()).writingConnectionsThreshold, 0);
  assert.equal(loadConfig(env()).skippedCyclesMin, 1);
  assert.equal(loadConfig(env({ SKIPPED_CYCLES_MIN: '0' })).skippedCyclesMin, 0);
});

test('RECOVER_AFTER_SAMPLES is a whole number of at least 1', () => {
  assert.equal(loadConfig(env()).recoverAfterSamples, 3);
  assert.equal(loadConfig(env({ RECOVER_AFTER_SAMPLES: '1' })).recoverAfterSamples, 1);
  assert.equal(loadConfig(env({ RECOVER_AFTER_SAMPLES: '5' })).recoverAfterSamples, 5);
  assert.equal(loadConfig(env({ RECOVER_AFTER_SAMPLES: '0' })).recoverAfterSamples, 3);
  assert.equal(loadConfig(env({ RECOVER_AFTER_SAMPLES: '2.5' })).recoverAfterSamples, 3);
  assert.equal(loadConfig(env({ RECOVER_AFTER_SAMPLES: 'x' })).recoverAfterSamples, 3);
});

test('rejects a six-field cron expression', () => {
  assert.throws(() => loadConfig(env({ CRON_SCHEDULE: '*/10 * * * * *' })), ConfigError);
});

test('deduplicates status URLs the way fetch sees them', () => {
  const config = loadConfig(env({
    STATUS_URL: 'http://127.0.0.1/nginx_status',
    STATUS_URLS: 'http://127.0.0.1:80/nginx_status,http://LOCALHOST/nginx_status,http://localhost/nginx_status',
  }));
  assert.deepEqual(config.statusUrls, ['http://127.0.0.1/nginx_status', 'http://localhost/nginx_status']);
});

test('a zero or overflowing timeout uses the default', () => {
  const config = loadConfig(env({
    STATUS_TIMEOUT_MS: '0',
    PROBE_TIMEOUT_MS: '2147483648',
    SLACK_TIMEOUT_MS: '2500',
  }));
  assert.equal(config.statusTimeoutMs, 5000);
  assert.equal(config.probeTimeoutMs, 5000);
  assert.equal(config.slackTimeoutMs, 2500);
});

test('warns by name about a replaced value and never repeats the value', () => {
  const config = loadConfig(env({
    ACTIVE_CONNECTIONS_THRESHOLD: '2,800',
    RECOVER_AFTER_SAMPLES: '0',
    NGINX_TEST_ENABLED: 'ture',
    WEB_ENABLED: 'off',
    WAITING_CONNECTIONS_THRESHOLD: '',
  }));
  assert.equal(config.activeConnectionsThreshold, 0);
  assert.deepEqual(config.warnings.sort(), [
    'ACTIVE_CONNECTIONS_THRESHOLD is not a valid value; using 0',
    'NGINX_TEST_ENABLED is not a valid value; using false',
    'RECOVER_AFTER_SAMPLES is not a valid value; using 3',
  ]);
  assert.deepEqual(loadConfig(env()).warnings, []);
});

test('MONITOR_NAME defaults to the host name', () => {
  assert.equal(loadConfig(env()).monitorName, hostname());
  assert.equal(loadConfig(env({ MONITOR_NAME: ' web-1 ' })).monitorName, 'web-1');
});

test('validates PROBE_HOST and SUMMARY_SCHEDULE and warns about checks that cannot fire', () => {
  assert.throws(() => loadConfig(env({ PROBE_HOST: 'a\r\nb' })), ConfigError);
  assert.throws(() => loadConfig(env({ PROBE_HOST: 'http://a/' })), ConfigError);
  assert.throws(() => loadConfig(env({ SUMMARY_SCHEDULE: '0 9 * *' })), ConfigError);
  const config = loadConfig(env({
    PROBE_URL: 'http://127.0.0.1/',
    PROBE_HOST: 'www.example.test:8443',
    SUMMARY_SCHEDULE: '0 9 * * *',
    PROBE_SLOW_MS: '5000',
    CERT_WARN_DAYS: '14',
  }));
  assert.equal(config.probeHost, 'www.example.test:8443');
  assert.equal(config.summarySchedule, '0 9 * * *');
  assert.equal(config.warnings.length, 2);
  assert.equal(loadConfig(env()).summarySchedule, null);
});

test('.env never replaces a variable that is already set', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nginx-monitor-env-'));
  try {
    await writeFile(path.join(dir, '.env'), 'CRON_SCHEDULE=* * * * *\n');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../nginx-monitor.js', import.meta.url)), '--config-check'], {
      cwd: dir,
      env: {
        ...process.env,
        DOTENV_OVERRIDE: 'true',
        SLACK_WEBHOOK_URL: WEBHOOK,
        CRON_SCHEDULE: 'from-environment',
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /CRON_SCHEDULE is invalid/);
    assert.doesNotMatch(result.stderr, /from-environment/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
