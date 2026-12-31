import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { hostname } from 'node:os';
import { displayUrl } from './net.js';
import cron from 'node-cron';
import { parseAcceptedStatuses } from './probe.js';

export const MAX_STATUS_URLS = 8;

export const DEFAULTS = {
  statusUrl: 'http://127.0.0.1/nginx_status',
  allowRemoteStatus: false,
  statusTimeoutMs: 5000,
  cronSchedule: '* * * * *',
  cronTimezone: 'UTC',
  activeConnectionsThreshold: 0,
  waitingConnectionsThreshold: 0,
  droppedConnectionsMin: 1,
  requestStallEnabled: false,
  requestStallWindows: 5,
  readingConnectionsThreshold: 0,
  writingConnectionsThreshold: 0,
  skippedCyclesMin: 1,
  alertAfterSamples: 1,
  recoverAfterSamples: 3,
  probeTimeoutMs: 5000,
  allowRemoteProbe: false,
  probeAcceptedStatuses: '200-399',
  probeSlowMs: 0,
  certWarnDays: 0,
  requestRateMax: 0,
  requestRateMin: 0,
  nginxTestEnabled: false,
  nginxBin: 'nginx',
  throttleDurationMs: 900000,
  slackTimeoutMs: 10000,
  runOnce: false,
  webEnabled: true,
  host: '127.0.0.1',
  port: 3032,
  statusLogFile: './status-history.json',
  maxHistory: 1440,
};

export class ConfigError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfigError';
  }
}

function readRaw(env, name) {
  if (!Object.prototype.hasOwnProperty.call(env, name)) return undefined;
  const value = env[name];
  if (value === undefined || value === null) return undefined;
  return String(value).trim();
}

function readString(env, name, fallback) {
  const value = readRaw(env, name);
  if (value === undefined || value === '') return fallback;
  return value;
}

const TRUE_WORDS = ['1', 'true', 'yes', 'on'];
const FALSE_WORDS = ['0', 'false', 'no', 'off'];

// A mistyped threshold silently falls back to 0, which turns the alert off, so
// every replaced value is reported at startup. The value itself is not logged.
function replaced(warnings, name, used) {
  warnings.push(`${name} is not a valid value; using ${used}`);
  return used;
}

function readBoolean(env, name, fallback, warnings) {
  const value = readRaw(env, name);
  if (value === undefined || value === '') return fallback;
  const word = value.toLowerCase();
  if (TRUE_WORDS.includes(word)) return true;
  return FALSE_WORDS.includes(word) ? false : replaced(warnings, name, false);
}

function readNumber(env, name, fallback, warnings, accepts = () => true) {
  const value = readRaw(env, name);
  if (value === undefined || value === '') return fallback;
  const number = /^\d+(\.\d+)?$/.test(value) ? Number(value) : NaN;
  return Number.isFinite(number) && accepts(number) ? number : replaced(warnings, name, fallback);
}

function readCount(env, name, fallback, warnings) {
  return readNumber(env, name, fallback, warnings, (value) => Number.isInteger(value) && value >= 1);
}

function readPort(env, fallback, warnings) {
  return readNumber(env, 'PORT', fallback, warnings, (value) => Number.isInteger(value) && value <= 65535);
}

// setTimeout treats 0 as immediate and anything above 2^31-1 as 1 ms, and
// either one would turn every check into a timeout.
export const MAX_TIMEOUT_MS = 2_147_483_647;

function readTimeout(env, name, fallback, warnings) {
  return readNumber(env, name, fallback, warnings, (value) => value > 0 && value <= MAX_TIMEOUT_MS);
}

// Compare URLs the way fetch sees them, so `:80`, host case, or a missing
// path does not poll the same page twice.
function normalizeUrl(value) {
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
}

export function isLoopbackHost(host) {
  const normalized = String(host).replace(/^\[|\]$/g, '').toLowerCase();
  return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1';
}

