import { createHash } from 'node:crypto';
import { access, readFile, stat } from 'node:fs/promises';
import { constants, realpathSync } from 'node:fs';
import path from 'node:path';
import { changeMute, delayedSettings, diagnostics, readMute, resourceEvents } from './src/operations.js';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import cron from 'node-cron';
import { inMaintenance, isLoopbackHost, loadConfig } from './src/config.js';
import {
  decideCert,
  decideConfigTest,
  decideLag,
  decidePid,
  decideProbe,
  decideSlow,
  decideUrl,
  formatDuration,
  mergeRestarts,
  initialCondition,
  initialPidState,
  initialUrlState,
} from './src/decide.js';
import { lockHistory, readHistoryFile, readSnapshots, recoverLegacy, writeHistory, writePrivateJson } from './src/history.js';
import { extraProbeStates, restoreState } from './src/restore.js';
import { workerIds, readPidFile, runNginxTest } from './src/nginx-cmd.js';
import { dnsMatches, heartbeat } from './src/net.js';
import { fetchProbe } from './src/probe.js';
import {
  alertText,
  decorateAlert,
  describeSlackError,
  formatAlert,
  gateAlert,
  orderDeliveries,
  loadQueue,
  saveQueue,
  queueKey,
  queueUndelivered,
  sendSlack,
} from './src/slack.js';
import { createStatusServer } from './src/status-server.js';
import { fetchAllStatus, fetchStubStatus, recheckDropped } from './src/stub-status.js';
import { addDaily, csvValue, hourlyRates, reportServices, summarize } from './src/summary.js';

export function createContext(config, overrides = {}) {
  return {
    config,
    urlStates: new Map(config.statusUrls.map((url) => [url, initialUrlState()])),
    extraProbes: extraProbeStates(config),
    probe: initialCondition(),
    slow: initialCondition(),
    cert: initialCondition(),
    summaryDue: false,
    configTestOpen: false,
    pidState: initialPidState(),
    checks: new Map(),
    fingerprints: new Map(),
    retryAt: 0,
    stats: new Map(),
    starts: new Map(),
    sent: {},
    undelivered: {},
    openedAt: {},
    running: false,
    cycleStartedAt: null,
    lastCycleFailed: false,
    skippedCycles: 0,
    lagOpen: false,
    now: () => Date.now(),
    fetchImpl: globalThis.fetch,
    ...overrides,
  };
}

// Each kind is also the name of its state in the context.
const PROBE_KINDS = ['probe', 'slow', 'cert'];

function reopen(ctx, event) {
  if (event.scope === 'check') ctx.checks.set(event.kind, event.target);
  if (event.scope === 'url') {
    ctx.urlStates.get(event.url).open[event.kind] = true;
  }
  if (PROBE_KINDS.includes(event.scope)) (ctx.extraProbes.get(event.target) ?? ctx)[event.scope].open = true;
  if (event.scope === 'nginx-test') ctx.configTestOpen = true;
  if (event.scope === 'pid') ctx.pidState.open = true;
  if (event.scope === 'monitor') ctx.lagOpen = true;
}

export function openConditions(ctx) {
  const open = Array.from(ctx.checks, ([kind, target]) => ({ kind, target }));
  const since = (item) => {
    const openedAt = ctx.openedAt[`${item.target}::${item.kind}`];
    return { ...item, since: openedAt === undefined ? null : new Date(openedAt).toISOString() };
  };
  for (const [url, state] of ctx.urlStates) {
    for (const [kind, isOpen] of Object.entries(state.open)) {
      if (isOpen) open.push({ target: url, kind });
    }
  }
  for (const { target } of ctx.config.probes) {
    const state = ctx.extraProbes.get(target) ?? ctx;
    for (const kind of PROBE_KINDS) {
      if (state[kind].open) open.push({ target, kind });
    }
  }
  if (ctx.configTestOpen) open.push({ target: 'nginx', kind: 'config_test' });
  if (ctx.pidState.open) open.push({ target: 'nginx-pid', kind: 'config_test' });
  if (ctx.lagOpen) open.push({ target: 'nginx-monitor', kind: 'lag' });
  return open.map(since);
}

