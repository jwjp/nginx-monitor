# AGENTS.md

Instructions for coding agents working in this repository. Humans can read it too.

Korean review copy: [AGENTS.ko.md](AGENTS.ko.md). If the two files disagree, this English file wins. Update both in the same commit.

English is the language of code, commits, issues, pull requests, and this file. Korean copies exist so the maintainer can review them.

The behavior contract for humans is [README.md](README.md). Keep the README, the Korean README, and `.env.example` aligned with this file.

## Project

nginx-monitor is a small Slack watchdog for one open-source NGINX host, or a short list of local `stub_status` URLs on that host. It is the NGINX sibling of [pm2-monitor](https://github.com/jwjp/pm2-monitor).

pm2-monitor works because `pm2 jlist` is a local structured status API. The matching NGINX API is the `stub_status` text page on loopback. Read that page on a cron schedule, compare it with the previous sample, and post a throttled Slack message.

Distribution is this git repository. Do not publish the package to npm unless the maintainer asks.

## Do not build these

These were considered and rejected. Do not reopen them without the maintainer asking.

- A Prometheus exporter, a time-series database, Grafana dashboards, or Alertmanager rules. Point operators who already have Prometheus at nginx-prometheus-exporter.
- Access-log or error-log tailing. Logs contain request URIs and client addresses. Do not add a parser, a shipper, or an option that forwards raw log lines to Slack.
- The NGINX Plus status API, `ngx_http_api_module`, or commercial-only metrics.
- A requirement on PM2. `npm start` runs `node nginx-monitor.js`. systemd is the documented supervisor. A PM2 ecosystem file may exist only as an optional example.
- Automatic `reload`, `restart`, `nginx -s ...`, or service-manager remediation. The process alerts. It does not control NGINX.
- A web dashboard, a user account system, or a plugin system.
- The pm2-monitor default schedule of weekday business hours in `America/New_York`. The default here is `* * * * *` in `UTC`.
- Windows service support. HTTP checks can run wherever Node runs. Document Linux as the supported operating system. Do not add a Windows service wrapper.
- Copying axios in from pm2-monitor. Use the global `fetch` in Node 22. The probe is the exception and uses `node:http` and `node:https`, because `fetch` cannot set the `Host` header or show the certificate.

## Runtime layout

Keep the implementation inside this layout. Do not add a framework around it.

```text
nginx-monitor.js          # entry: load config, start timer, run one cycle
src/config.js             # environment parsing and validation
src/stub-status.js        # fetch, parse, and counter deltas
src/net.js                # fetch error codes and URL labels
src/decide.js             # pure alert decisions
src/probe.js              # optional HTTP probe
src/nginx-cmd.js          # optional nginx -t and pid-file read
src/slack.js              # webhook payload and throttle
src/history.js            # status snapshot file
src/restore.js            # state rebuilt from the history file at startup
src/summary.js            # text of the scheduled summary
src/status-server.js      # GET /healthz and GET /status
test/*.test.js            # node:test, no live NGINX and no live Slack
integration/nginx.mjs     # CI only: real cycles against an NGINX container
integration/nginx.conf
examples/nginx-stub-status.conf
examples/nginx-monitor.service
examples/ecosystem.config.cjs
```

`package.json` is an application manifest, `"private": true`, `"type": "module"`, `"engines.node": ">=22"`. Dependencies are `dotenv` and `node-cron` only, until a task cannot be done with Node 22 itself. `npm start` is `node nginx-monitor.js`. `npm test` is `node --test`. `npm run test:slack` is `node nginx-monitor.js --test-slack`. Add a `check` script that syntax-checks the entry file and `src`. Add Dependabot for npm and GitHub Actions when those files exist.

Alert decisions, `stub_status` parsing, URL checks, throttle transitions, and token comparison are pure functions with unit tests. Network, process, and filesystem calls stay in thin wrappers.

## Cycle

1. Validate configuration. On failure, log a short message and exit 1. Do not start the timer.
2. Unless `RUN_ONCE` is set, restore state from the history file, then start the status server when `WEB_ENABLED` is true. `RUN_ONCE` is a smoke test and starts without earlier state.
3. Take one sample immediately, then schedule the cycle.
4. A cycle fetches every status URL, updates deltas, optionally probes, optionally runs `nginx -t`, optionally reads the pid file, decides alerts, sends Slack, and appends one history snapshot. If a cycle is still running when the next one is due, count a skip and return without fetching. The skip is reported by the next cycle that runs.
5. A finished cycle is success even when NGINX is down. Exit 1 only for invalid configuration, an uncaught exception, a `RUN_ONCE` cycle that throws, or a failed `--test-slack`. `RUN_ONCE` still exits 0 when the cycle completes and alerts were sent.
6. On `SIGINT` or `SIGTERM`, stop the cron timer, wait up to 30 seconds for any in-flight cycle to complete, close the status server, and exit 0. A cycle still running after that wait does not block exit. Register the handlers before the first sample. A signal during that sample waits for it, and the cron timer is never started.
7. Log the schedule, time zone, status URLs, and which optional checks are enabled. Log the monitor name, the thresholds in effect, and one warning for each replaced configuration value. Never log the webhook, the status token, or a URL userinfo field.

## stub_status

Fetch with `GET`, `redirect: "manual"`, a timeout of `STATUS_TIMEOUT_MS`, and a body cap of 64 KiB. Treat a redirect, a non-200 response, a timeout, a network error, or an oversized body as `down`. The `down` reason names the cause: the status, the timeout, the network error code such as `ECONNREFUSED`, or the size cap. It never includes the error message, which can repeat a URL.

The official body is:

```text
Active connections: 291
server accepts handled requests
 16630948 16630948 31070465
Reading: 6 Writing: 179 Waiting: 106
```

Parse these three facts and nothing else:

- `Active connections: <integer>`
- the first line of three integers after the `server accepts handled requests` header, in the order accepts, handled, requests
- `Reading: <integer> Writing: <integer> Waiting: <integer>`

Accept extra whitespace: blank lines, leading and trailing spaces, and repeated spaces or tabs inside a line. Reject any other body as `bad_status_page`, which is a different alert from `down`.

The first good sample for a URL is a baseline, unless startup restored one. It produces no dropped-connection or stall alert. Later samples use integer deltas against the previous good sample and the elapsed seconds.

If any cumulative counter moves backward, or the new accepts value is less than the previous one, NGINX restarted or the counters reset. Emit `restart`, store the new sample as the baseline, and do not treat the jump as dropped connections.

`dropped = delta(accepts) - delta(handled)`. Alert `dropped` when `dropped >= DROPPED_CONNECTIONS_MIN` and the minimum is greater than 0. NGINX updates accepts and handled one after the other, so a busy server shows a gap that closes a moment later. When a sample reaches the minimum, fetch the page again, at most twice, and use the newest good sample. Only a gap that is still there counts.

Alert `active` when the threshold is greater than 0 and `active >= threshold`. Alert `waiting`, `reading`, and `writing` the same way. A threshold of 0 disables that alert. The first good sample can raise these gauge alerts.

`REQUEST_STALL_ENABLED` defaults to false. NGINX counts every request it serves, including the monitor's own `stub_status` fetches and probe, so a request delta of 0 never happens on a polled host. For each status URL, the monitor's own requests per cycle are the status fetches whose origin (scheme, host, and port) matches that URL, plus 1 for each matching probe. The probe counts for the status URLs on its own origin. When no status URL has that origin, it counts for every status URL on the same host, because another port or scheme is usually the same NGINX and the same counter. All loopback names are one host. A good sample is quiet when its request delta is at most that number times the cycles since the previous good sample. When the feature is true, alert only after `REQUEST_STALL_WINDOWS` consecutive quiet good samples, and only after this process has already seen a busy sample whose request delta is above that number. A `down` or `bad_status_page` sample breaks the consecutive run. A quiet site must not alert at startup. Two status URLs on one origin still share a counter. A status fetch to a different origin does not increase this URL's quiet budget. While the feature is on, status URLs on one origin are fetched one after another, because parallel fetches arrive in any order and the number of own requests between two samples would vary.

At startup, restore from snapshots at most one hour old: the newest good counts of each configured URL as its baseline, the number of failed cycles after it, the newest master pid, and the open conditions of the newest snapshot. Skip a condition whose URL or check is no longer configured. Do not restore the throttle, so a condition that is still true posts once more after a monitor restart. A missing, old, or unreadable history file starts without state and does not stop the process.

`SKIPPED_CYCLES_MIN` defaults to 1. When a later cycle finds at least that many skipped cycles since the previous completed cycle, emit `lag` with target `nginx-monitor`. The next completed cycle that sees zero skips emits the recovery. `0` disables the alert. The skipped cycle itself does not send, because sending from it would stack another Slack timeout on the cycle that is still running.

`REQUEST_RATE_MAX` and `REQUEST_RATE_MIN` default to 0, which disables them. The rate is the request delta divided by the elapsed seconds, with the monitor's own requests included. Alert `rate_high` when it is at or above the maximum and `rate_low` when it is below the minimum. A baseline or a restart sample has no rate.

Track each status URL independently. `STATUS_URL` is required. `STATUS_URLS` adds more. Deduplicate by the URL as `new URL(value).href` sees it, so a default port, host case, or a missing path does not poll the same page twice. The normalized URL is the target label. A practical cap is 8 URLs. Fail validation above that.

## Probe, config test, and pid

Leaving both `PROBE_URL` and `PROBE_URLS` empty means the probe is off. When set, `GET` it on a new connection without following redirects, with the probe timeout and no stored response body. A redirect or a transport error is a probe failure. Compare the status with `PROBE_ACCEPTED_STATUSES`: a single code, a comma-separated list, or an inclusive range such as `200-399`. The Slack text includes the status code or the network error code, and the URL without userinfo, query, or fragment, because a query can carry a key. The same label is used in logs and the history file. It does not include the body.

`PROBE_HOST` sets the `Host` header and the TLS server name, so a loopback probe can reach one virtual host. It must be a host name with an optional port, and it never changes the address that the URL guard checked. Certificate verification stays on.

`PROBE_SLOW_MS` defaults to 0, which disables it. Alert `slow` when the response headers took at least that long, connection and TLS included. A probe without a response neither alerts nor recovers `slow`.

`CERT_WARN_DAYS` defaults to 0, which disables it. With an `https` probe, alert `cert` when the served certificate expires in fewer days. It repeats at most once a day. A probe that received no certificate leaves the condition as it is, and an expired certificate already fails the probe.

`NGINX_TEST_ENABLED` defaults to false. When true, run `execFile(NGINX_BIN, ["-t"])` with an argument array and a timeout. Never use a shell string. Success is exit code 0. `nginx -t` writes "syntax is ok" to stderr on success. Ignore stderr on success. On failure, a Slack message may include stderr trimmed to 300 characters, without `[warn]`, `[notice]`, and `[info]` lines when another line remains. With no stderr, it names the timeout, the error code such as `ENOENT`, or the exit code. The history file stores only `ok: false`.

`NGINX_PID_FILE` empty means the pid check is off. When set, read the file and accept a single integer. A change from the previous pid emits `restart`. When a status URL emits a counter `restart` in the same cycle, the pid change is appended to that restart reason and does not post separately, because both describe one NGINX restart. For the same reason, counter restarts of status URLs on one origin in one cycle post one message that names the other paths. A missing, unreadable, or malformed file emits one configuration alert that names the cause. Do not signal the process.

## URL guard

Apply this check to every status URL and every probe URL before fetching.

- Protocol is `http:` or `https:`.
- No username or password in the URL.
- Hostname is `localhost`, `127.0.0.1`, or `::1`, including bracketed IPv6.
- Any other host is rejected unless `ALLOW_REMOTE_STATUS` or `ALLOW_REMOTE_PROBE` is true for that kind of URL.
- The allow flag does not permit redirects and does not permit userinfo.

Invalid configuration exits 1 before the first fetch.

## Slack

Accept only an `https` URL whose host is `hooks.slack.com` and whose path starts with `/services/`.

By default send one message per alert event. Use a short header prefixed with `[nginx]`, `MONITOR_NAME`, the target label, the UTC timestamp, and the reason. Do not include the webhook URL. `MONITOR_NAME` defaults to the host name, because every host watches the same loopback URL. Escape `&`, `<`, and `>` in the name, the target, and the reason, because Slack reads them as links and mentions and `nginx -t` stderr can echo config text.

Throttle key is `${target}::${kind}`. While a condition remains true, skip a send when the same key was sent inside `THROTTLE_DURATION_MS`. A recovery for that target and kind deletes the key, so a later incident sends immediately. Recovery messages are not throttled away. `restart` is an event, not a condition that stays true, so every restart sends and is never throttled. A crash loop still sends at most one restart per target per cycle.

`RECOVER_AFTER_SAMPLES` defaults to 3. A `stub_status` condition (`down`, `bad_status_page`, `dropped`, the four gauges, the two rates, and `stall`), the probe, `slow`, or `cert` recovers only after that many consecutive samples in which it is false. A sample in which it is true again restarts the count, and while the condition stays open its repeats are throttled. Without this, a value that flaps around a threshold sends an incident and a recovery every cycle, because each recovery clears the throttle. A switch between `down` and `bad_status_page` is not a recovery and is not held. `config_test`, the pid-file alert, and `lag` recover on the first good sample. If a recovery post fails and the condition is reopened, the next false sample sends the recovery again without a new hold.

`ALERT_AFTER_SAMPLES` defaults to 1. `down`, `bad_status_page`, the four gauges, the two rates, the probe, and `slow` alert only after that many consecutive samples in which they are true. `down` and `bad_status_page` share one count. A failed fetch ends every gauge and rate count. A condition that is already open does not wait again. `dropped`, `restart`, `stall`, `cert`, `config_test`, the pid-file alert, and `lag` ignore this setting: the first two are events that do not repeat, and `stall` has its own window.

A recovery message ends with how long the condition was open, measured from the alerting sample to the recovering one.

Kinds are `down`, `bad_status_page`, `dropped`, `active`, `waiting`, `reading`, `writing`, `stall`, `rate_high`, `rate_low`, `rate_anomaly`, `probe`, `slow`, `cert`, `config_test`, `restart`, `lag`, `summary`, and `test`. Use a stable target label derived from the URL, not from response data. `lag`, `summary`, and `test` use the fixed target `nginx-monitor`.

`SUMMARY_SCHEDULE` is empty by default, which disables the summary. When set, it is a five-field cron expression in `CRON_TIMEZONE`. The schedule only marks a summary as due, and the next cycle sends it through the same queue as an alert, never throttled. It is built from the history file and covers the last 24 hours: samples, peak active connections, requests, drops, restarts, probe results, skipped cycles, and open conditions. A missing summary tells the operator that the monitor or its webhook is broken. `RUN_ONCE` ignores the schedule.

The summary covers only cycles retained by `MAX_HISTORY` in the last 24 hours. It separates `down` and `bad_status_page` counts per URL, counts failed `nginx -t` and PID file checks, and reports the peak Slack queue size. Probe p95 and maximum latency use only measured times to response headers. Missing responses count as failures. The summary skips malformed entries.

`--test-slack` validates the configuration, posts one message of kind `test`, and exits 0, or 1 when the configuration is invalid or the post fails. It reads neither NGINX nor the history file. A healthy host posts nothing, so this is how an operator checks the webhook.

Slack failure is logged with its HTTP status or network error code, never the webhook, and does not crash the cycle. The history snapshot still records the sample.

A failed incident post is queued in memory and retried on the next cycle, oldest first, because an event such as `restart` or `dropped` is not built again. A newer incident for the same target and kind replaces the queued copy, except `restart`: every queued restart is kept and sent, with at most 10 per target, dropping the oldest. The whole queue is sent before the cycle's new events, oldest first, so a queued incident always precedes the recovery that closes it. While the incident is still undelivered its recovery waits. A late delivery skips the throttle and does not set the throttle key, because its condition may already be closed. A recovery or a release deletes the throttle key even when the recovery post fails, so the next incident is not throttled behind an undelivered recovery. A failed recovery post is not queued; the condition stays open so the next good cycle sends the recovery again. After the first failed post in a cycle, the remaining posts of that cycle are not attempted; they are queued or reopened the same way, so a dead webhook costs one `SLACK_TIMEOUT_MS` per cycle and does not push the cycle past the schedule. A retried message keeps the time the event happened and adds a `delivered late at <UTC time>` line. By default the queue is not persisted and is lost when the process exits.

## Status server

Match the pm2-monitor authorization behavior. Reimplement it here. Do not import pm2-monitor as a dependency.

- Bind `HOST` and `PORT`. Default `127.0.0.1` and `3032`.
- `GET /healthz` returns `{ "ok": true }` with no NGINX data and no token check. It returns 503 and `{ "ok": false }` when the running cycle started more than five minutes ago or the last cycle threw, for example because the history file cannot be written. NGINX being down does not change it.
- `GET /status` returns the history JSON. An optional `limit` query parameter (positive integer) returns only the newest `limit` snapshots; an absent, zero, or invalid limit returns the full history.
- An empty `STATUS_TOKEN` authorizes `/status` only when `HOST` is `127.0.0.1`, `::1`, or `localhost`. Any other host with an empty token answers 401 for `/status`.
- A configured token is compared as `Authorization: Bearer <token>` only. Hash both the header value and the expected value with SHA-256, then compare the digests with `timingSafeEqual`. Do not accept the token in a query string, a cookie, or a custom header.
- Other methods and paths answer 404.
- Responses set `Cache-Control: no-store`.
- Write history to a temporary file in the same directory, then rename it over `STATUS_LOG_FILE`. Remove the temporary file when the write or the rename fails. Store the JSON without indentation, because the whole file is rewritten every cycle. Keep at most `MAX_HISTORY` snapshots, newest first.
- A history snapshot contains the timestamp, per-URL counts, the elapsed seconds since the previous good sample (`null` on the first baseline), deltas, probe outcome booleans, status codes, durations, and certificate expiry times, config-test and pid-check booleans, the master pid when known, the skipped-cycle count since the previous completed cycle, the number of Slack messages still queued, and the open conditions as `{ target, kind, since }` entries. It does not contain the webhook, the token, response bodies, stderr, alert reasons, request URIs, or client addresses.

## Configuration parsing

Read `.env` through `dotenv` without overriding variables that are already set.

- Strings are trimmed. An empty string uses the default.
- Lists split on commas, then trim, then drop empty items.
- Booleans accept `1`, `true`, `yes`, and `on`, case-insensitive. Anything else set in the environment is false. An unset variable uses the default.
- Numbers must be finite and greater than or equal to 0. Decimals are accepted. Anything else uses the default, except a required URL. `PORT` must also be an integer no greater than 65535, or it uses the default. `STATUS_TIMEOUT_MS`, `PROBE_TIMEOUT_MS`, and `SLACK_TIMEOUT_MS` must also be greater than 0 and at most 2147483647, the `setTimeout` limit, or they use the default. A `PROBE_SLOW_MS` that is not below the probe timeout, and `CERT_WARN_DAYS` without an `https` probe, add a startup warning.
- A set value that is replaced by a default, and a boolean that is neither a true word nor `0`, `false`, `no`, or `off`, adds one startup warning with the variable name and the value used. The warning does not repeat the rejected value.
- `CRON_SCHEDULE` has exactly five fields. node-cron also accepts a seconds field, which would poll NGINX more than once a minute, so a six-field expression fails validation. Validate the expression with `cron.validate` before starting.

Defaults are the values in [.env.example](.env.example) and the table in the README. Do not invent a second set.

## Tests

Use `node:test` and `node:assert/strict`. No test runner dependency. Tests must pass without NGINX, Slack, or a network listener except where a test binds `127.0.0.1` to an ephemeral port. `integration/` is outside `npm test`. CI runs it against an NGINX container that uses the example `stub_status` location, and it checks a real drop, a stop, and a restart.

Cover at least:

- The official `stub_status` sample, extra whitespace including repeated spaces and tabs inside a line, and an HTML body rejected as a bad page.
- Deltas for a quiet interval, a dropped interval, and a counter reset.
- URL acceptance for loopback, rejection for a public host, rejection for userinfo, and acceptance of a public host only when the matching allow flag is set.
- Probe status matching for `200-399` and for a comma-separated list.
- Throttle: a repeat inside the window is skipped, recovery deletes the key, and the next incident sends. A second restart inside the window still sends.
- Slack retry: one failed post defers the rest of the cycle, a failed restart is retried with its original time, a second restart does not replace a queued one, the restart queue is capped, and a queued incident is sent before its recovery.
- Authorization: loopback with no token, non-loopback with no token, a matching bearer token, a wrong bearer token, and a token supplied only as a query string.
- Status history slicing with an optional `limit` query parameter.
- Graceful shutdown stops the cron timer, waits for a running cycle, then closes the server. A cycle still running at the wait limit does not block the close. A signal during the first sample does not start the cron timer.
- Recovery hold: a flapping condition sends one incident and no recovery until `RECOVER_AFTER_SAMPLES` false samples in a row, a true sample restarts the count, and a reopened condition recovers on the next false sample.
- A counter restart and a pid change in the same cycle post one restart message.
- Reading and writing thresholds alert the same way as active and waiting, and a threshold of 0 disables them.
- Stall own-request counts follow the status URL origin, so a status fetch to a different origin is not quiet traffic for this URL. A probe on another port or scheme of the same host is.
- A skipped cycle is counted, the next completed cycle alerts `lag` when the count reaches the minimum, and a later cycle with no skips recovers.
- A snapshot records open conditions, the undelivered count, and skipped cycles, without the webhook or alert text.
- Stall detection stays quiet before the first busy sample and when the feature is disabled, treats the monitor's own requests as quiet, and restarts the consecutive count after a `down` sample.
- A `down` reason names its cause, a probe label has no query, a Slack failure is described without the webhook, a replaced configuration value warns by name, and a failed history write leaves no temporary file.
- Incident confirmation: one failed sample does not alert when `ALERT_AFTER_SAMPLES` is 2, `down` and `bad_status_page` share the count, and `dropped` does not wait.
- Restore: baseline, missed cycles, pid, and open conditions come back, disabled checks do not, and old or malformed snapshots are ignored.
- `/healthz` fails for a stuck cycle and for a cycle that threw.
- Restarts on one origin merge, and ordered fetches reach one origin one at a time.
- Rates alert above the maximum and below the minimum, and 0 disables them.
- The probe sends `PROBE_HOST`, verifies the certificate against it, and reports the expiry. `slow` stays open while the probe gets no response, and `cert` repeats daily.
- A due summary is sent once, survives a failed post, and counts only the last 24 hours.
- A gap between accepts and handled that closes on a recheck does not alert, and one that stays does.
- An `nginx -t` failure names its cause and is not hidden behind warnings. A pid-file alert names its cause.
- `--test-slack` sends one message and reports a failure without the webhook.
- `start` serves health, survives an unreadable history file, and stops the cycle and summary schedules.

Do not add a test that calls `hooks.slack.com`.

## Documentation

Any behavior change updates `README.md`, `README.ko.md`, `AGENTS.md`, `AGENTS.ko.md`, and `.env.example` in the same change when the contract changed. Code comments explain a constraint that the code itself does not show. They do not restate the README.

Examples under `examples/` are configuration the operator copies. They are not installed by the program.

The systemd example uses `Restart=on-failure`, an unprivileged `User=`, `NoNewPrivileges=true`, and `ProtectSystem=strict`. `StateDirectory=` with a matching `WorkingDirectory=` gives the history file a writable place. The PM2 example is optional and names the process `nginx-monitor`.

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

## Commits and pull requests

End every commit and squash merge message with a blank line followed by this trailer.

    Co-authored-by: Codex <codex@openai.com>

Write commit subjects in English, in the imperative, with a short body that says why. Keep a commit focused.

Do not commit `.env`, `status-history.json`, `node_modules`, or a real webhook. Do not weaken the URL guard, the token comparison, or the redirect rule to make a demo easier.