export function isSlackWebhook(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:'
      && url.hostname === 'hooks.slack.com'
      && url.pathname.startsWith('/services/')
      && url.username === ''
      && url.password === '';
  } catch {
    return false;
  }
}

export function validateFetchUrl(value, { allowRemote, label }) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${label} is not a valid URL.`);
  }
  if (url.username !== '' || url.password !== '') {
    throw new ConfigError(`${label} must not include a username or password.`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ConfigError(`${label} must use http or https.`);
  }
  if (!isLoopbackHost(url.hostname) && !allowRemote) {
    throw new ConfigError(`${label} host must be loopback unless the allow flag is set.`);
  }
  return value;
}

function readStatusUrls(env) {
  const primary = readString(env, 'STATUS_URL', DEFAULTS.statusUrl);
  const extras = readString(env, 'STATUS_URLS', '');
  const items = [primary, ...extras.split(',')];
  const urls = [];
  for (const item of items) {
    const raw = item.trim();
    if (raw === '') continue;
    const url = normalizeUrl(raw);
    if (urls.includes(url)) continue;
    urls.push(url);
  }
  if (urls.length === 0) {
    throw new ConfigError('STATUS_URL is required.');
  }
  if (urls.length > MAX_STATUS_URLS) {
    throw new ConfigError(`At most ${MAX_STATUS_URLS} status URLs are allowed.`);
  }
  return urls;
}

function counterHost(value) {
  const { hostname: name } = new URL(value);
  return isLoopbackHost(name) ? 'loopback' : name;
}

// Status URLs on one origin read one request counter. Another origin is assumed
// to be another NGINX, because polling one NGINX twice has no use.
// A probe often uses another port or scheme of the same NGINX, where the same
// counter moves. Missing that request would make every sample look busy, so the
// probe counts for its own origin, or else for every status URL on its host.
export function ownRequestCounts(statusUrls, probeUrl) {
  const origin = (value) => new URL(value).origin;
  const probes = [].concat(probeUrl ?? []);
  const keys = probes.map((probe) => {
    const probeHasStatusUrl = statusUrls.some((url) => origin(url) === origin(probe));
    const key = probeHasStatusUrl ? origin : counterHost;
    return (url) => key(url) === key(probe);
  });
  return Object.fromEntries(statusUrls.map((url) => {
    const polls = statusUrls.filter((other) => origin(other) === origin(url)).length;
    const matches = keys.filter((matchesUrl) => matchesUrl(url)).length;
    return [url, polls + matches];
  }));
}

// Five fields only: node-cron also accepts a seconds field, which would
// let a schedule poll NGINX more than once a minute.
function assertSchedule(name, value) {
  let ok = false;
  try {
    ok = value.split(/\s+/).length === 5 && cron.validate(value) === true;
  } catch {
    ok = false;
  }
  if (!ok) throw new ConfigError(`${name} is invalid`);
}

// The value is sent as a header and as the TLS server name.
function readProbeHost(env) {
  const value = readString(env, 'PROBE_HOST', null);
  if (value !== null && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/i.test(value)) {
    throw new ConfigError('PROBE_HOST must be a host name with an optional port.');
  }
  return value;
}

function assertTimezone(value) {
  try {
    Intl.DateTimeFormat('en-US', { timeZone: value }).format(0);
  } catch {
    throw new ConfigError('CRON_TIMEZONE is not a valid time zone');
  }
}

function normalizeHost(host) {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

function readWindow(env) {
  const value = readString(env, 'MAINTENANCE_WINDOW', null);
  if (!value) return null;
  const times = value.split('-');
  if (times.length !== 2 || times[0] === times[1]
    || !times.every((time) => /^([01]\d|2[0-3]):[0-5]\d$/.test(time))) {
    throw new ConfigError('MAINTENANCE_WINDOW needs distinct HH:MM-HH:MM times.');
  }
  return times;
}

export function inMaintenance(config, at) {
  if (!config.maintenanceWindow) return false;
  const [start, end] = config.maintenanceWindow;
  const time = new Intl.DateTimeFormat('en-GB', {
    timeZone: config.cronTimezone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit',
  }).format(at);
  return start < end ? time >= start && time < end : time >= start || time < end;
}

function readHeartbeat(env) {
  const value = readString(env, 'HEARTBEAT_URL', null);
  if (!value) return null;
  validateFetchUrl(value, { allowRemote: true, label: 'HEARTBEAT_URL' });
  if (new URL(value).protocol !== 'https:') throw new ConfigError('HEARTBEAT_URL requires HTTPS.');
  return value;
}

function secret(env, name) {
  const file = readString(env, name + '_FILE', '');
  if (!file) return readString(env, name, '');
  if (readString(env, name, '')) throw new ConfigError('Choose only one source for ' + name);
  try {
    const value = readFileSync(file, 'utf8').trim();
    if (value && !/[\r\n]/.test(value)) return value;
  } catch {}
  throw new ConfigError(name + '_FILE is unreadable or empty');
}

function readProbeFile(file) {
  if (!file) return [];
  try {
    const { probes } = JSON.parse(readFileSync(file, 'utf8'));
    const allowed = ['url', 'host', 'name', 'expectedStatus', 'expectedBody', 'expectedType',
      'expectedHeader', 'slowMs', 'timeoutMs', 'certWarnDays', 'slo'];
    if (!Array.isArray(probes) || !probes.length || probes.length > 8) throw new Error();
    for (const item of probes) {
      if (typeof item.url !== 'string' || !item.url || Object.keys(item).some((k) => !allowed.includes(k))) throw new Error();
      for (const key of ['name', 'host', 'expectedBody', 'expectedType', 'expectedHeader']) {
        if (key in item && typeof item[key] !== 'string') throw new Error();
      }
      if (item.name && !/^[\p{L}\p{N} ._-]{1,64}$/u.test(item.name)) throw new Error();
      if (item.expectedHeader && !/^[\w-]+:[ \t]*\S[^\r\n]*$/.test(item.expectedHeader)) throw new Error();
      for (const key of ['slowMs', 'certWarnDays', 'timeoutMs', 'slo']) {
        if (key in item && (!Number.isFinite(item[key]) || item[key] < 0)) throw new Error();
      }
      if (item.timeoutMs === 0 || item.timeoutMs > MAX_TIMEOUT_MS || item.slo > 100) throw new Error();
      if ('expectedStatus' in item) item.ranges = parseAcceptedStatuses(item.expectedStatus);
    }
    return probes;
  } catch {
    throw new ConfigError('PROBE_CONFIG_FILE is unreadable or invalid.');
  }
}

function runbook(env, key) {
  const value = readString(env, key, '');
  if (!value) return '';
  validateFetchUrl(value, { allowRemote: true, label: key });
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.search) throw new ConfigError(key + ' requires HTTPS without a query.');
  return url.href;
}

export function loadConfig(env) {
  const warnings = [];
  const slackWebhookUrl = secret(env, 'SLACK_WEBHOOK_URL');
  if (!isSlackWebhook(slackWebhookUrl)) {
    throw new ConfigError('SLACK_WEBHOOK_URL must be an https://hooks.slack.com/services/ URL.');
  }

  const allowRemoteStatus = readBoolean(env, 'ALLOW_REMOTE_STATUS', DEFAULTS.allowRemoteStatus, warnings);
  const statusUrls = readStatusUrls(env);
  for (const url of statusUrls) {
    validateFetchUrl(url, { allowRemote: allowRemoteStatus, label: 'status URL' });
    if (new URL(url).search || new URL(url).hash) throw new ConfigError('Status URLs cannot contain queries or fragments.');
  }

  const cronSchedule = readString(env, 'CRON_SCHEDULE', DEFAULTS.cronSchedule);
  assertSchedule('CRON_SCHEDULE', cronSchedule);
  const summarySchedule = readString(env, 'SUMMARY_SCHEDULE', null);
  if (summarySchedule) assertSchedule('SUMMARY_SCHEDULE', summarySchedule);
  const cronTimezone = readString(env, 'CRON_TIMEZONE', DEFAULTS.cronTimezone);
  assertTimezone(cronTimezone);

  const allowRemoteProbe = readBoolean(env, 'ALLOW_REMOTE_PROBE', DEFAULTS.allowRemoteProbe, warnings);
  const urls = [readString(env, 'PROBE_URL', ''), ...readString(env, 'PROBE_URLS', '').split(',')]
    .map((url) => url.trim()).filter(Boolean);
  const hosts = readString(env, 'PROBE_HOSTS', '').split(',').map((host) => host.trim()).filter(Boolean);
  const custom = readProbeFile(readString(env, 'PROBE_CONFIG_FILE', ''));
  if (custom.length && (urls.length || hosts.length)) throw new ConfigError('Choose probe URLs or PROBE_CONFIG_FILE.');
  urls.push(...custom.map((item) => item.url));
  if (urls.length > 8 || (hosts.length && hosts.length !== urls.length)) {
    throw new ConfigError('Use up to eight probes and one PROBE_HOSTS entry per probe.');
  }
  const fallbackHost = readProbeHost(env);
  const probes = urls.map((url, index) => {
    validateFetchUrl(url, { allowRemote: allowRemoteProbe, label: 'PROBE_URL' });
    const item = custom[index] ?? {};
    const override = item.host ?? hosts[index];
    const host = override === undefined ? fallbackHost : readProbeHost({ PROBE_HOST: override === '-' ? '' : override });
    const target = (item.name ? item.name + ' ' : '') + displayUrl(url) + (override && host ? ' as ' + host : '');
    return { ...item, url, host, target };
  });
  if (new Set(probes.map((probe) => probe.target)).size !== probes.length) {
    throw new ConfigError('Probe targets must be distinct after removing queries and fragments.');
  }
  const probeUrl = probes[0]?.url ?? null;

  const probeSpec = readString(env, 'PROBE_ACCEPTED_STATUSES', DEFAULTS.probeAcceptedStatuses);
  let probeAcceptedStatuses;
  try {
    probeAcceptedStatuses = parseAcceptedStatuses(probeSpec);
  } catch {
    throw new ConfigError('PROBE_ACCEPTED_STATUSES must be a status, a list, or a range.');
  }

  const probeHost = probes[0]?.host ?? null;
  const probeTimeoutMs = readTimeout(env, 'PROBE_TIMEOUT_MS', DEFAULTS.probeTimeoutMs, warnings);
  const probeSlowMs = readNumber(env, 'PROBE_SLOW_MS', DEFAULTS.probeSlowMs, warnings);
  const certWarnDays = readNumber(env, 'CERT_WARN_DAYS', DEFAULTS.certWarnDays, warnings);
  if (probeSlowMs > 0 && probeSlowMs >= probeTimeoutMs) {
    warnings.push('PROBE_SLOW_MS is not below PROBE_TIMEOUT_MS, so it never alerts');
  }
  if (certWarnDays > 0 && !urls.some((url) => new URL(url).protocol === 'https:')) {
    warnings.push('CERT_WARN_DAYS needs an https PROBE_URL, so it never alerts');
  }

  const dnsName = readString(env, 'DNS_NAME', '');
  const dnsIps = readString(env, 'DNS_EXPECTED_IPS', '').split(',').map((v) => v.trim()).filter(Boolean);
  if (Boolean(dnsName) !== Boolean(dnsIps.length) || dnsIps.some((ip) => !isIP(ip))
    || (dnsName && !/^[a-z0-9.-]+$/i.test(dnsName))) throw new ConfigError('Invalid DNS_NAME or DNS_EXPECTED_IPS');
  const capacity = readNumber(env, 'CONNECTION_CAPACITY', 0, warnings);
  const capacityPercent = readNumber(env, 'CAPACITY_WARN_PERCENT', 85, warnings, (n) => n > 0 && n <= 100);
  const expectedHeader = readString(env, 'PROBE_EXPECT_HEADER', '');
  for (const probe of probes) {
    probe.timeoutMs ??= probeTimeoutMs;
    probe.slowMs ??= probeSlowMs;
    probe.certWarnDays ??= certWarnDays;
    probe.ranges ??= probeAcceptedStatuses;
    probe.expectedHeader ??= expectedHeader;
    probe.expectedBody ??= readString(env, 'PROBE_EXPECT_BODY', '');
    probe.expectedType ??= readString(env, 'PROBE_EXPECT_CONTENT_TYPE', '');
  }
  if (expectedHeader && !/^[\w-]+:[ \t]*\S[^\r\n]*$/.test(expectedHeader)) {
    throw new ConfigError('PROBE_EXPECT_HEADER requires Name: value');
  }
  const minWorkers = readNumber(env, 'MIN_WORKERS', 0, warnings, Number.isSafeInteger);
  if (minWorkers && !readString(env, 'NGINX_PID_FILE', '')) throw new ConfigError('MIN_WORKERS needs NGINX_PID_FILE');
  const ownRequestsByUrl = ownRequestCounts(statusUrls, urls);
  const host = normalizeHost(readString(env, 'HOST', DEFAULTS.host));

  return {
    warnings,
    monitorName: readString(env, 'MONITOR_NAME', hostname()),
    slackWebhookUrl,
    statusUrls,
    statusTimeoutMs: readTimeout(env, 'STATUS_TIMEOUT_MS', DEFAULTS.statusTimeoutMs, warnings),
    cronSchedule,
    cronTimezone,
    activeConnectionsThreshold: readNumber(env, 'ACTIVE_CONNECTIONS_THRESHOLD', DEFAULTS.activeConnectionsThreshold, warnings),
    waitingConnectionsThreshold: readNumber(env, 'WAITING_CONNECTIONS_THRESHOLD', DEFAULTS.waitingConnectionsThreshold, warnings),
    droppedConnectionsMin: readNumber(env, 'DROPPED_CONNECTIONS_MIN', DEFAULTS.droppedConnectionsMin, warnings),
    requestStallEnabled: readBoolean(env, 'REQUEST_STALL_ENABLED', DEFAULTS.requestStallEnabled, warnings),
    requestStallWindows: readNumber(env, 'REQUEST_STALL_WINDOWS', DEFAULTS.requestStallWindows, warnings),
    readingConnectionsThreshold: readNumber(env, 'READING_CONNECTIONS_THRESHOLD', DEFAULTS.readingConnectionsThreshold, warnings),
    writingConnectionsThreshold: readNumber(env, 'WRITING_CONNECTIONS_THRESHOLD', DEFAULTS.writingConnectionsThreshold, warnings),
    skippedCyclesMin: readNumber(env, 'SKIPPED_CYCLES_MIN', DEFAULTS.skippedCyclesMin, warnings),
    alertAfterSamples: readCount(env, 'ALERT_AFTER_SAMPLES', DEFAULTS.alertAfterSamples, warnings),
    recoverAfterSamples: readCount(env, 'RECOVER_AFTER_SAMPLES', DEFAULTS.recoverAfterSamples, warnings),
    ownRequestsByUrl,
    runbooks: { general: runbook(env, 'RUNBOOK_URL'), probe: runbook(env, 'RUNBOOK_PROBE_URL'), cert: runbook(env, 'RUNBOOK_CERT_URL') },
    hints: readBoolean(env, 'ALERT_HINTS', false, warnings),
    alertDelayMs: readNumber(env, 'ALERT_AFTER_SECONDS', 0, warnings) * 1000,
    slo: readNumber(env, 'SLO_PERCENT', 0, warnings, (n) => n <= 100),
    gapSeconds: readNumber(env, 'MAX_SAMPLE_GAP_SECONDS', 180, warnings, (n) => n > 0),
    rssLimit: readNumber(env, 'MONITOR_RSS_MB', 0, warnings),
    cpuLimit: readNumber(env, 'MONITOR_CPU_PERCENT', 0, warnings),
    loopLimit: readNumber(env, 'MONITOR_LOOP_DELAY_MS', 0, warnings),
    dnsName, dnsIps, minWorkers, capacity, capacityPercent, expectedHeader,
    expectedBody: readString(env, 'PROBE_EXPECT_BODY', ''),
    expectedType: readString(env, 'PROBE_EXPECT_CONTENT_TYPE', ''),
    trackCert: readBoolean(env, 'TRACK_CERT_CHANGE', false, warnings),
    configWatch: readString(env, 'NGINX_WATCH_FILE', ''),
    rateLimit: readNumber(env, 'STATUS_REQUESTS_PER_MINUTE', 0, warnings, Number.isSafeInteger),
    richSlack: readBoolean(env, 'SLACK_BLOCKS', false, warnings),
    groupAlerts: readBoolean(env, 'GROUP_ALERTS', false, warnings),
    escalateMs: readNumber(env, 'ESCALATE_AFTER_MINUTES', 0, warnings) * 60000,
    daily: readBoolean(env, 'DAILY_REPORTS', false, warnings),
    hourlyFactor: readNumber(env, 'HOURLY_ANOMALY_FACTOR', 0, warnings, (n) => !n || n > 1),
    probes,
    maintenanceWindow: readWindow(env),
    heartbeatUrl: readHeartbeat(env),
    persistQueue: readBoolean(env, 'PERSIST_SLACK_QUEUE', false, warnings),
    anomalyFactor: readNumber(env, 'REQUEST_ANOMALY_FACTOR', 0, warnings, (n) => n === 0 || n > 1),
    anomalyMin: readNumber(env, 'REQUEST_ANOMALY_MIN_RPS', 1, warnings),
    probeUrl,
    probeHost,
    probeTimeoutMs,
    probeSlowMs,
    certWarnDays,
    requestRateMax: readNumber(env, 'REQUEST_RATE_MAX', DEFAULTS.requestRateMax, warnings),
    requestRateMin: readNumber(env, 'REQUEST_RATE_MIN', DEFAULTS.requestRateMin, warnings),
    summarySchedule,
    probeAcceptedStatuses,
    nginxTestEnabled: readBoolean(env, 'NGINX_TEST_ENABLED', DEFAULTS.nginxTestEnabled, warnings),
    nginxBin: readString(env, 'NGINX_BIN', DEFAULTS.nginxBin),
    nginxPidFile: readString(env, 'NGINX_PID_FILE', null),
    throttleDurationMs: readNumber(env, 'THROTTLE_DURATION_MS', DEFAULTS.throttleDurationMs, warnings),
    slackTimeoutMs: readTimeout(env, 'SLACK_TIMEOUT_MS', DEFAULTS.slackTimeoutMs, warnings),
    runOnce: readBoolean(env, 'RUN_ONCE', DEFAULTS.runOnce, warnings),
    webEnabled: readBoolean(env, 'WEB_ENABLED', DEFAULTS.webEnabled, warnings),
    host,
    port: readPort(env, DEFAULTS.port, warnings),
    statusLogFile: readString(env, 'STATUS_LOG_FILE', DEFAULTS.statusLogFile),
    maxHistory: readNumber(env, 'MAX_HISTORY', DEFAULTS.maxHistory, warnings),
    statusToken: secret(env, 'STATUS_TOKEN'),
  };
}