export async function runCycle(ctx) {
  if (ctx.running) {
    ctx.skippedCycles += 1;
    console.log('skipping cycle; previous cycle is still running');
    return;
  }
  if (ctx.reload) {
    try {
      reloadConfig(ctx, ctx.reload());
      console.log('configuration reloaded');
    } catch {
      console.error('reload rejected, keeping existing configuration');
    }
    ctx.reload = null;
  }
  ctx.running = true;
  ctx.cycleStartedAt = ctx.now();
  try {
    await runCycleBody(ctx);
    if (!ctx.config.runOnce && ctx.config.heartbeatUrl && !await heartbeat(ctx.config.heartbeatUrl, ctx.fetchImpl)) {
      console.warn('heartbeat failed');
    }
    ctx.lastCycleFailed = false;
  } catch (error) {
    ctx.lastCycleFailed = true;
    throw error;
  } finally {
    ctx.running = false;
  }
}

// Far longer than every timeout of one cycle added up with the default values.
export const STUCK_CYCLE_MS = 5 * 60_000;

// A cycle that never finishes cannot report itself, because `lag` is sent by
// the next cycle that completes.
export function isHealthy(ctx) {
  if (ctx.running && ctx.now() - ctx.cycleStartedAt > STUCK_CYCLE_MS) return false;
  return !ctx.lastCycleFailed;
}

// Records when each condition opened, so its recovery can say how long it
// lasted. The entry stays until the recovery is delivered.
function trackOpenedAt(ctx, events) {
  for (const event of events) {
    const key = `${event.target}::${event.kind}`;
    if (event.release) {
      delete ctx.openedAt[key];
    } else if (event.recovery) {
      const openedAt = ctx.openedAt[key];
      if (openedAt !== undefined) event.reason += ` (open for ${formatDuration(event.at - openedAt)})`;
    } else if (!event.instant && event.kind !== 'restart' && event.kind !== 'summary') {
      ctx.openedAt[key] ??= event.at;
    }
  }
}

export function observeChange(ctx, events, target, kind, value, maintenance) {
  const key = kind + ':' + target;
  const prior = ctx.fingerprints.get(key);
  ctx.fingerprints.set(key, value);
  if (!maintenance && prior !== undefined && prior !== value) {
    events.push({ scope: 'change', kind, target, instant: true, reason: kind.replaceAll('_', ' ') + ' detected' });
  }
}

async function watchHost(ctx, events, pid, maintenance) {
  const { config } = ctx;
  const check = (kind, target, ok, reason) => {
    if (maintenance) return;
    if (!ok || ctx.checks.has(kind)) {
      events.push({ scope: 'check', kind, target, recovery: ok, reason: ok ? 'check passed' : reason });
    }
    if (ok) ctx.checks.delete(kind);
    else ctx.checks.set(kind, target);
  };
  if (config.dnsName) {
    const ok = await dnsMatches(config.dnsName, config.dnsIps);
    check('dns', 'dns', ok, 'lookup failed or unexpected DNS address');
  }
  if (config.configWatch) {
    try {
      const digest = createHash('sha256').update(await readFile(config.configWatch)).digest('hex');
      observeChange(ctx, events, 'nginx-config', 'file_change', digest, maintenance);
      check('config_read', 'nginx-config', true);
    } catch {
      check('config_read', 'nginx-config', false, 'watched configuration unreadable');
    }
  }
  if (config.minWorkers && pid) {
    try {
      const workers = await workerIds(pid);
      check('workers', 'nginx-workers', workers.length >= config.minWorkers, workers.length + ' workers');
      observeChange(ctx, events, 'nginx-workers', 'worker_change', workers.join(','), maintenance);
      return workers.length;
    } catch {
      check('workers', 'nginx-workers', false, 'worker list unavailable');
    }
  }
  return null;
}

