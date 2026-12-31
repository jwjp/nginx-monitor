# nginx-monitor

[![CI](https://github.com/jwjp/nginx-monitor/actions/workflows/test.yml/badge.svg)](https://github.com/jwjp/nginx-monitor/actions/workflows/test.yml) [![Release](https://img.shields.io/github/v/release/jwjp/nginx-monitor)](https://github.com/jwjp/nginx-monitor/releases) [![License](https://img.shields.io/badge/license-Unlicense-blue)](LICENSE) [![Docker](https://img.shields.io/badge/GHCR-amd64%20%7C%20arm64-blue)](https://github.com/jwjp/nginx-monitor/pkgs/container/nginx-monitor)

```mermaid
flowchart LR
  N[NGINX stub_status] --> M[nginx-monitor]
  P[HTTP probes] --> M
  M --> S[Slack]
  M --> H[Private history]
  M --> B[Heartbeat]
```

Example Slack alert

```text
CRITICAL [nginx] web-01 API https://127.0.0.1/health as api.example.org probe
2026-12-31T09:00:00.000Z
502 API https://127.0.0.1/health as api.example.org
Suggested checks: Possible upstream failure. Check the application and listening port.
```

Small Slack watchdog for open-source NGINX. It polls a local [`stub_status`](https://nginx.org/en/docs/http/ngx_http_stub_status_module.html) page, can probe up to eight URLs through NGINX, and sends a Slack message when the server drops connections, stops answering, or crosses a limit you set.

The operating idea matches [pm2-monitor](https://github.com/jwjp/pm2-monitor): one Node.js process, environment variables, a cron schedule, throttled Slack alerts, and a loopback JSON status endpoint.

English is the default. [한국어 안내](README.ko.md)

## Status

The Node.js runtime implements the behavior contract in [AGENTS.md](AGENTS.md). [AGENTS.ko.md](AGENTS.ko.md) is the Korean review copy. The English agent file wins if the two differ.

## Why this shape

Open-source NGINX exposes the first counters an operator needs on a loopback page: active connections, accepted connections, handled connections, requests, and how many connections are reading, writing, or waiting. When `accepts` grows faster than `handled`, NGINX is dropping connections. That usually happens because `worker_connections` or the open-file limit has been reached, and it shows up before a user report.

`stub_status` is the NGINX equivalent of `pm2 jlist`. This watchdog reads that page on a schedule and reports changes.

A host that already runs Prometheus should keep [nginx-prometheus-exporter](https://github.com/nginx/nginx-prometheus-exporter). nginx-monitor is the small Slack path, in the same spirit as pm2-monitor.

The watchdog does not tail access or error logs. Those lines carry request URIs and client addresses, and a log pipeline is a different product. It does not call the NGINX Plus API. It does not reload or restart NGINX.

pm2-monitor runs under PM2 because the host already uses PM2. An NGINX host often does not. `npm start` runs Node directly. systemd is the normal supervisor. A PM2 ecosystem file is optional, for a machine that already runs pm2-monitor.

pm2-monitor's default schedule is weekday business hours in `America/New_York`. That is an operator preference. nginx-monitor defaults to every minute, all day, in UTC, because a web server should still be watched at night.

## What each cycle watches

On each scheduled cycle the runtime:

- Fetches `stub_status`. A failed fetch, a redirect, a non-200 response, a timeout, or an oversized body raises a down alert. The alert names the cause, such as `HTTP 403`, `ECONNREFUSED`, or a timeout. A 200 body that is not `stub_status` raises a bad-page alert. The next good sample raises a recovery alert for that condition.
- Compares counters with the previous good sample. Counters that move backward mean NGINX restarted. That sample becomes the new baseline, and the cycle reports the restart.
- Alerts when accepted connections in the interval exceed handled connections by `DROPPED_CONNECTIONS_MIN`. It reads the page again first, because a busy NGINX briefly counts a connection as accepted before it counts it as handled.
- Alerts when active, waiting, reading, or writing connections cross an operator threshold. All four default to off. The useful number depends on `worker_processes` and `worker_connections`.
- Optionally requests each probe URL and alerts on a redirect, a transport error, or a status outside the accepted set. A redirect fails even when its status is inside the default `200-399`.
- Optionally alerts when that probe is slow, or when its certificate is close to expiry. The certificate alert repeats at most once a day.
- Optionally alerts when requests per second rise above a maximum or fall below a minimum.
- Optionally runs `nginx -t` and reads the master pid file. Both stay off unless configured, so the process can run without root. A failure alert names the cause, such as the `[emerg]` line or `ENOENT`.
- Counts a skip when a new cycle is due while the previous one is still running. The next cycle that finishes alerts `lag` once the skipped count reaches `SKIPPED_CYCLES_MIN`. The default is 1, and `0` turns it off. The skipped cycle does not itself call Slack.
- Appends the sample to a local history file and serves that file on loopback. Each snapshot also records how many cycles were skipped, how many Slack messages are still queued, and which conditions are open.

A condition that remains true is throttled. A recovery clears that throttle, so the next incident alerts immediately. A restart is an event, not a condition, so every restart alerts. When the pid check is on, the pid change is added to the counter restart message instead of posting a second one.

A status condition or the probe recovers only after `RECOVER_AFTER_SAMPLES` good samples in a row, 3 by default. A value that flaps around a threshold therefore posts one alert, repeats only on the throttle, and posts one recovery once it has settled. Set it to `1` to recover on the first good sample. `nginx -t`, the pid-file alert, and `lag` always recover on the first good sample.

A single failed sample alerts by default. Set `ALERT_AFTER_SAMPLES=2` to ignore a one-minute blip: a fetch failure, a connection threshold, or the probe then alerts only on the second bad sample in a row. Dropped connections and restarts always alert at once. A recovery message says how long the condition was open.

After a restart, the monitor picks up from its history file when the last snapshot is at most one hour old. It still reports a recovery or an NGINX restart that happened in between. A condition that is still true posts once more.

If Slack rejects or times out an incident post, the alert is kept in memory and retried on the next cycle, with its original time and a `delivered late at` line. If the condition is still true on that cycle, the new alert replaces the queued one and carries the new time. Restarts are never merged, and up to 10 per target wait for delivery. After one failed post, the rest of that cycle's posts wait too, so an unreachable Slack does not slow the sampling. A failed recovery post is not queued: the next good cycle sends a fresh recovery, and if the condition returns first, the new incident alerts without waiting for the throttle. By default the queue does not survive a process restart.

A completed cycle exits successfully even when NGINX is down. The down state is a Slack alert. The process stays up so systemd does not restart-loop on the condition it is reporting. `RUN_ONCE=true` is the one-shot form for a smoke test. On `SIGINT` or `SIGTERM`, the process stops the cron schedule, waits up to 30 seconds for any in-flight cycle to finish, closes the status server, and exits cleanly.

## Requirements

- Node.js 22 or later
- Open-source NGINX built with `http_stub_status_module` (current distribution packages include it)
- A `stub_status` location that accepts localhost only
- A Slack Incoming Webhook URL
- Linux as the supported operating system

## stub_status

```nginx
server {
    listen 127.0.0.1:80;
    server_name localhost;

    location = /nginx_status {
        stub_status;
        access_log off;
        allow 127.0.0.1;
        allow ::1;
        deny all;
    }
}
```

Check the module and the page:

```bash
nginx -V 2>&1 | grep http_stub_status_module
curl -sS http://127.0.0.1/nginx_status
```

A normal page looks like this:

```text
Active connections: 3
server accepts handled requests
 1200 1200 3560
Reading: 0 Writing: 1 Waiting: 2
```

`Active connections` includes waiting connections. `accepts`, `handled`, and `requests` are cumulative since NGINX started. `accepts` and `handled` stay equal unless a resource limit drops connections. `Reading` is request headers being read, `Writing` is the response being sent, and `Waiting` is an idle keepalive.

## Configure

The configuration contract is [.env.example](.env.example). Keep real values in `.env` or in the process environment. The process environment wins over `.env`.

```env
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/YOUR/WEBHOOK/URL
```

Every message starts with `[nginx]` and `MONITOR_NAME`, so several hosts can share one channel. The default is the host name.

A healthy NGINX sends nothing. To check the webhook before the first incident, send one test message. It exits 1 if Slack does not accept it:

```bash
npm run test:slack
```

A value the monitor cannot use, such as `ACTIVE_CONNECTIONS_THRESHOLD=2,800`, falls back to the default. The startup log warns about it by name and lists the thresholds in effect.

Connection limits come from the NGINX configuration. With 4 workers and `worker_connections 1024`, capacity is 4096 connections. A starting active-connection warning is about 70 percent of that capacity:

```env
ACTIVE_CONNECTIONS_THRESHOLD=2800
WAITING_CONNECTIONS_THRESHOLD=2000
READING_CONNECTIONS_THRESHOLD=0
WRITING_CONNECTIONS_THRESHOLD=0
```

A threshold of `0` turns that alert off. Raise `DROPPED_CONNECTIONS_MIN` if a single dropped connection is too noisy for the host. `SKIPPED_CYCLES_MIN=0` turns off the alert that a cycle overlapped the previous one.

To probe one virtual host over loopback, name it with `PROBE_HOST`. The request still goes to the address in `PROBE_URL`, and the certificate is checked against the name:

```env
PROBE_URL=https://127.0.0.1/health
PROBE_HOST=www.example.com
PROBE_SLOW_MS=2000
CERT_WARN_DAYS=14
```

`SUMMARY_SCHEDULE=0 9 * * *` posts a summary of the last 24 hours every morning, built from the history file. If it does not arrive, the monitor or its webhook is broken.

The summary covers only cycles retained by `MAX_HISTORY` in the last 24 hours. It separates `down` and `bad_status_page` counts per URL, counts failed `nginx -t` and PID file checks, and reports the peak Slack queue size. Probe p95 and maximum latency use only measured times to response headers. Missing responses count as failures. The summary skips malformed entries.

Narrow the schedule when a quiet window is intentional:

```env
CRON_SCHEDULE=*/1 8-19 * * 1-5
CRON_TIMEZONE=America/New_York
```

## Configuration reference

| Variable | Default | Description |
| --- | --- | --- |
| `SLACK_WEBHOOK_URL` | required | Slack Incoming Webhook URL. |
| `MONITOR_NAME` | host name | Name shown in every Slack message. |
| `STATUS_URL` | `http://127.0.0.1/nginx_status` | `stub_status` URL. |
| `STATUS_URLS` | empty | Extra comma-separated `stub_status` URLs. |
| `ALLOW_REMOTE_STATUS` | `false` | Allow a status URL that is not loopback. |
| `STATUS_TIMEOUT_MS` | `5000` | Status fetch timeout. `0` or a value above 2147483647 uses the default. |
| `CRON_SCHEDULE` | `* * * * *` | Five-field node-cron schedule. A seconds field is rejected. |
| `CRON_TIMEZONE` | `UTC` | Time zone for the schedule. Alert timestamps are UTC. |
| `SKIPPED_CYCLES_MIN` | `1` | Alert when a later cycle finds at least this many skipped cycles. `0` disables it. |
| `ACTIVE_CONNECTIONS_THRESHOLD` | `0` | Active-connection alert. `0` disables it. |
| `WAITING_CONNECTIONS_THRESHOLD` | `0` | Waiting-connection alert. `0` disables it. |
| `READING_CONNECTIONS_THRESHOLD` | `0` | Reading-connection alert. `0` disables it. |
| `WRITING_CONNECTIONS_THRESHOLD` | `0` | Writing-connection alert. `0` disables it. |
| `DROPPED_CONNECTIONS_MIN` | `1` | Minimum dropped connections in one interval. `0` disables it. |
| `REQUEST_STALL_ENABLED` | `false` | Alert when only the monitor's own polls and probe move the request counter. |
| `REQUEST_STALL_WINDOWS` | `5` | Consecutive quiet good samples required for a stall alert. |
| `REQUEST_RATE_MAX` | `0` | Alert at or above this many requests per second. `0` disables it. |
| `REQUEST_RATE_MIN` | `0` | Alert below this many requests per second. `0` disables it. |
| `PROBE_URL` | empty | Optional URL requested through NGINX. |
| `PROBE_HOST` | empty | `Host` header and TLS server name for the probe. A host name with an optional port. |
| `PROBE_SLOW_MS` | `0` | Alert when the probe takes at least this long. `0` disables it. |
| `CERT_WARN_DAYS` | `0` | Alert when the certificate of an `https` probe expires in fewer days. `0` disables it. |
| `PROBE_TIMEOUT_MS` | `5000` | Probe timeout. Same limits as the status timeout. |
| `ALLOW_REMOTE_PROBE` | `false` | Allow a probe URL that is not loopback. |
| `PROBE_ACCEPTED_STATUSES` | `200-399` | Accepted probe statuses, as a list or an inclusive range. |
| `NGINX_TEST_ENABLED` | `false` | Run `nginx -t` on each cycle. |
| `NGINX_BIN` | `nginx` | NGINX executable used for `nginx -t`. |
| `NGINX_PID_FILE` | empty | Master pid file, often `/run/nginx.pid`. |
| `THROTTLE_DURATION_MS` | `900000` | Minimum interval for a repeated alert of the same condition. |
| `ALERT_AFTER_SAMPLES` | `1` | Consecutive bad samples before a fetch failure, a connection threshold, or the probe alerts. A whole number of at least 1. |
| `RECOVER_AFTER_SAMPLES` | `3` | Consecutive good samples before a status or probe condition recovers. A whole number of at least 1. |
| `SLACK_TIMEOUT_MS` | `10000` | Slack request timeout. Same limits as the status timeout. |
| `SUMMARY_SCHEDULE` | empty | Five-field cron schedule for a 24-hour summary, in `CRON_TIMEZONE`. |
| `RUN_ONCE` | `false` | Run one cycle and exit. |
| `WEB_ENABLED` | `true` | Enable the status HTTP endpoint. |
| `HOST` | `127.0.0.1` | Bind address for the status endpoint. |
| `PORT` | `3032` | Port for the status endpoint. Must be an integer up to 65535. |
| `STATUS_LOG_FILE` | `./status-history.json` | Runtime status history file. |
| `MAX_HISTORY` | `1440` | Status snapshots to retain. |
| `STATUS_TOKEN` | empty | Bearer token for `/status`. Required when `HOST` is not loopback. |

## Status endpoint

When the runtime is enabled it exposes:

```text
GET /healthz
GET /status
```

`/healthz` answers `{ "ok": true }` and nothing about NGINX. It answers 503 when a cycle has been running for more than five minutes or the last cycle failed, for example because the history file cannot be written. Point an external check at it to learn that the monitor itself is broken. `/status` returns the history file. An optional query parameter `limit` (e.g. `GET /status?limit=10`) returns only the newest N snapshots.

The default bind is `127.0.0.1:3032`, one port away from pm2-monitor. On that loopback bind, an empty `STATUS_TOKEN` allows local callers. If `HOST` is anything else, `/status` stays closed until `STATUS_TOKEN` is set.

```bash
curl -H "Authorization: Bearer $STATUS_TOKEN" http://127.0.0.1:3032/status
curl -H "Authorization: Bearer $STATUS_TOKEN" http://127.0.0.1:3032/status?limit=10
```

The token is accepted only in the `Authorization` header.

## Examples

Operator configuration lives in `examples/`. The program does not install these files.

- `examples/nginx-stub-status.conf` is the localhost `stub_status` location.
- `examples/nginx-monitor.service` is the systemd unit.
- `examples/ecosystem.config.cjs` is the optional PM2 process, named `nginx-monitor`.

## Run

```bash
npm install
npm test
npm run check
npm start
```

`npm start` runs `node nginx-monitor.js`. It does not require PM2. `npm test` uses `node --test` and does not call Slack or NGINX.

systemd is the documented supervisor. With the repository in `/opt/nginx-monitor`:

```bash
sudo useradd --system --shell /usr/sbin/nologin nginx-monitor
cd /opt/nginx-monitor && sudo npm ci --omit=dev
sudo cp .env.example .env
sudo chmod 600 .env   # then set SLACK_WEBHOOK_URL
sudo npm run test:slack
sudo cp examples/nginx-monitor.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now nginx-monitor
```

The example unit uses `Restart=on-failure`, an unprivileged user, and a read-only file system except for `/var/lib/nginx-monitor`, where the history file is written. `nginx -t` usually needs root to open the NGINX logs and keys, so leave `NGINX_TEST_ENABLED` off with this unit. A down NGINX must not be a failing process exit.

On a host that already uses PM2, an optional ecosystem file may supervise the same Node process under the name `nginx-monitor`.

## v0.10.0 operator guide

- Run `npm run setup` with an existing absolute webhook secret path or review `.env.example`. Setup never replaces .env. `npm run migrate` stages defaults in .env.migrated for review. Check local and remote versions with `node nginx-monitor.js --version` and `npm run version:check`.
- Set `PROBE_CONFIG_FILE` to a private copy of [examples/probes.json](examples/probes.json) instead of PROBE_URL, PROBE_URLS and PROBE_HOSTS. Up to eight probes inherit shared settings. Override name, host, expectedStatus, expectedBody, expectedType, expectedHeader, slowMs, timeoutMs, certWarnDays and slo. The same loopback guard and manual redirects apply. Use stable names because changing a target starts a new series.
- `npm run mute -- --duration 30m --reason maintenance` pauses Slack for 1 minute to 30 days (m, h or d). Use `npm run mute:status` or `npm run unmute`. Run against the same history path and user as the service. The .mute file contains the private reason. Polling continues and a summary follows the next observed unmute. In Docker use `node nginx-monitor.js --mute --duration 30m`. Scheduled maintenance still applies.
- `ALERT_AFTER_SECONDS=0` adds no delay. A positive value also requires elapsed failure time for status fetches and probes. Clock regression resets timing and counter baselines. SIGHUP rejects settings with warnings. `ALERT_HINTS=false` enables no suggestions. Optional `RUNBOOK_URL`, `RUNBOOK_PROBE_URL` and `RUNBOOK_CERT_URL` accept query-free HTTPS links.
- `MONITOR_RSS_MB`, `MONITOR_CPU_PERCENT` and `MONITOR_LOOP_DELAY_MS` default to 0 (off). CPU uses one core as 100%. Loop delay measures peak excess above a 20 ms timer. Hourly baselines separate UTC weekdays from weekends.
- Set `SLO_PERCENT` or a per-probe slo to enable time budgets. Zero disables the objective. A sample covers time until the next poll only when the interval is at most `MAX_SAMPLE_GAP_SECONDS` (180 by default). Longer gaps and unobserved time stay unknown. Maintenance is excluded from time availability. Reports label coverage below 95% partial. Remaining budget uses observed seconds times the permitted failure fraction minus measured downtime. Negative values mean overspend. Legacy sample metrics remain in the all row.
- State records use schema version 1. Legacy unversioned arrays remain readable. Stop before rolling back and retain matching backups of configuration, history, queue, mute and daily files. Run `npm run test:soak` for accelerated failures and `node integration/crash.mjs` on Linux for isolated child termination.

### Linux service and signed images

From a trusted checkout with system Node 22+, npm and .env, run `sudo sh scripts/service.sh install`. Use update from the new checkout, rollback for the preceding installation and uninstall to remove the managed unit. These actions have matching npm scripts ending in :service. The installer uses /etc/nginx-monitor/monitor.env, /opt/nginx-monitor/releases and /var/lib/nginx-monitor. Use absolute paths readable by the nginx-monitor user. Uninstall retains configuration, releases and data.

The v0.10.0 release replaces the older single-platform instructions below. Use `ghcr.io/jwjp/nginx-monitor:v0.10.0` on Linux amd64 or arm64. Verify the release digest before deployment. The release contains checksums and CycloneDX SBOMs for each platform. See [troubleshooting](TROUBLESHOOTING.md), [changes](CHANGELOG.md) and [security reporting](SECURITY.md).

```sh
IMAGE=ghcr.io/jwjp/nginx-monitor:v0.10.0
gh attestation verify "oci://$IMAGE" --repo jwjp/nginx-monitor
cosign verify --certificate-identity https://github.com/jwjp/nginx-monitor/.github/workflows/release.yml@refs/heads/main --certificate-oidc-issuer https://token.actions.githubusercontent.com "$IMAGE"
```

## Operating v0.6.0

Use `npm run config:check` for offline validation and `npm run doctor` for file permissions and HTTP checks. As in pm2-monitor, `npm run dry-run` samples HTTP without Slack or history writes and `npm run once` executes a real cycle. `npm run status` prints the latest stored snapshot. Inside the minimal image use `node nginx-monitor.js --doctor`, `--config-check`, `--status` or `--report` directly.

On Linux, one process holds an abstract socket per absolute history path in its network namespace. Give each installation a separate writable directory. A valid previous history is retained in `.bak` and read if the primary is missing or corrupt. Appending `.queue` gives the private incident journal. With persistence enabled it is written before posting and updated after each accepted batch. An interrupted acknowledgement may replay a message. Slack 429 responses defer posts by the integer Retry-After seconds (up to one day in memory).

Send SIGHUP to the monitor to validate a fresh .env before the next scheduled cycle. Process variables still take precedence. Targets and thresholds can change live. Restart for schedules, server binding, credentials, history location or queue mode. Invalid reloads keep the previous configuration. Docker env_file changes require container recreation.

| Option | Default | Effect |
|---|---|---|
| `SLACK_WEBHOOK_URL_FILE`, `STATUS_TOKEN_FILE` | empty | Read a single line from a private file such as a Docker secret mounted under /run/secrets. Leave its inline variable empty. |
| `STATUS_REQUESTS_PER_MINUTE` | 0 | Limit /status per socket address per minute, including unauthorized requests. Zero disables. Health stays available. |
| `CONNECTION_CAPACITY`, `CAPACITY_WARN_PERCENT` | 0, 85 | Estimate active connections as a percentage of operator-supplied capacity. Zero capacity disables. Upstream sockets are outside this estimate. |
| `MIN_WORKERS`, `NGINX_WATCH_FILE` | 0, empty | Count worker children of the configured master in Linux procfs, report turnover and track changes to one readable file. Use on the host. |
| `DNS_NAME`, `DNS_EXPECTED_IPS` | empty | Require at least one A or AAAA record and allow only listed comma-separated addresses. |
| `PROBE_EXPECT_BODY`, `PROBE_EXPECT_CONTENT_TYPE`, `PROBE_EXPECT_HEADER` | empty | Require a literal UTF-8 substring, media type without parameters or exact Name: value across all probes. Body checks reject over 64 KiB. Never store bodies or header values. |
| `TRACK_CERT_CHANGE` | false | Compare verified leaf fingerprints. Change checks establish a fresh baseline at startup. |
| `SLACK_BLOCKS`, `GROUP_ALERTS`, `ESCALATE_AFTER_MINUTES` | false, false, 0 | Enable severity, recovery sample counts and peak active, mark three openings per hour as flapping, combine adjacent same-target incidents and escalate once on a continuing failure after the threshold. Incident statistics reset at startup. |
| `DAILY_REPORTS`, `HOURLY_ANOMALY_FACTOR` | false, 0 | Store 30 UTC dates in .daily. A factor above one also enables storage and compares against the same UTC hour on at least three previous dates. |

Use `npm run --silent report` for JSON and `npm run --silent report -- --csv` for CSV. Windows cover 1, 7 and 30 UTC calendar days including today. Without aggregates only retained snapshots count. Availability measures samples where all status and probe checks passed, including maintenance. MTTR covers completed outages. Latency percentiles pool measured probe times. JSON includes up to 100 before/after transitions per day. Keep status URLs free of queries and fragments.

The release workflow publishes `ghcr.io/jwjp/nginx-monitor:v0.6.0` and `latest` for Linux amd64 after tests and scanning. Use a pinned digest from the release for reproducible deployments. Authenticate to GHCR if the package is private. The image checks /healthz when the web server is enabled. To roll back, stop the monitor, restore a saved configuration and state directory, and start the previous image or Git revision.

## Operational options

| Setting | Default | Behavior |
|---|---|---|
| `PERSIST_SLACK_QUEUE` | false | Atomically save pending incidents and summaries to `STATUS_LOG_FILE` plus `.queue` before posting and after acknowledgements. Restore current targets on startup. |
| `HEARTBEAT_URL` | empty | GET a secret HTTPS URL after writing history, even when NGINX is down. Five-second timeout, no userinfo or redirects. Failures log a warning without the URL. |
| `PROBE_URLS` | empty | Append comma-separated URLs after `PROBE_URL`. Run up to eight probes in parallel. |
| `PROBE_HOSTS` | empty | One comma-separated host per probe including the first. Use `-` for the URL host. Without this list all probes use `PROBE_HOST`. |
| `MAINTENANCE_WINDOW` | empty | Pause Slack daily in `CRON_TIMEZONE`, e.g. `23:30-00:15`. Include the start and exclude the end. |
| `REQUEST_ANOMALY_FACTOR` | 0 | Zero disables detection. Set a factor above one. With 3, `rate_anomaly` fires at or above triple the reference or at or below one third. |
| `REQUEST_ANOMALY_MIN_RPS` | 1 | Suppress relative alerts when the reference is zero or below this rate. |

Keep the queue private. It omits configuration test stderr. A crash before a save can lose or duplicate messages. Configure missed-ping alerts externally with grace for the schedule and cycle duration. `RUN_ONCE` skips the queue file and heartbeat.

Track incidents, latency, certificates, recoveries and summaries per probe. Apply URL checks and own-request accounting to each. Targets must be unique after removing queries and fragments. History keeps the first result in `probe` and all results in `probes`. To check two virtual hosts, set both URL variables to `https://127.0.0.1/health` and use `PROBE_HOSTS=api.example.org,shop.example.org`.

During maintenance, mark history with `maintenance` and update counters and PID. Keep existing conditions open and discard one-off events from the window. Resume retries and due summaries after the window.

Use the median request rate of the last 15 normal intervals per URL. Exclude intervals spanning failures and anomalous rates. Sustained excursions do not change the reference. Warm up again after monitor restarts or counter resets. Apply existing incident and recovery sample counts.

### Docker Compose

On Linux, prepare `.env` and run `docker compose up -d --build`. Host networking reaches loopback NGINX. Keep `HOST=127.0.0.1`. The unprivileged process stores history and the queue on the `/state` volume. Leave host configuration and PID checks disabled. Inspect logs with `docker compose logs -f monitor`.

## Security

- Keep the Slack webhook out of git, logs, and Slack message text.
- Serve `stub_status` on localhost only. The monitor refuses a non-loopback status or probe URL unless the matching allow flag is set.
- Status fetches and probes do not follow redirects.
- Slack, logs, and the history file show the probe URL without its query. A status URL is shown in full, so do not put a secret in it.
- The history file stores counts, deltas, probe status codes, durations, and certificate expiry times, check booleans, the master pid when known, skipped cycles, the queued Slack count, and open conditions as target and kind. It does not store request URIs, client addresses, command output, alert text, or the webhook.
- The monitor never reloads or restarts NGINX.
- Run the process as an unprivileged user that can read the status page.

## License

[Unlicense](LICENSE), the same public-domain dedication as pm2-monitor.
