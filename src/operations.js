import { readFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { writePrivateJson } from './history.js';

export function delayedSettings(state, config, failing, at) {
  if (!config.alertDelayMs) return config;
  if (!failing) {
    state.failedSince = null;
    return config;
  }
  if (state.failedSince == null || state.failedSince > at) state.failedSince = at;
  return at - state.failedSince < config.alertDelayMs
    ? { ...config, alertAfterSamples: Infinity } : config;
}

export async function readMute(file, at) {
  try {
    const item = JSON.parse(await readFile(file + '.mute', 'utf8'));
    if (item.schemaVersion !== 1 || !Number.isSafeInteger(item.until)) throw new Error();
    return item.until > at ? item : null;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('mute file invalid, alerts remain enabled');
    return null;
  }
}

export async function changeMute(file, name, args, now) {
  if (name === '--mute-status') return readMute(file, now);
  let until = 0;
  let reason = '';
  if (name === '--mute') {
    const options = new Map();
    for (let i = 0; i < args.length; i += 2) {
      if (!['--duration', '--reason'].includes(args[i]) || !args[i + 1]) throw new Error('invalid mute arguments');
      options.set(args[i], args[i + 1]);
    }
    const match = /^([1-9]\d*)([mhd])$/.exec(options.get('--duration'));
    if (!match) throw new Error('invalid mute duration');
    const ms = Number(match[1]) * { m: 60000, h: 3600000, d: 86400000 }[match[2]];
    if (ms > 30 * 86400000) throw new Error('mute duration exceeds 30 days');
    until = now + ms;
    reason = (options.get('--reason') ?? '').replace(/[\x00-\x1f]/g, ' ').slice(0, 160);
  }
  const state = { schemaVersion: 1, until, reason };
  await writePrivateJson(file + '.mute', state);
  return until ? state : null;
}

export function diagnostics(event, config, statuses) {
  if (event.recovery || event.release || ['summary', 'test'].includes(event.kind)) return;
  const probe = ['probe', 'slow', 'certificate_change'].includes(event.kind);
  const link = config.runbooks[event.kind === 'cert' ? 'cert' : probe ? 'probe' : 'general'] || config.runbooks.general;
  if (config.hints) {
    let hint;
    if (probe && statuses.every((row) => row.state === 'ok')) {
      if (/^502\b/.test(event.reason)) hint = 'Possible upstream failure. Check the application and listening port.';
      if (/^504\b/.test(event.reason)) hint = 'Possible upstream timeout. Check backend latency.';
      if (/CERT|TLS/.test(event.reason)) hint = 'Check certificate validity and the configured TLS name.';
    }
    if (event.kind === 'down') hint = 'Check the status location, listener and loopback access rules.';
    if (['capacity', 'dropped'].includes(event.kind)) hint = 'Check worker connections and file descriptor limits.';
    if (event.kind === 'workers') hint = 'Check worker exits and recent deployments.';
    if (hint) event.reason += '\nSuggested checks: ' + hint;
  }
  if (link) event.reason += '\nRunbook: ' + link;
}

export function resourceSample(ctx) {
  const { config } = ctx;
  if (!config.loopLimit && !config.cpuLimit && !config.rssLimit) {
    ctx.delay?.disable();
    ctx.delay = null;
    return null;
  }
  if (!ctx.delay) {
    ctx.delay = monitorEventLoopDelay({ resolution: 20 });
    ctx.delay.enable();
  }
  const time = performance.now();
  const cpu = process.cpuUsage();
  const prev = ctx.resourceBaseline;
  const elapsed = time - prev?.time;
  const used = prev ? cpu.user + cpu.system - prev.cpu.user - prev.cpu.system : 0;
  ctx.resourceBaseline = { time, cpu };
  const loopMs = Math.max(0, Math.round(ctx.delay.max / 1e6) - 20);
  ctx.delay.reset();
  return { rssMb: Math.ceil(process.memoryUsage().rss / 1048576), loopMs,
    cpuPercent: elapsed > 0 ? Math.round(used / (elapsed * 10)) : null };
}

export function resourceEvents(ctx, events, maintenance) {
  const sample = resourceSample(ctx);
  if (!sample || maintenance) return sample;
  for (const [kind, value, threshold] of [
    ['rss', sample.rssMb, ctx.config.rssLimit], ['cpu', sample.cpuPercent, ctx.config.cpuLimit],
    ['loop_delay', sample.loopMs, ctx.config.loopLimit],
  ]) {
    if (value == null || !threshold) continue;
    const recovery = value < threshold;
    if (recovery && !ctx.checks.has(kind)) continue;
    const target = 'nginx-monitor';
    events.push({ kind, target, scope: 'check', recovery, reason: kind + ' ' + value + ', limit ' + threshold });
    if (recovery) ctx.checks.delete(kind);
    else ctx.checks.set(kind, target);
  }
  return sample;
}