async function runCycleBody(ctx) {
  const at = ctx.now();
  const { config } = ctx;
  const aggregate = (config.daily || config.hourlyFactor || config.slo || config.probes.some((p) => p.slo)) && !config.runOnce;
  const dailyFile = config.statusLogFile + '.daily';
  const days = aggregate ? await readHistoryFile(dailyFile).catch(recoverLegacy) : [];
  if (config.hourlyFactor) config.hourlyRates = hourlyRates(days, at, config.statusUrls);
  const muted = await readMute(config.statusLogFile, at);
  const maintenance = Boolean(muted) || inMaintenance(config, at);
  if (ctx.lastAt != null && at < ctx.lastAt) {
    ctx.sent = {};
    ctx.retryAt = 0;
    for (const state of ctx.urlStates.values()) state.lastGood = null;
    console.warn('clock moved backward, resetting counter baselines');
  }
  ctx.lastAt = at;
  const skipped = ctx.skippedCycles;
  ctx.skippedCycles = 0;
  const lag = decideLag(ctx.lagOpen, skipped, config.skippedCyclesMin);
  if (!maintenance) ctx.lagOpen = lag.open;
  const events = [...lag.events];
  const resources = resourceEvents(ctx, events, maintenance);
  const statuses = [];
  const fetchOptions = { timeoutMs: config.statusTimeoutMs, fetchImpl: ctx.fetchImpl };
  const observations = await fetchAllStatus(config.statusUrls, fetchOptions, { ordered: config.requestStallEnabled });

  for (const observed of observations) {
    const state = ctx.urlStates.get(observed.url);
    const observation = await recheckDropped(
      observed,
      state.lastGood,
      config.droppedConnectionsMin,
      (url) => fetchStubStatus(url, fetchOptions),
    );
    const settings = delayedSettings(state, config, !maintenance && observation.type !== 'ok', at);
    const decided = decideUrl(state, observation, settings, at);
    decided.state.failedSince = state.failedSince;
    if (maintenance) {
      state.lastGood = decided.state.lastGood;
      state.missedCycles = decided.state.missedCycles;
      state.quietSamples = 0;
      state.failStreak = {};
      state.clearStreak = {};
    } else {
      ctx.urlStates.set(observation.url, decided.state);
    }
    statuses.push(decided.record);
    events.push(...decided.events);
  }

  const results = await Promise.all(config.probes.map((probe) => fetchProbe(probe.url, probe)));
  const probes = results.map((result, index) => {
    const { url, host, target } = config.probes[index];
    if (config.trackCert && result.fingerprint) {
      observeChange(ctx, events, target, 'certificate_change', result.fingerprint, maintenance);
    }
    const settings = { ...config, probeUrl: url, probeHost: host, probeTarget: target,
      probeSlowMs: config.probes[index].slowMs, certWarnDays: config.probes[index].certWarnDays };
    const state = ctx.extraProbes.get(target) ?? ctx;
    for (const [kind, decide] of [['probe', decideProbe], ['slow', decideSlow], ['cert', decideCert]]) {
      if (maintenance) {
        state[kind] = { ...initialCondition(), open: state[kind].open };
        continue;
      }
      const limits = kind === 'probe' ? delayedSettings(state[kind], settings, !result.ok, at) : settings;
      const decided = decide(state[kind], result, limits, at);
      if (kind === 'probe') decided.state.failedSince = state[kind].failedSince;
      state[kind] = decided.state;
      events.push(...decided.events);
    }
    return {
      target, ok: result.ok, status: result.status, durationMs: result.durationMs ?? null,
      certExpiresAt: result.certExpiresAt == null ? null : new Date(result.certExpiresAt).toISOString(),
    };
  });

  let configTestOk = null;
  if (config.nginxTestEnabled) {
    const result = await runNginxTest(config.nginxBin, { execFileImpl: ctx.execFileImpl });
    const decided = decideConfigTest(ctx.configTestOpen, result);
    if (!maintenance) ctx.configTestOpen = decided.open;
    configTestOk = result.ok;
    events.push(...decided.events);
  }

  let pidCheckOk = null;
  let masterPid = null;
  if (config.nginxPidFile) {
    const result = await readPidFile(config.nginxPidFile, ctx.readFileImpl);
    const decided = decidePid(ctx.pidState, result);
    ctx.pidState = maintenance ? { ...ctx.pidState, pid: decided.state.pid } : decided.state;
    pidCheckOk = decided.pidCheckOk;
    masterPid = decided.masterPid;
    events.push(...decided.events);
  }

  const workers = await watchHost(ctx, events, masterPid, maintenance);
  if (ctx.wasMuted && !maintenance) {
    events.push({ scope: 'monitor', target: 'nginx-monitor', kind: 'mute_end', instant: true,
      reason: 'Notifications resumed. Status checks passing ' + statuses.filter((s) => s.state === 'ok').length
        + '/' + statuses.length + ', probes passing ' + probes.filter((p) => p.ok).length + '/' + probes.length });
  }
  ctx.wasMuted = Boolean(muted) || (maintenance && ctx.wasMuted);
  if (ctx.summaryDue && !maintenance) {
    ctx.summaryDue = false;
    const history = await readSnapshots(config.statusLogFile, ctx.historyFs?.readFile).catch(() => []);
    events.push({
      scope: 'monitor',
      kind: 'summary',
      target: 'nginx-monitor',
      reason: summarize(history, at),
    });
  }

  const merged = maintenance ? [] : mergeRestarts(events);
  for (const event of merged) event.at ??= at;
  trackOpenedAt(ctx, merged);
  for (const event of merged) {
    const record = statuses.find((item) => item.url === event.target);
    decorateAlert(ctx, event, at, record?.active ?? 0);
    diagnostics(event, config, statuses);
  }
  if (Object.keys(ctx.undelivered).length) ctx.queueDirty = true;
  const ordered = maintenance ? [] : orderDeliveries(merged, ctx.undelivered);
  const persistent = config.persistQueue && !config.runOnce && !maintenance;
  const pending = [];
  let sentCount = 0;
  for (const event of ordered) {
    const late = event.at !== at;
    const gate = late ? { send: true } : gateAlert(ctx.sent, event, at, config.throttleDurationMs);
    if (event.release || event.recovery) ctx.sent = gate.sent;
    if (!gate.send) continue;
    if (!event.recovery) ctx.undelivered = queueUndelivered(ctx.undelivered, event);
    const text = alertText(event, at, config);
    const last = pending.at(-1);
    if (config.groupAlerts && last && last.target === event.target && !event.recovery
      && !last.events[0].recovery && last.text.length + text.length < 2900) {
      last.events.push(event);
      last.text += '\n\n' + text;
    } else pending.push({ events: [event], target: event.target, text });
  }
  const checkpoint = async () => {
    if (persistent) await saveQueue(config.statusLogFile + '.queue', ctx.undelivered);
  };
  // Write ahead of the first network request. Each acknowledgement reduces
  // the replay window to the post in progress.
  if (pending.length || ctx.queueDirty) await checkpoint();
  let unavailable = at < ctx.retryAt;
  for (const batch of pending) {
    if (!unavailable) {
      try {
        await sendSlack(config.slackWebhookUrl, batch.text, {
          timeoutMs: config.slackTimeoutMs, fetchImpl: ctx.fetchImpl, blocks: config.richSlack,
        });
        sentCount++;
      } catch (error) {
        ctx.retryAt = ctx.now() + (error.retryMs ?? 0);
        console.error('slack send failed: ' + describeSlackError(error, config.slackTimeoutMs));
        unavailable = true;
      }
    }
    for (const event of batch.events) {
      const key = event.target + '::' + event.kind;
      if (unavailable) {
        if (event.recovery) reopen(ctx, event);
        continue;
      }
      if (event.recovery) {
        delete ctx.openedAt[key];
        ctx.stats.delete(key);
      } else {
        if (event.at === at) ctx.sent = gateAlert(ctx.sent, event, at, config.throttleDurationMs).sent;
        delete ctx.undelivered[queueKey(event)];
      }
      console.log('alert', event.recovery ? 'recovered' : event.kind, event.target);
    }
    if (!unavailable) await checkpoint();
  }
  ctx.queueDirty = false;
  const undelivered = Object.keys(ctx.undelivered).length;
  const snapshot = {
    schemaVersion: 1,
    resources,
    muted: Boolean(ctx.wasMuted),
    workers,
    timestamp: new Date(at).toISOString(),
    statuses,
    probe: probes[0] ?? null,
    probes,
    maintenance,
    configTestOk,
    pidCheckOk,
    masterPid,
    skippedCycles: skipped,
    undelivered,
    open: openConditions(ctx),
  };
  await writeHistory(config.statusLogFile, snapshot, config.maxHistory, ctx.historyFs);
  if (aggregate) await writePrivateJson(dailyFile, addDaily(days, snapshot, config.gapSeconds));

  if (sentCount > 0) console.log(`sent ${sentCount} slack message(s)`);
}

