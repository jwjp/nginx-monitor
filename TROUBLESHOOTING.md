# Troubleshooting

| Symptom | First checks |
|---|---|
| No Slack alerts | Check `npm run mute:status`, scheduled maintenance and queued incidents. Use `npm run test:slack` only when an actual message is appropriate. |
| HTTP 401 on /status | Supply the configured Bearer token in the Authorization header. Never put it in the URL. |
| HTTP 503 on /healthz | Check cycle duration, free space, state directory permissions and the service journal. |
| Status page fails | Compare loopback listener and location with examples/nginx-stub-status.conf. Check the container network namespace. |
| TLS probe fails | Check the host override, trust chain and certificate dates. Keep verification enabled. |
| Partial report | Compare cadence with MAX_SAMPLE_GAP_SECONDS and confirm .daily has accumulated observations. |
| Service refuses to start | Confirm there is one writer per history path, run config:check and verify ownership of secret files. |
| Installed service ignores changes | Edit /etc/nginx-monitor/monitor.env and restart the service. Shell variables and Docker env_file values take precedence over .env. |

Keep a protected backup of the state directory before changing versions. An unsupported schema requires a compatible binary or a matching backup.
