FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir /state && chown node:node /state
COPY nginx-monitor.js ./
COPY src ./src
USER node
ENV STATUS_LOG_FILE=/state/status-history.json
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "--input-type=module", "-e", "if(!/^(0|false|no|off)$/i.test(process.env.WEB_ENABLED||'')){const host=(process.env.HOST||'127.0.0.1').replace(/^0[.]0[.]0[.]0$/,'127.0.0.1').replace(/^::$/,'::1');const r=await fetch('http://'+(host.includes(':')&&!host.startsWith('[')?'['+host+']':host)+':'+(process.env.PORT||3032)+'/healthz',{redirect:'error'});if(!r.ok||!(await r.json()).ok)process.exit(1)}"]
CMD ["node", "nginx-monitor.js"]