function logStartup(config) {
  for (const warning of config.warnings) console.warn(`config: ${warning}`);
  console.log(`monitor name ${config.monitorName}`);
  console.log(`schedule ${config.cronSchedule} timezone ${config.cronTimezone}`);
  console.log(`status urls ${config.statusUrls.join(', ')}`);
  console.log('probes', config.probes.length, 'heartbeat', Boolean(config.heartbeatUrl),
    'persistent queue', config.persistQueue, 'maintenance', config.maintenanceWindow?.join('-') ?? 'off',
    'anomaly factor', config.anomalyFactor, 'minimum rps', config.anomalyMin);
  const probe = config.probeUrl ? 'on' : 'off';
  const nginxTest = config.nginxTestEnabled ? 'on' : 'off';
  const pid = config.nginxPidFile ? 'on' : 'off';
  const web = config.webEnabled && !config.runOnce ? 'on' : 'off';
  const limit = (value) => (value > 0 ? value : 'off');
  console.log([
    `thresholds active ${limit(config.activeConnectionsThreshold)}`,
    `waiting ${limit(config.waitingConnectionsThreshold)}`,
    `reading ${limit(config.readingConnectionsThreshold)}`,
    `writing ${limit(config.writingConnectionsThreshold)}`,
    `dropped ${limit(config.droppedConnectionsMin)}`,
    `rate max ${limit(config.requestRateMax)} min ${limit(config.requestRateMin)}`,
    `stall ${config.requestStallEnabled ? limit(config.requestStallWindows) : 'off'}`,
  ].join(' '));
  console.log(`probe ${probe} nginx-t ${nginxTest} pid ${pid} web ${web}`);
  console.log(`probe slow ${limit(config.probeSlowMs)} cert days ${limit(config.certWarnDays)} summary ${config.summarySchedule ?? 'off'}`);
}

