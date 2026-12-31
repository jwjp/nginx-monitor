import path from 'node:path';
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
import { readHistoryFile, writeHistory } from './src/history.js';
import { extraProbeStates, restoreState } from './src/restore.js';
import { readPidFile, runNginxTest } from './src/nginx-cmd.js';
import { heartbeat } from './src/net.js';
import { fetchProbe } from './src/probe.js';
import {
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
import { summarize } from './src/summary.js';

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
  if (event.scope === 'url') {
    ctx.urlStates.get(event.url).open[event.kind] = true;
  }
  if (PROBE_KINDS.includes(event.scope)) (ctx.extraProbes.get(event.target) ?? ctx)[event.scope].open = true;
  if (event.scope === 'nginx-test') ctx.configTestOpen = true;
  if (event.scope === 'pid') ctx.pidState.open = true;
  if (event.scope === 'monitor') ctx.lagOpen = true;
}

export function openConditions(ctx) {
  const open = [];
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
    } else if (event.kind !== 'restart' && event.kind !== 'summary') {
      ctx.openedAt[key] ??= event.at;
    }
  }
}

async function runCycleBody(ctx) {
  const at = ctx.now();
  const { config } = ctx;
  const maintenance = inMaintenance(config, at);
  const skipped = ctx.skippedCycles;
  ctx.skippedCycles = 0;
  const lag = decideLag(ctx.lagOpen, skipped, config.skippedCyclesMin);
  if (!maintenance) ctx.lagOpen = lag.open;
  const events = [...lag.events];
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
    const decided = decideUrl(state, observation, config, at);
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

  const results = await Promise.all(config.probes.map(({ url, host }) => fetchProbe(url, {
    timeoutMs: config.probeTimeoutMs, ranges: config.probeAcceptedStatuses, host,
  })));
  const probes = results.map((result, index) => {
    const { url, host, target } = config.probes[index];
    const settings = { ...config, probeUrl: url, probeHost: host, probeTarget: target };
    const state = ctx.extraProbes.get(target) ?? ctx;
    for (const [kind, decide] of [['probe', decideProbe], ['slow', decideSlow], ['cert', decideCert]]) {
      if (maintenance) {
        state[kind] = { ...initialCondition(), open: state[kind].open };
        continue;
      }
      const decided = decide(state[kind], result, settings, at);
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

  if (ctx.summaryDue && !maintenance) {
    ctx.summaryDue = false;
    const history = await readHistoryFile(config.statusLogFile, ctx.historyFs?.readFile).catch(() => []);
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
  if (Object.keys(ctx.undelivered).length) ctx.queueDirty = true;
  const ordered = maintenance ? [] : orderDeliveries(merged, ctx.undelivered);
  const holdRecovery = new Set();
  let sentCount = 0;
  let slackUnavailable = false;
  let deferred = 0;
  const deferEvent = (event, key) => {
    if (event.recovery) {
      reopen(ctx, event);
      return;
    }
    ctx.undelivered = queueUndelivered(ctx.undelivered, event);
    holdRecovery.add(key);
  };
  for (const event of ordered) {
    const key = `${event.target}::${event.kind}`;
    if (event.recovery && holdRecovery.has(key)) {
      reopen(ctx, event);
      continue;
    }
    // A late delivery was already decided in an earlier cycle. Its condition
    // may have closed since, so it neither waits on nor restarts the throttle.
    const late = !event.recovery && !event.release && event.at !== at;
    const gated = late
      ? { send: true, sent: ctx.sent }
      : gateAlert(ctx.sent, event, at, config.throttleDurationMs);
    // The condition is closed whether or not Slack hears about it, so the next
    // incident must not be throttled behind an undelivered recovery.
    if (event.release || event.recovery) ctx.sent = gated.sent;
    if (event.release) continue;
    if (!gated.send) continue;
    // After one failed post, the rest wait for the next cycle. Trying each one
    // against a dead webhook would stretch the cycle past the schedule and
    // skip the next samples.
    if (slackUnavailable) {
      deferEvent(event, key);
      deferred += 1;
      continue;
    }
    try {
      await sendSlack(
        config.slackWebhookUrl,
        formatAlert(event, at, config.monitorName),
        { timeoutMs: config.slackTimeoutMs, fetchImpl: ctx.fetchImpl },
      );
      ctx.sent = gated.sent;
      if (event.recovery) delete ctx.openedAt[key];
      delete ctx.undelivered[queueKey(event)];
      sentCount += 1;
      console.log(`alert ${event.recovery ? 'recovered' : event.kind} ${event.target}`);
    } catch (error) {
      const cause = describeSlackError(error, config.slackTimeoutMs);
      console.error(`slack send failed for ${event.kind} ${event.target}: ${cause}`);
      slackUnavailable = true;
      deferEvent(event, key);
    }
  }
  if (deferred > 0) console.error(`slack unavailable; deferred ${deferred} more message(s) to the next cycle`);

  const undelivered = Object.keys(ctx.undelivered).length;
  if (config.persistQueue && !config.runOnce && !maintenance && (ctx.queueDirty || undelivered)) {
    await saveQueue(config.statusLogFile + '.queue', ctx.undelivered);
    ctx.queueDirty = false;
  }
  await writeHistory(config.statusLogFile, {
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
  }, config.maxHistory, ctx.historyFs);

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
    readHistory: () => readHistoryFile(config.statusLogFile),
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
  processObj.on('SIGINT', onSigint);
  processObj.on('SIGTERM', onSigterm);
  return () => {
    processObj.off('SIGINT', onSigint);
    processObj.off('SIGTERM', onSigterm);
  };
}

async function restoreContext(ctx) {
  try {
    const history = await readHistoryFile(ctx.config.statusLogFile);
    const restored = restoreState(history, ctx.config, ctx.now());
    if (!restored) return;
    Object.assign(ctx, restored);
    console.log(`restored state with ${openConditions(ctx).length} open condition(s)`);
  } catch {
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

  logStartup(config);
  const ctx = createContext(config);
  // RUN_ONCE is a smoke test, so it reports what it sees without earlier state.
  if (!config.runOnce) {
    await restoreContext(ctx);
    if (config.persistQueue) {
      try {
        ctx.undelivered = await loadQueue(config.statusLogFile + '.queue', config);
      } catch {
        console.error('Slack queue is unreadable');
      }
    }
  }
  let server = null;
  if (!config.runOnce && config.webEnabled) {
    server = await listenStatusServer(config, ctx);
  }

  const state = { server, task: null, ctx };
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

function invokedDirectly() {
  const entry = fileURLToPath(import.meta.url);
  return Boolean(process.argv[1]) && path.resolve(process.argv[1]) === path.resolve(entry);
}

if (invokedDirectly()) {
  // dotenv 18 reads DOTENV_OVERRIDE from the environment unless this is set.
  dotenv.config({ quiet: true, override: false });
  if (process.argv.includes('--test-slack')) {
    if (!await testSlack()) process.exitCode = 1;
  } else {
    start().catch((error) => {
      console.error(error.message);
      process.exit(1);
    });
  }
}
