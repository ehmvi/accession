# Node for the server, plus the libgen-mcp binary it runs over stdio for each download.
FROM ghcr.io/jmrplens/libgen-mcp:2.2.1 AS libgen

FROM node:26.15.1-alpine3.24
WORKDIR /app
COPY --from=libgen /usr/local/bin/libgen-mcp /usr/local/bin/libgen-mcp
COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY src ./src
# HOME and the cache live in /tmp so the container can run with a read-only root.
ENV ACCESSION_HOST=0.0.0.0 \
    ACCESSION_PORT=8080 \
    ACCESSION_INBOX=/inbox \
    LIBGEN_MCP_BIN=/usr/local/bin/libgen-mcp \
    HOME=/tmp \
    XDG_CACHE_HOME=/tmp/cache
# uid 1000, the usual owner of a library folder. Override with `user:` in compose.
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --start-interval=2s --retries=3 CMD ["node", "/app/src/healthcheck.js"]
CMD ["node", "/app/src/server.js"]