async function listenStatusServer(config, ctx) {
  const server = createStatusServer({
    host: config.host,
    token: config.statusToken,
    rateLimit: config.rateLimit,
    readHistory: () => readSnapshots(config.statusLogFile),
    isHealthy: () => isHealthy(ctx),
  });
  await new Promise((resolve, reject) => {
    const onError = (error) => reject(error);
    server.once('error', onError);
    server.listen(config.port, config.host, () => {
      server.off('error', onError);
      resolve();
    });
  }).catch((error) => {
    console.error(`status server failed: ${error.message}`);
    process.exit(1);
  });
  server.on('error', (error) => {
    console.error(`status server failed: ${error.message}`);
    process.exit(1);
  });
  const tokenNote = config.statusToken ? ' token-protected' : '';
  console.log(`status server http://${config.host}:${config.port}/status${tokenNote}`);
  if (!config.statusToken && !isLoopbackHost(config.host)) {
    console.warn(`HOST=${config.host} is not loopback. /status stays closed until STATUS_TOKEN is set.`);
  }
  return server;
}

// A stuck cycle must not hold SIGTERM until systemd sends SIGKILL.
export const SHUTDOWN_WAIT_MS = 30_000;

// Reads the state lazily: a signal can arrive during the first cycle, before
// the cron task exists, and `start` must then not schedule one.
export async function stop(state = {}) {
  const timeoutMs = state.timeoutMs ?? SHUTDOWN_WAIT_MS;
  state.stopping = true;
  state.task?.stop?.();
  state.summaryTask?.stop?.();
  const { ctx } = state;
  if (ctx && ctx.running) {
    const startWait = Date.now();
    while (ctx.running && Date.now() - startWait < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (ctx.running) console.error('shutdown timed out while a cycle was still running');
  }
  ctx?.delay?.disable();
  state.lock?.close();
  const { server } = state;
  if (server && typeof server.close === 'function') {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

export function registerSignalHandlers(state, {
  processObj = process,
  onExit = () => processObj.exit(0),
} = {}) {
  let shuttingDown = false;
  const handler = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`received ${signal}, shutting down`);
    try {
      await stop(state);
    } catch (error) {
      console.error(`shutdown error: ${error.message}`);
    }
    onExit();
  };
  const onSigint = () => handler('SIGINT');
  const onSigterm = () => handler('SIGTERM');
  const onReload = () => { state.ctx.reload = readEnvironment; };
  processObj.on('SIGHUP', onReload);
  processObj.on('SIGINT', onSigint);
  processObj.on('SIGTERM', onSigterm);
  return () => {
    processObj.off('SIGHUP', onReload);
    processObj.off('SIGINT', onSigint);
    processObj.off('SIGTERM', onSigterm);
  };
}

async function restoreContext(ctx) {
  try {
    const history = await readSnapshots(ctx.config.statusLogFile);
    ctx.wasMuted = history[0]?.muted === true;
    const restored = restoreState(history, ctx.config, ctx.now());
    if (!restored) return;
    Object.assign(ctx, restored);
    console.log(`restored state with ${openConditions(ctx).length} open condition(s)`);
  } catch (error) {
    if (error.code === 'ESCHEMA') throw error;
    console.error('status history is unreadable; starting without earlier state');
  }
}

export async function start(env = process.env, signalOptions = {}) {
  let config;
  try {
    config = loadConfig(env);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  const lock = await lockHistory(config.statusLogFile);
  logStartup(config);
  const ctx = createContext(config);
  // RUN_ONCE is a smoke test, so it reports what it sees without earlier state.
  if (!config.runOnce) {
    await restoreContext(ctx);
    if (config.persistQueue) {
      try {
        ctx.undelivered = await loadQueue(config.statusLogFile + '.queue', config);
      } catch (error) {
        if (error.code === 'ESCHEMA') throw error;
        console.error('Slack queue is unreadable');
      }
    }
  }
  let server = null;
  if (!config.runOnce && config.webEnabled) {
    server = await listenStatusServer(config, ctx);
  }

  const state = { server, task: null, ctx, lock };
  const unregister = registerSignalHandlers(state, signalOptions);
  try {
    await runCycle(ctx);
  } catch (error) {
    console.error(`cycle failed: ${error.message}`);
    if (config.runOnce) process.exit(1);
  }
  if (config.runOnce) process.exit(0);
  if (state.stopping) return { ...state, unregister };

  // The next cycle sends the summary, so it shares the queue and the retry.
  if (config.summarySchedule) {
    state.summaryTask = cron.schedule(config.summarySchedule, () => {
      ctx.summaryDue = true;
    }, { timezone: config.cronTimezone });
  }

  // Overlap is handled by runCycle, which counts the tick as skipped for the
  // lag alert. node-cron's noOverlap would drop that tick uncounted if the
  // callback ever returned the cycle promise.
  state.task = cron.schedule(config.cronSchedule, () => {
    runCycle(ctx).catch((error) => {
      console.error(`cycle failed: ${error.message}`);
    });
  }, {
    timezone: config.cronTimezone,
  });

  return { ...state, unregister };
}

// A healthy NGINX sends nothing, so this is the way to check the webhook
// before the first incident. It does not read NGINX or the history file.
export async function testSlack(env = process.env, { fetchImpl, now = Date.now() } = {}) {
  try {
    const config = loadConfig(env);
    const text = formatAlert({
      target: 'nginx-monitor',
      kind: 'test',
      at: now,
      reason: 'the webhook works; alerts from this monitor will arrive here',
    }, now, config.monitorName);
    await sendSlack(config.slackWebhookUrl, text, { timeoutMs: config.slackTimeoutMs, fetchImpl })
      .catch((error) => {
        throw new Error(`slack test failed: ${describeSlackError(error, config.slackTimeoutMs)}`);
      });
    console.log('slack test message sent');
    return true;
  } catch (error) {
    console.error(error.message);
    return false;
  }
}

export function reloadConfig(ctx, env) {
  const next = loadConfig(env);
  if (next.warnings.length) throw new Error('reload requires valid settings');
  for (const key of ['host', 'port', 'webEnabled', 'statusToken', 'statusLogFile', 'runOnce',
    'cronSchedule', 'cronTimezone', 'summarySchedule', 'rateLimit', 'persistQueue', 'slackWebhookUrl']) {
    if (ctx.config[key] !== next[key]) throw new Error('restart required for ' + key);
  }
  const timestamp = new Date(ctx.now()).toISOString();
  const state = restoreState([{ timestamp, open: openConditions(ctx), masterPid: ctx.pidState.pid }], next, ctx.now());
  for (const [url, item] of state.urlStates) {
    const old = ctx.urlStates.get(url);
    if (old) Object.assign(item, { lastGood: old.lastGood, missedCycles: old.missedCycles, rates: old.rates });
  }
  Object.assign(ctx, state, { config: next, sent: {} });
  logStartup(next);
}

function readEnvironment() {
  const env = { ...process.env };
  const result = dotenv.config({ processEnv: env, quiet: true, override: false });
  if (result.error && result.error.code !== 'ENOENT') throw new Error('cannot read configuration');
  return env;
}

export async function command(name, env, args) {
  const config = loadConfig(env);
  const file = config.statusLogFile;
  if (['--mute', '--unmute', '--mute-status'].includes(name)) {
    const mute = await changeMute(file, name, args, Date.now());
    console.log(mute ? 'Muted until ' + new Date(mute.until).toISOString() : 'Manual mute off');
    return;
  }
  if (name === '--status') {
    console.log(JSON.stringify((await readSnapshots(file))[0] ?? null));
    return;
  }
  if (name === '--report') {
    const history = await readSnapshots(file);
    let days = await readHistoryFile(file + '.daily');
    if (!days.length) {
      for (const row of history.reverse()) {
        if (!Array.isArray(row?.statuses) || !Number.isFinite(Date.parse(row.timestamp))) continue;
        days = addDaily(days, { ...row, probes: row.probes ?? (row.probe ? [row.probe] : []) }, config.gapSeconds);
      }
    }
    const windows = [1, 7, 30].flatMap((n) => reportServices(days, n, Date.now(), config));
    if (args.includes('--csv')) {
      console.log(Object.keys(windows[0]).join(','));
      for (const row of windows) console.log(Object.values(row).map(csvValue).join(','));
    } else console.log(JSON.stringify({ windows, transitions: days.flatMap((d) => d.transitions) }));
    return;
  }
  for (const warning of config.warnings) console.warn(warning);
  if (name === '--doctor' || name === '--dry-run') {
    if (name === '--doctor') {
      console.log('runtime', process.version, process.platform);
      await access(path.dirname(file), constants.W_OK);
      for (const candidate of [file, file + '.queue', file + '.bak', file + '.daily', '.env',
        env.SLACK_WEBHOOK_URL_FILE, env.STATUS_TOKEN_FILE].filter(Boolean)) {
        const info = await stat(candidate).catch((error) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (info && process.platform === 'linux' && (info.mode & 0o077)) console.warn('check private file permissions');
      }
    }
    const results = await fetchAllStatus(config.statusUrls, { timeoutMs: config.statusTimeoutMs });
    for (const result of results) {
      console.log('stub_status', result.type);
      if (result.type !== 'ok') process.exitCode = 1;
    }
    for (const probe of config.probes) {
      const result = await fetchProbe(probe.url, probe);
      console.log('probe', result.ok ? 'ok' : 'failed');
      if (!result.ok) process.exitCode = 1;
    }
  }
  console.log('configuration valid');
}

function invokedDirectly() {
  const entry = fileURLToPath(import.meta.url);
  // Node resolves the installer's current symlink in import.meta.url but keeps argv unchanged.
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(entry);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  try {
    const env = readEnvironment();
    const [name, ...args] = process.argv.slice(2);
    if (name === '--test-slack') {
      if (!await testSlack(env)) process.exitCode = 1;
    } else if (name === '--version') {
      console.log(JSON.parse(await readFile(new URL('./package.json', import.meta.url))).version);
    } else if (['--doctor', '--dry-run', '--status', '--report', '--config-check', '--mute', '--mute-status', '--unmute'].includes(name)) {
      await command(name, env, args);
    } else if (!name || name === '--once') {
      if (name) env.RUN_ONCE = 'true';
      await start(env);
    } else throw new Error('unknown command');
  } catch (error) {
    console.error(error.name === 'ConfigError' ? error.message : 'command failed, check configuration and file access');
    process.exit(1);
  }
}
