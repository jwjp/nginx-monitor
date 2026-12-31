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

Slack 알림 예시

```text
CRITICAL [nginx] web-01 API https://127.0.0.1/health as api.example.org probe
2026-12-31T09:00:00.000Z
502 API https://127.0.0.1/health as api.example.org
Suggested checks: Possible upstream failure. Check the application and listening port.
```

오픈소스 NGINX를 위한 작은 Slack 워치독입니다. 로컬 [`stub_status`](https://nginx.org/en/docs/http/ngx_http_stub_status_module.html) 페이지를 주기적으로 읽고, 필요하면 NGINX를 통해 최대 8개 URL을 확인한 뒤, 연결을 버리거나 응답이 멈추거나 설정한 한계를 넘으면 Slack으로 알립니다.

운영 방식은 [pm2-monitor](https://github.com/jwjp/pm2-monitor)와 같습니다. Node.js 프로세스 하나, 환경 변수, cron 스케줄, 반복을 줄인 Slack 알림, 루프백 JSON 상태 엔드포인트입니다.

기본 문서는 영어입니다. [English README](README.md)

## 상태

Node.js 런타임은 [AGENTS.md](AGENTS.md)의 동작 계약을 구현합니다. [AGENTS.ko.md](AGENTS.ko.md)는 검토용 한국어 사본입니다. 두 파일이 다르면 영어 파일이 우선합니다.

## 이 형태를 고른 이유

오픈소스 NGINX는 운영자가 먼저 볼 카운터를 루프백 페이지로 제공합니다. 활성 연결, 수락한 연결, 처리한 연결, 요청 수, 그리고 읽는 중·쓰는 중·대기 중인 연결 수입니다. `accepts`가 `handled`보다 빨리 늘면 NGINX가 연결을 버리고 있습니다. 보통 `worker_connections`나 열 수 있는 파일 수 한계에 닿았다는 뜻이고, 사용자 제보보다 먼저 나타납니다.

`stub_status`는 NGINX에서 `pm2 jlist`에 해당하는 지점입니다. 이 워치독은 그 페이지를 일정마다 읽고 변화만 알립니다.

이미 Prometheus를 쓰는 호스트는 [nginx-prometheus-exporter](https://github.com/nginx/nginx-prometheus-exporter)를 유지하면 됩니다. nginx-monitor는 pm2-monitor와 같은 작은 Slack 경로입니다.

액세스 로그와 에러 로그는 읽지 않습니다. 그 줄에는 요청 URI와 클라이언트 주소가 들어 있고, 로그 파이프라인은 다른 제품입니다. NGINX Plus API도 호출하지 않습니다. NGINX를 리로드하거나 재시작하지도 않습니다.

pm2-monitor가 PM2 아래에서 도는 이유는 그 호스트가 이미 PM2를 쓰기 때문입니다. NGINX 호스트는 그렇지 않은 경우가 많습니다. `npm start`는 Node를 직접 실행합니다. 기본 감독 프로세스는 systemd입니다. PM2 ecosystem 파일은 pm2-monitor를 이미 돌리는 머신용으로만 선택 사항입니다.

pm2-monitor의 기본 스케줄은 `America/New_York`의 평일 업무 시간입니다. 그 값은 운영자 취향입니다. nginx-monitor의 기본값은 UTC로 하루 종일 1분마다입니다. 웹 서버는 밤에도 봐야 합니다.

## 각 사이클이 보는 것

스케줄마다 런타임은 다음을 합니다.

- `stub_status`를 가져옵니다. 가져오기 실패, 리다이렉트, 200이 아닌 응답, 시간 초과, 너무 큰 본문은 다운 알림입니다. 알림에는 `HTTP 403`, `ECONNREFUSED`, 시간 초과 같은 원인이 들어갑니다. 200이지만 `stub_status`가 아닌 본문은 잘못된 페이지 알림입니다. 다음 정상 샘플은 그 조건의 복구 알림입니다.
- 이전 정상 샘플과 카운터를 비교합니다. 카운터가 뒤로 가면 NGINX가 재시작된 것입니다. 그 샘플을 새 기준점으로 삼고 재시작을 알립니다.
- 한 구간에서 수락한 연결이 처리한 연결보다 `DROPPED_CONNECTIONS_MIN` 이상 많으면 알립니다. 바쁜 NGINX는 연결을 수락으로 센 다음 잠시 뒤에 처리로 세므로, 알리기 전에 페이지를 다시 읽습니다.
- 활성, 대기, reading, writing 연결이 운영자가 정한 한계를 넘으면 알립니다. 네 가지 모두 기본값은 꺼짐입니다. 쓸모 있는 숫자는 `worker_processes`와 `worker_connections`에 달려 있습니다.
- 설정했다면 각 프로브 URL을 한 번 요청하고, 리다이렉트, 전송 오류, 허용 범위 밖의 상태이면 알립니다. 리다이렉트는 상태 코드가 기본값 `200-399` 안에 있어도 실패입니다.
- 설정했다면 그 프로브가 느리거나 인증서 만료가 가까울 때 알립니다. 인증서 알림은 하루에 최대 한 번 반복합니다.
- 설정했다면 초당 요청 수가 최대값 이상이거나 최소값보다 작을 때 알립니다.
- 설정했다면 `nginx -t`를 실행하고 마스터 pid 파일을 읽습니다. 둘 다 기본값은 꺼짐이라 root 없이 돌 수 있습니다. 실패 알림에는 `[emerg]` 줄이나 `ENOENT` 같은 원인을 적습니다.
- 이전 사이클이 아직 도는 동안 다음 사이클이 오면 건너뛴 것으로 셉니다. 건너뛴 횟수가 `SKIPPED_CYCLES_MIN`에 닿으면, 그다음에 끝나는 사이클이 `lag`를 알립니다. 기본값은 1이고 `0`이면 꺼집니다. 건너뛴 사이클 자체는 Slack을 호출하지 않습니다.
- 샘플을 로컬 이력 파일에 추가하고, 그 파일을 루프백에서 제공합니다. 스냅샷에는 건너뛴 사이클 수, 아직 큐에 있는 Slack 메시지 수, 열린 조건도 들어갑니다.

계속 참인 조건은 반복 알림을 줄입니다. 복구되면 그 제한을 지워서, 다음 사건은 바로 알립니다. 재시작은 조건이 아니라 사건이므로 매번 알립니다. pid 검사가 켜져 있으면 pid 변경은 두 번째 메시지로 보내지 않고 카운터 재시작 메시지에 덧붙입니다.

상태 조건과 프로브는 정상 샘플이 `RECOVER_AFTER_SAMPLES`번 연속된 뒤에만 복구됩니다. 기본값은 3입니다. 그래서 임계값 근처를 오가는 값은 알림을 한 번 보내고, 반복은 억제 간격을 따르며, 값이 안정된 뒤 복구를 한 번 보냅니다. 첫 정상 샘플에서 바로 복구하려면 `1`로 둡니다. `nginx -t`, pid 파일 알림, `lag`는 항상 첫 정상 샘플에서 복구됩니다.

기본값에서는 실패 샘플 하나로도 알립니다. `ALERT_AFTER_SAMPLES=2`로 두면 1분짜리 순간 장애를 무시합니다. 가져오기 실패, 연결 임계값, 프로브는 나쁜 샘플이 두 번 연속될 때만 알립니다. 버려진 연결과 재시작은 항상 바로 알립니다. 복구 메시지에는 조건이 열려 있던 시간이 들어갑니다.

모니터를 재시작하면, 마지막 스냅샷이 한 시간 이내일 때 이력 파일에서 이어갑니다. 그 사이에 일어난 복구나 NGINX 재시작도 알립니다. 아직 참인 조건은 한 번 더 전송됩니다.

Slack이 사건 메시지 전송을 거절하거나 시간 초과가 나면 알림을 메모리에 두고 다음 사이클에 다시 보냅니다. 원래 시각을 유지하고 `delivered late at` 줄을 덧붙입니다. 그 사이클에 조건이 아직 참이면 새 알림이 큐의 알림을 대신하고 새 시각을 씁니다. 재시작은 합치지 않으며, 대상별로 최대 10개까지 전달을 기다립니다. 전송이 한 번 실패하면 그 사이클의 나머지 전송도 기다리므로, Slack에 닿지 않아도 샘플링이 느려지지 않습니다. 실패한 복구 메시지는 큐에 넣지 않습니다. 다음 정상 사이클이 복구 메시지를 새로 보내고, 그보다 먼저 조건이 다시 생기면 새 사건은 반복 억제 시간을 기다리지 않고 알립니다. 기본적으로 큐는 프로세스가 재시작되면 사라집니다.

한 사이클을 마치면 NGINX가 다운이어도 프로세스는 성공으로 끝냅니다. 다운은 Slack 알림이지, 프로세스 실패가 아닙니다. 알리려는 조건 때문에 systemd가 재시작을 반복하지 않게 하려는 목적입니다. `RUN_ONCE=true`는 스모크 테스트용 1회 실행입니다. `SIGINT`나 `SIGTERM`을 받으면 cron 스케줄을 멈추고, 실행 중인 사이클을 최대 30초 기다린 뒤 상태 서버를 닫고 정상 종료합니다.

## 요구 사항

- Node.js 22 이상
- `http_stub_status_module`이 포함된 오픈소스 NGINX (현재 배포 패키지에는 들어 있습니다)
- localhost만 허용하는 `stub_status` location
- Slack Incoming Webhook URL
- 지원 운영 체제는 Linux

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

모듈과 페이지 확인:

```bash
nginx -V 2>&1 | grep http_stub_status_module
curl -sS http://127.0.0.1/nginx_status
```

정상적인 페이지는 이런 모양입니다.

```text
Active connections: 3
server accepts handled requests
 1200 1200 3560
Reading: 0 Writing: 1 Waiting: 2
```

`Active connections`에는 대기 연결이 포함됩니다. `accepts`, `handled`, `requests`는 NGINX가 시작된 뒤의 누적값입니다. 자원 한계로 연결을 버리지 않는 한 `accepts`와 `handled`는 같습니다. `Reading`은 요청 헤더를 읽는 중, `Writing`은 응답을 보내는 중, `Waiting`은 유휴 keepalive입니다.

## 설정

설정 계약은 [.env.example](.env.example)입니다. 실제 값은 `.env` 또는 프로세스 환경 변수에 둡니다. 프로세스 환경 변수가 `.env`보다 우선합니다.

```env
SLACK_WEBHOOK_URL=https://hooks.slack.com/services/YOUR/WEBHOOK/URL
```

모든 메시지는 `[nginx]`와 `MONITOR_NAME`으로 시작하므로 여러 호스트가 한 채널을 써도 구분됩니다. 기본값은 호스트 이름입니다.

NGINX가 정상이면 아무 메시지도 보내지 않습니다. 첫 사건이 나기 전에 웹훅을 확인하려면 테스트 메시지를 하나 보냅니다. Slack이 받지 않으면 1로 종료합니다.

```bash
npm run test:slack
```

`ACTIVE_CONNECTIONS_THRESHOLD=2,800`처럼 쓸 수 없는 값은 기본값으로 대체됩니다. 시작 로그가 그 변수 이름을 경고하고 적용된 임계값을 보여줍니다.

연결 한계는 NGINX 설정에서 나옵니다. 워커 4개와 `worker_connections 1024`이면 용량은 4096입니다. 활성 연결 경고의 시작점으로 용량의 약 70퍼센트를 쓸 수 있습니다.

```env
ACTIVE_CONNECTIONS_THRESHOLD=2800
WAITING_CONNECTIONS_THRESHOLD=2000
READING_CONNECTIONS_THRESHOLD=0
WRITING_CONNECTIONS_THRESHOLD=0
```

임계값 `0`은 그 알림을 끕니다. 연결 하나가 버려지는 것만으로도 시끄럽다면 `DROPPED_CONNECTIONS_MIN`을 올립니다. `SKIPPED_CYCLES_MIN=0`이면 사이클이 겹친 알림을 끕니다.

루프백으로 특정 가상 호스트를 확인하려면 `PROBE_HOST`에 이름을 적습니다. 요청은 그대로 `PROBE_URL`의 주소로 가고, 인증서는 그 이름으로 검증합니다.

```env
PROBE_URL=https://127.0.0.1/health
PROBE_HOST=www.example.com
PROBE_SLOW_MS=2000
CERT_WARN_DAYS=14
```

`SUMMARY_SCHEDULE=0 9 * * *`로 두면 매일 아침 최근 24시간 요약을 이력 파일에서 만들어 보냅니다. 요약이 오지 않으면 모니터나 웹훅이 고장 난 것입니다.

요약은 최근 24시간 중 `MAX_HISTORY`에 남아 있는 사이클만 집계합니다. URL별로 `down`과 `bad_status_page` 횟수를 구분하고, `nginx -t`와 PID 파일 검사 실패 횟수, Slack 전송 대기 건수의 최댓값을 표시합니다. 프로브 응답 시간의 95백분위수(p95)와 최댓값은 응답 헤더를 받은 경우에만 계산합니다. 응답이 없으면 실패로 집계합니다. 잘못된 이력 항목은 건너뜁니다.

조용한 시간대가 의도된 경우에만 스케줄을 좁힙니다.

```env
CRON_SCHEDULE=*/1 8-19 * * 1-5
CRON_TIMEZONE=America/New_York
```

## 설정 참고

| 변수 | 기본값 | 설명 |
| --- | --- | --- |
| `SLACK_WEBHOOK_URL` | 필수 | Slack Incoming Webhook URL. |
| `MONITOR_NAME` | 호스트 이름 | 모든 Slack 메시지에 표시할 이름. |
| `STATUS_URL` | `http://127.0.0.1/nginx_status` | `stub_status` URL. |
| `STATUS_URLS` | 비어 있음 | 추가 `stub_status` URL. 쉼표로 구분합니다. |
| `ALLOW_REMOTE_STATUS` | `false` | 루프백이 아닌 상태 URL을 허용합니다. |
| `STATUS_TIMEOUT_MS` | `5000` | 상태 페이지 요청 시간 제한. `0`이나 2147483647보다 큰 값은 기본값을 씁니다. |
| `CRON_SCHEDULE` | `* * * * *` | 다섯 필드 node-cron 스케줄. 초 필드는 거절합니다. |
| `CRON_TIMEZONE` | `UTC` | 스케줄에 쓰는 시간대. 알림 시각은 UTC입니다. |
| `SKIPPED_CYCLES_MIN` | `1` | 이후 사이클이 이 횟수 이상 건너뛴 것을 보면 알립니다. `0`이면 꺼집니다. |
| `ACTIVE_CONNECTIONS_THRESHOLD` | `0` | 활성 연결 알림. `0`이면 꺼집니다. |
| `WAITING_CONNECTIONS_THRESHOLD` | `0` | 대기 연결 알림. `0`이면 꺼집니다. |
| `READING_CONNECTIONS_THRESHOLD` | `0` | reading 연결 알림. `0`이면 꺼집니다. |
| `WRITING_CONNECTIONS_THRESHOLD` | `0` | writing 연결 알림. `0`이면 꺼집니다. |
| `DROPPED_CONNECTIONS_MIN` | `1` | 한 구간에서 버려진 연결의 최소 개수. `0`이면 꺼집니다. |
| `REQUEST_STALL_ENABLED` | `false` | 모니터 자신의 조회와 프로브만큼만 요청 카운터가 움직이면 알립니다. |
| `REQUEST_STALL_WINDOWS` | `5` | 정체 알림에 필요한 연속된 조용한 정상 샘플 수. |
| `REQUEST_RATE_MAX` | `0` | 초당 요청 수가 이 값 이상이면 알립니다. `0`이면 꺼집니다. |
| `REQUEST_RATE_MIN` | `0` | 초당 요청 수가 이 값보다 작으면 알립니다. `0`이면 꺼집니다. |
| `PROBE_URL` | 비어 있음 | NGINX를 통해 요청할 URL. |
| `PROBE_HOST` | 비어 있음 | 프로브의 `Host` 헤더와 TLS 서버 이름. 포트를 붙일 수 있는 호스트 이름. |
| `PROBE_SLOW_MS` | `0` | 프로브가 이 시간 이상 걸리면 알립니다. `0`이면 꺼집니다. |
| `CERT_WARN_DAYS` | `0` | `https` 프로브의 인증서가 이 일수 안에 만료되면 알립니다. `0`이면 꺼집니다. |
| `PROBE_TIMEOUT_MS` | `5000` | 프로브 시간 제한. 상태 페이지 시간 제한과 같은 범위입니다. |
| `ALLOW_REMOTE_PROBE` | `false` | 루프백이 아닌 프로브 URL을 허용합니다. |
| `PROBE_ACCEPTED_STATUSES` | `200-399` | 허용 프로브 상태. 목록 또는 양 끝 포함 범위. |
| `NGINX_TEST_ENABLED` | `false` | 매 사이클에 `nginx -t`를 실행합니다. |
| `NGINX_BIN` | `nginx` | `nginx -t`에 쓸 실행 파일. |
| `NGINX_PID_FILE` | 비어 있음 | 마스터 pid 파일. 흔히 `/run/nginx.pid`. |
| `THROTTLE_DURATION_MS` | `900000` | 같은 조건의 반복 알림 최소 간격. |
| `ALERT_AFTER_SAMPLES` | `1` | 가져오기 실패, 연결 임계값, 프로브가 알리기 전에 필요한 연속 실패 샘플 수. 1 이상의 정수. |
| `RECOVER_AFTER_SAMPLES` | `3` | 상태 조건이나 프로브가 복구되기 전에 필요한 연속 정상 샘플 수. 1 이상의 정수. |
| `SLACK_TIMEOUT_MS` | `10000` | Slack 요청 시간 제한. 상태 페이지 시간 제한과 같은 범위입니다. |
| `SUMMARY_SCHEDULE` | 비어 있음 | 24시간 요약을 보낼 다섯 필드 cron 스케줄. `CRON_TIMEZONE` 기준입니다. |
| `RUN_ONCE` | `false` | 한 사이클만 실행하고 종료합니다. |
| `WEB_ENABLED` | `true` | 상태 HTTP 엔드포인트를 켭니다. |
| `HOST` | `127.0.0.1` | 상태 엔드포인트 바인드 주소. |
| `PORT` | `3032` | 상태 엔드포인트 포트. 65535 이하의 정수여야 합니다. |
| `STATUS_LOG_FILE` | `./status-history.json` | 런타임 상태 이력 파일. |
| `MAX_HISTORY` | `1440` | 보관할 상태 스냅샷 수. |
| `STATUS_TOKEN` | 비어 있음 | `/status`용 Bearer 토큰. `HOST`가 루프백이 아니면 필수입니다. |

## 상태 엔드포인트

런타임이 켜지면 다음을 제공합니다.

```text
GET /healthz
GET /status
```

`/healthz`는 `{ "ok": true }`만 반환하고 NGINX 정보는 주지 않습니다. 사이클이 5분 넘게 돌고 있거나 마지막 사이클이 실패했으면(예: 이력 파일을 쓸 수 없을 때) 503을 반환합니다. 외부 점검을 여기에 연결하면 모니터 자신의 고장을 알 수 있습니다. `/status`는 이력 파일을 반환합니다. 선택 사항인 `limit` 쿼리 매개변수(예: `GET /status?limit=10`)를 주면 최신 N개의 스냅샷만 반환합니다.

기본 바인드는 `127.0.0.1:3032`입니다. pm2-monitor와 포트를 하나 비워 둔 값입니다. 이 루프백 바인드에서 `STATUS_TOKEN`이 비어 있으면 로컬 호출을 허용합니다. `HOST`가 그 외의 값이면 `STATUS_TOKEN`을 설정하기 전까지 `/status`는 닫혀 있습니다.

```bash
curl -H "Authorization: Bearer $STATUS_TOKEN" http://127.0.0.1:3032/status
curl -H "Authorization: Bearer $STATUS_TOKEN" http://127.0.0.1:3032/status?limit=10
```

토큰은 `Authorization` 헤더로만 받습니다.

## 예시

운영자 설정은 `examples/`에 있습니다. 프로그램이 이 파일을 설치하지는 않습니다.

- `examples/nginx-stub-status.conf`는 localhost `stub_status` location입니다.
- `examples/nginx-monitor.service`는 systemd 유닛입니다.
- `examples/ecosystem.config.cjs`는 선택적 PM2 프로세스이며 이름은 `nginx-monitor`입니다.

## 실행

```bash
npm install
npm test
npm run check
npm start
```

`npm start`는 `node nginx-monitor.js`를 실행합니다. PM2가 필요하지 않습니다. `npm test`는 `node --test`를 쓰며 Slack이나 NGINX를 호출하지 않습니다.

문서에 적은 감독 프로세스는 systemd입니다. 저장소가 `/opt/nginx-monitor`에 있을 때:

```bash
sudo useradd --system --shell /usr/sbin/nologin nginx-monitor
cd /opt/nginx-monitor && sudo npm ci --omit=dev
sudo cp .env.example .env
sudo chmod 600 .env   # 그다음 SLACK_WEBHOOK_URL을 설정합니다
sudo npm run test:slack
sudo cp examples/nginx-monitor.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now nginx-monitor
```

예시 유닛은 `Restart=on-failure`와 권한 없는 사용자를 쓰고, 이력 파일을 쓰는 `/var/lib/nginx-monitor`를 뺀 파일 시스템을 읽기 전용으로 둡니다. `nginx -t`는 NGINX 로그와 키를 열기 위해 보통 root가 필요하므로, 이 유닛에서는 `NGINX_TEST_ENABLED`를 꺼 둡니다. NGINX가 다운된 것이 프로세스의 실패 종료가 되면 안 됩니다.

이미 PM2를 쓰는 호스트에서는 선택적 ecosystem 파일이 같은 Node 프로세스를 `nginx-monitor`라는 이름으로 감독할 수 있습니다.

## v0.10.0 운영 안내

- 기존 웹훅 비밀 파일의 절대 경로를 준비해 `npm run setup`을 실행하거나 .env.example을 확인하세요. 기존 .env는 덮어쓰지 않습니다. `npm run migrate`는 검토용 .env.migrated를 만듭니다. 설치 버전은 `node nginx-monitor.js --version`, 최신 버전은 `npm run version:check`로 확인합니다.
- PROBE_URL, PROBE_URLS, PROBE_HOSTS 대신 [examples/probes.json](examples/probes.json)을 복사해 `PROBE_CONFIG_FILE`에 지정합니다. 최대 8개가 공통 설정을 상속하며 name, host, expectedStatus, expectedBody, expectedType, expectedHeader, slowMs, timeoutMs, certWarnDays, slo를 개별 지정할 수 있습니다. 루프백 제한과 리다이렉트 금지는 유지합니다. 이름이 바뀌면 새 대상으로 집계합니다.
- `npm run mute -- --duration 30m --reason maintenance`로 1분부터 30일까지 Slack을 중지합니다. 단위는 m, h, d입니다. `npm run mute:status`와 `npm run unmute`도 서비스와 같은 이력 경로 및 계정으로 실행하세요. 사유는 비공개 .mute 파일에 저장합니다. 수집은 계속하며 해제 감지 후 요약을 보냅니다. Docker에서는 `node nginx-monitor.js --mute --duration 30m`을 사용합니다. 예약 점검도 적용됩니다.
- `ALERT_AFTER_SECONDS=0`은 지연을 추가하지 않습니다. 양수이면 상태 페이지와 프로브 실패에 경과 시간 조건을 추가합니다. 시계가 뒤로 가면 시간과 카운터 기준을 재설정합니다. SIGHUP은 경고가 있는 설정을 거부합니다. 점검 제안은 `ALERT_HINTS=false`가 기본입니다. `RUNBOOK_URL`, `RUNBOOK_PROBE_URL`, `RUNBOOK_CERT_URL`은 쿼리 없는 HTTPS 주소를 받습니다.
- `MONITOR_RSS_MB`, `MONITOR_CPU_PERCENT`, `MONITOR_LOOP_DELAY_MS`는 기본 0으로 꺼집니다. CPU는 한 코어를 100%로 계산합니다. 이벤트 루프는 20ms 타이머의 최대 초과 지연을 측정합니다. 시간대 학습은 UTC 평일과 주말을 구분합니다.
- `SLO_PERCENT` 또는 프로브별 slo로 가용성 목표를 설정합니다. 0은 해제입니다. 다음 수집까지 간격이 `MAX_SAMPLE_GAP_SECONDS`(기본 180초) 이하일 때만 앞선 상태로 시간을 집계합니다. 긴 공백과 미관측 시간은 미확인으로 분리합니다. 시간 기반 가용성에서 점검은 제외합니다. 관측률 95% 미만은 partial입니다. 잔여 허용 시간은 관측 시간에 허용 실패 비율을 곱하고 장애 시간을 뺀 값입니다. 음수는 초과를 뜻합니다. 기존 샘플 통계는 all 행에 남습니다.
- 상태 레코드는 스키마 버전 1이며 버전 없는 기존 배열도 읽습니다. 롤백 전에 중지하고 설정, 이력, 큐, 음소거 및 일별 파일을 함께 백업하세요. 가속 장애 검사는 `npm run test:soak`, Linux 강제 종료 검사는 `node integration/crash.mjs`로 실행합니다.

### Linux 서비스와 서명 이미지

시스템 Node 22 이상, npm, .env를 준비한 신뢰할 수 있는 체크아웃에서 `sudo sh scripts/service.sh install`을 실행합니다. 새 체크아웃에서 update, 직전 설치로 복귀하려면 rollback, 관리 서비스 제거는 uninstall을 사용합니다. :service로 끝나는 npm 명령도 지원합니다. 설치 위치는 /etc/nginx-monitor/monitor.env, /opt/nginx-monitor/releases, /var/lib/nginx-monitor입니다. nginx-monitor 계정에서 읽을 수 있는 절대 경로를 사용하세요. 제거 시 설정, 릴리스와 데이터는 남습니다.

v0.10.0은 아래의 이전 단일 플랫폼 배포 방식을 대체합니다. Linux amd64와 arm64에서 `ghcr.io/jwjp/nginx-monitor:v0.10.0`을 사용하세요. 배포 전 릴리스 다이제스트를 검증합니다. 릴리스에 각 플랫폼별 체크섬과 CycloneDX SBOM을 첨부합니다. [문제 해결](TROUBLESHOOTING.md), [변경 이력](CHANGELOG.md), [보안 신고](SECURITY.md)를 참고하세요.

```sh
IMAGE=ghcr.io/jwjp/nginx-monitor:v0.10.0
gh attestation verify "oci://$IMAGE" --repo jwjp/nginx-monitor
cosign verify --certificate-identity https://github.com/jwjp/nginx-monitor/.github/workflows/release.yml@refs/heads/main --certificate-oidc-issuer https://token.actions.githubusercontent.com "$IMAGE"
```

## v0.6.0 운영 안내

`npm run config:check`는 오프라인 설정 검증, `npm run doctor`는 파일 권한과 HTTP 검사에 사용합니다. pm2-monitor와 같이 `npm run dry-run`은 Slack 전송과 이력 기록 없이 HTTP를 확인하고 `npm run once`는 실제 한 주기를 실행합니다. `npm run status`는 최근 저장된 상태를 보여 줍니다. 최소 실행 이미지에서는 `node nginx-monitor.js --doctor`, `--config-check`, `--status`, `--report`를 직접 실행하세요.

Linux에서는 같은 네트워크 네임스페이스 내 이력 절대 경로별로 추상 소켓을 점유해 중복 실행을 막습니다. 인스턴스마다 별도 쓰기 디렉터리를 사용하세요. 이력이 손상되거나 사라지면 직전 정상본인 `.bak`을 읽습니다. 큐 영속화 시 `.queue` 파일에 전송 전에 기록하고 성공할 때마다 갱신합니다. 응답 확인 중 중단되면 메시지가 중복될 수 있습니다. Slack 429 응답의 Retry-After 초만큼 전송을 미룹니다. 최대 하루이며 메모리에서만 유지합니다.

모니터에 SIGHUP을 보내면 다음 주기 전에 .env를 재검증합니다. 프로세스 환경변수가 우선합니다. 대상과 임계치는 실행 중 변경할 수 있습니다. 스케줄, 서버 바인딩, 인증 정보, 이력 위치, 큐 모드 변경은 재시작하세요. 재검증 실패 시 기존 설정을 유지합니다. Docker env_file 변경은 컨테이너를 다시 생성해야 합니다.

| 옵션 | 기본값 | 동작 |
|---|---|---|
| `SLACK_WEBHOOK_URL_FILE`, `STATUS_TOKEN_FILE` | 비어 있음 | /run/secrets 아래 Docker secret 등 비공개 파일에서 한 줄을 읽습니다. 해당 직접 입력 변수는 비워 두세요. |
| `STATUS_REQUESTS_PER_MINUTE` | 0 | 접속 주소별 /status 분당 요청을 제한합니다. 인증 실패를 포함하고 건강 확인은 제외합니다. 0이면 끕니다. |
| `CONNECTION_CAPACITY`, `CAPACITY_WARN_PERCENT` | 0, 85 | 설정한 용량 대비 활성 연결 비율을 추정합니다. 용량 0이면 끕니다. 업스트림 소켓은 포함하지 않습니다. |
| `MIN_WORKERS`, `NGINX_WATCH_FILE` | 0, 비어 있음 | Linux 호스트에서 마스터 PID의 자식 워커 수와 교체를 확인하고 지정 파일 하나의 변경을 감지합니다. |
| `DNS_NAME`, `DNS_EXPECTED_IPS` | 비어 있음 | A 또는 AAAA 응답이 하나 이상 필요하며 모든 주소가 쉼표로 구분한 목록에 있어야 합니다. |
| `PROBE_EXPECT_BODY`, `PROBE_EXPECT_CONTENT_TYPE`, `PROBE_EXPECT_HEADER` | 비어 있음 | 모든 프로브에 UTF-8 부분 문자열, 매개변수를 제외한 미디어 유형, Name: value 일치 검사를 적용합니다. 본문 검사 시 64KiB 초과는 실패입니다. 본문과 헤더 값은 저장하지 않습니다. |
| `TRACK_CERT_CHANGE` | false | 검증한 서버 인증서 지문을 비교합니다. 변경 감지 기준은 프로세스 시작 시 새로 설정합니다. |
| `SLACK_BLOCKS`, `GROUP_ALERTS`, `ESCALATE_AFTER_MINUTES` | false, false, 0 | 심각도, 복구 시 실패 횟수와 최대 활성 연결 수, 시간당 3회 이상 장애 반복 표시를 지원합니다. 같은 대상의 연속 사건을 묶고 설정 시간 이후 계속되는 장애를 한 번 격상합니다. 사건 통계는 재시작 시 초기화합니다. |
| `DAILY_REPORTS`, `HOURLY_ANOMALY_FACTOR` | false, 0 | UTC 기준 30일을 .daily에 저장합니다. 배수가 1보다 크면 저장을 켜고 이전 최소 3일의 동일 UTC 시간대와 비교합니다. |

JSON은 `npm run --silent report`, CSV는 `npm run --silent report -- --csv`로 출력합니다. 오늘을 포함한 UTC 기준 1·7·30일 통계입니다. 집계가 없으면 보관된 이력만 사용합니다. 가용성은 점검 시간을 포함해 모든 상태 확인과 프로브가 성공한 샘플 비율입니다. MTTR은 복구가 완료된 장애를 기준으로 하며 응답 시간 백분위수는 모든 프로브 측정값을 합산합니다. JSON에는 하루 최대 100건의 상태 전환 전후 기록이 포함됩니다. 상태 URL에는 쿼리와 프래그먼트를 넣지 마세요.

릴리스 워크플로는 테스트와 검사 후 Linux amd64용 `ghcr.io/jwjp/nginx-monitor:v0.6.0`과 `latest`를 배포합니다. 재현 가능한 배포에는 릴리스에 명시된 다이제스트를 사용하세요. 패키지가 비공개이면 GHCR 인증이 필요합니다. 이미지에서 웹 서버 활성화 시 /healthz를 검사합니다. 롤백 시 모니터를 중지하고 백업한 설정과 상태 디렉터리를 복원한 뒤 이전 이미지 또는 Git 버전을 실행하세요.

## 운영 옵션

| 변수 | 기본값 | 동작 |
|---|---|---|
| `PERSIST_SLACK_QUEUE` | false | 대기 중인 사건과 요약을 전송 전과 전송 확인 후 `STATUS_LOG_FILE` 뒤에 `.queue`를 붙인 별도 파일에 원자적으로 저장합니다. 시작 시 현재 대상의 메시지를 복원합니다. |
| `HEARTBEAT_URL` | 비어 있음 | NGINX 장애 중에도 이력 저장 후 비밀 HTTPS 주소로 GET을 보냅니다. 제한은 5초이며 URL 사용자 정보와 리다이렉트를 거부합니다. 실패하면 주소 없이 경고만 남깁니다. |
| `PROBE_URLS` | 비어 있음 | `PROBE_URL` 뒤에 쉼표로 구분한 URL을 추가합니다. 최대 8개를 병렬로 확인합니다. |
| `PROBE_HOSTS` | 비어 있음 | 첫 URL부터 순서대로 호스트를 하나씩 쉼표로 구분해 지정합니다. `-`는 URL 호스트를 씁니다. 목록이 없으면 모두 `PROBE_HOST`를 씁니다. |
| `MAINTENANCE_WINDOW` | 비어 있음 | 매일 `CRON_TIMEZONE` 기준으로 Slack 전송을 쉽니다. 예를 들어 `23:30-00:15`는 시작 시각을 포함하고 종료 시각은 제외합니다. |
| `REQUEST_ANOMALY_FACTOR` | 0 | 0이면 끕니다. 1보다 큰 배수를 지정합니다. 3이면 기준의 3배 이상 또는 1/3 이하에서 `rate_anomaly`를 알립니다. |
| `REQUEST_ANOMALY_MIN_RPS` | 1 | 기준 요청률이 이 값보다 낮거나 0이면 상대 변화 알림을 끕니다. |

큐 파일은 접근을 제한하세요. 설정 검사 오류의 stderr는 저장하지 않습니다. 저장 전에 프로세스가 중단되면 누락이나 중복이 생길 수 있습니다. 외부 서비스에서 하트비트 누락 알림을 설정하고 폴링 간격과 실행 시간을 고려해 유예 시간을 두세요. `RUN_ONCE`는 큐 파일과 하트비트를 사용하지 않습니다.

프로브별로 장애, 지연, 인증서, 복구와 요약을 구분합니다. 각각 URL 검사와 자체 요청 계산을 적용합니다. 쿼리와 프래그먼트를 제거한 대상은 서로 달라야 합니다. 이력의 `probe`는 첫 결과이고 `probes`는 전체 결과입니다. 두 가상 호스트를 확인하려면 두 URL 변수에 각각 `https://127.0.0.1/health`를 넣고 `PROBE_HOSTS=api.example.org,shop.example.org`를 설정하세요.

점검 중에도 이력에 `maintenance`를 표시하고 카운터와 PID를 갱신합니다. 기존 장애는 유지하고 점검 중 발생한 일회성 이벤트는 전송하지 않습니다. 재시도와 예약 요약은 종료 후 재개합니다.

URL별 최근 정상 구간 15개의 초당 요청 수 중앙값을 기준으로 삼습니다. 실패를 거친 구간과 이상값은 학습에서 제외합니다. 지속적인 변화는 기준에 흡수되지 않습니다. 모니터 재시작이나 카운터 초기화 후 다시 학습하며 기존 알림·복구 연속 횟수를 적용합니다.

### Docker Compose

Linux에서 `.env`를 준비하고 `docker compose up -d --build`로 실행합니다. 호스트 네트워크를 사용하므로 루프백 주소에 접근할 수 있습니다. `HOST=127.0.0.1`을 유지하세요. 비특권 프로세스가 이력과 큐를 `/state` 볼륨에 보관합니다. 호스트의 설정 검사와 PID 파일 검사는 끄세요. 로그는 `docker compose logs -f monitor`로 확인합니다.

## 보안

- Slack 웹훅은 git, 로그, Slack 메시지 본문에 넣지 않습니다.
- `stub_status`는 localhost에만 엽니다. 허용 플래그가 없으면 모니터는 루프백이 아닌 상태 URL과 프로브 URL을 거절합니다.
- 상태 페이지 요청과 프로브는 리다이렉트를 따라가지 않습니다.
- Slack, 로그, 이력 파일에는 프로브 URL을 쿼리 없이 표시합니다. 상태 URL은 그대로 표시되므로 비밀 값을 넣지 않습니다.
- 이력 파일에는 개수, 차이, 프로브 상태 코드와 걸린 시간과 인증서 만료 시각, 검사 불리언, 알고 있는 마스터 pid, 건너뛴 사이클 수, 큐에 남은 Slack 수, 대상과 종류로 된 열린 조건을 저장합니다. 요청 URI, 클라이언트 주소, 명령 출력, 알림 문구, 웹훅은 저장하지 않습니다.
- 모니터는 NGINX를 리로드하거나 재시작하지 않습니다.
- 프로세스는 상태 페이지를 읽을 수 있는 권한 없는 사용자로 실행합니다.

## 라이선스

[Unlicense](LICENSE). pm2-monitor와 같은 퍼블릭 도메인 기증입니다.
