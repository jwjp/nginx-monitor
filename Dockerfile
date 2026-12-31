FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33 AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM alpine:3.25@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
RUN apk upgrade --no-cache && apk add --no-cache libstdc++ ca-certificates \
    && adduser -D -u 1000 node && mkdir /state && chown node:node /state
COPY --from=dependencies /usr/local/bin/node /usr/local/bin/node
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY nginx-monitor.js ./
COPY src ./src
USER node
ENV STATUS_LOG_FILE=/state/status-history.json
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "--input-type=module", "-e", "if(!/^(0|false|no|off)$/i.test(process.env.WEB_ENABLED||'')){const host=(process.env.HOST||'127.0.0.1').replace(/^0[.]0[.]0[.]0$/,'127.0.0.1').replace(/^::$/,'::1');const r=await fetch('http://'+(host.includes(':')&&!host.startsWith('[')?'['+host+']':host)+':'+(process.env.PORT||3032)+'/healthz',{redirect:'error'});if(!r.ok||!(await r.json()).ok)process.exit(1)}"]
CMD ["node", "nginx-monitor.js"]
