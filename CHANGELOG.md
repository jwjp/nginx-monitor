# Changelog

## v0.10.0

- Configure independent named probes, timeouts, response checks, latency thresholds and availability targets.
- Mute notifications for a limited duration, resume with a sample summary and include optional troubleshooting hints and runbooks.
- Separate observed failures, maintenance and missing samples. Compare UTC weekdays and weekends separately.
- Track monitor resource use and guard versioned state. Keep reading v0.6 snapshots. Back up state before upgrading or rolling back.
- Exercise transport failures, memory and socket usage, Linux service installation and recovery in CI.
- Publish native Linux amd64 and arm64 images with signatures, provenance, checksums and SBOMs.

The intermediate roadmap milestones ship together. Existing environment settings remain supported. New alerts are opt-in. CSV consumers should select the aggregate row by the target field and read columns by name.

## v0.6.0

First packaged release with Slack retry checkpoints, local NGINX and probe monitoring, Docker deployment and UTC reports.
