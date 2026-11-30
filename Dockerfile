# Single container: API + built web app. Needs DATABASE_URL and APP_SECRET at runtime.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY client/package.json client/package-lock.json client/
RUN cd client && npm ci --include=dev
COPY . .
RUN cd client && npm run build

FROM node:22-slim
WORKDIR /app
ARG APP_VERSION=dev
# LibreOffice Calc (headless) converts old Excel (.xls) and OpenDocument (.ods) sheets to .xlsx before they are read.
RUN echo "Acquire::Retries \"5\";" > /etc/apt/apt.conf.d/80-retries \
 && apt-get update && apt-get install -y --no-install-recommends libreoffice-calc-nogui fonts-crosextra-carlito fonts-liberation fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json ./
COPY --from=build /app/server server
COPY --from=build /app/client/dist client/dist
ENV PORT=8080 APP_VERSION=${APP_VERSION} HOME=/tmp
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
LABEL org.opencontainers.image.title="Quayly" org.opencontainers.image.vendor="Integratatech.ai Pvt Ltd" org.opencontainers.image.version="${APP_VERSION}"
CMD ["node", "server/index.js"]
