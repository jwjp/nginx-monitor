FROM node:24-alpine
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && mkdir /state && chown node:node /state
COPY nginx-monitor.js ./
COPY src ./src
USER node
CMD ["node", "nginx-monitor.js"]
