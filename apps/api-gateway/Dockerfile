# Route generation inspects registered controllers across all five services.
FROM node:24-bookworm-slim AS manifests
WORKDIR /app
ENV NPM_CONFIG_FETCH_RETRIES=5 \
    NPM_CONFIG_FETCH_RETRY_MINTIMEOUT=20000 \
    NPM_CONFIG_FETCH_RETRY_MAXTIMEOUT=120000
COPY package.json package-lock.json ./
COPY apps/api-gateway/package.json apps/api-gateway/package.json
COPY services/identity-service/package.json services/identity-service/package.json
COPY services/course-service/package.json services/course-service/package.json
COPY services/quiz-service/package.json services/quiz-service/package.json
COPY services/learning-service/package.json services/learning-service/package.json
COPY services/notification-service/package.json services/notification-service/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/auth/package.json packages/auth/package.json

FROM manifests AS build
RUN npm ci --workspaces --include-workspace-root=false --no-audit --no-fund
COPY packages/contracts/ packages/contracts/
COPY packages/auth/ packages/auth/
COPY services/ services/
COPY apps/api-gateway/ apps/api-gateway/
RUN npm run build --workspace=@lms/contracts \
    && npm run build --workspace=@lms/auth \
    && npm run build --workspace=@lms/api-gateway

FROM manifests AS production-dependencies
ENV NODE_ENV=production
RUN npm ci --omit=dev --workspace=@lms/api-gateway --workspace=@lms/contracts --include-workspace-root=false --no-audit --no-fund \
    && npm cache clean --force

FROM node:24-bookworm-slim AS runtime
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=production-dependencies --chown=node:node /app/ ./
COPY --from=build --chown=node:node /app/packages/contracts/dist/ packages/contracts/dist/
COPY --from=build --chown=node:node /app/packages/contracts/fixtures/ids.json packages/contracts/fixtures/ids.json
COPY --from=build --chown=node:node /app/packages/contracts/openapi.json packages/contracts/openapi.json
COPY --from=build --chown=node:node /app/packages/contracts/openapi/ packages/contracts/openapi/
COPY --from=build --chown=node:node /app/apps/api-gateway/dist/ apps/api-gateway/dist/
# Keep the generated manifest even if a future compiler stops copying JSON imports.
COPY --from=build --chown=node:node /app/apps/api-gateway/src/routing/implemented-routes.json apps/api-gateway/dist/routing/implemented-routes.json
USER node
WORKDIR /app/apps/api-gateway
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
    CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health', {signal: AbortSignal.timeout(3000)}).then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "dist/main.js"]
