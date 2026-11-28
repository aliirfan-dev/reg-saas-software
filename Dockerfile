# Build from the reviewed release tree with a digest-pinned Node 24 Debian image.
ARG NODE_IMAGE
FROM ${NODE_IMAGE}
ARG NODE_IMAGE
ARG RELEASE_ID
ENV NEXT_TELEMETRY_DISABLED=1
WORKDIR /srv/rag
RUN echo "$NODE_IMAGE" | grep -Eq '@sha256:[0-9a-f]{64}$' && echo "$RELEASE_ID" | grep -Eq '^[0-9a-f]{40}$' && test "$(node -p 'process.versions.node.split(".")[0]')" = 24
RUN npm install --global pnpm@11.25.0
COPY . .
RUN pnpm install --frozen-lockfile && pnpm run build && RELEASE_ID="$RELEASE_ID" pnpm --filter @rag/web build && printf '%s\n' "$RELEASE_ID" >/srv/rag/RELEASE && mkdir -p apps/web/.next/cache && chown -R node:node apps/web/.next/cache
ENV NODE_ENV=production
ENV RELEASE_ID=${RELEASE_ID}
USER node
ENTRYPOINT ["sh","scripts/release-entrypoint.sh"]
CMD ["web"]
