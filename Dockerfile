# Multi-stage Dockerfile for allegro-lokalnie-mcp
# Zero-browser Model Context Protocol (MCP) server for Allegro Lokalnie

# Stage 1: builder
FROM node:24-alpine AS builder

WORKDIR /app

# Copy dependency manifests and build configurations
COPY package.json package-lock.json tsconfig.json tsup.config.ts ./
COPY src/ ./src/

# Install dependencies, compile TypeScript to dist/index.js, and prune devDependencies
RUN npm ci --ignore-scripts \
    && npm run build \
    && npm prune --omit=dev

# Stage 2: runner
FROM node:24-alpine AS runner

LABEL org.opencontainers.image.source="https://github.com/Eithoo/allegro-lokalnie-mcp" \
      io.modelcontextprotocol.server.name="io.github.Eithoo/allegro-lokalnie-mcp"

WORKDIR /app

# Configure production environment variables
ENV NODE_ENV=production \
    LOKALNIE_AUTH_PATH=/home/node/.allegro-lokalnie/auth.json

# Create session store directory with restrictive permissions owned by non-root node user
RUN mkdir -p /home/node/.allegro-lokalnie \
    && chown -R node:node /home/node/.allegro-lokalnie \
    && chmod 700 /home/node/.allegro-lokalnie

# Copy package metadata, production node_modules, and compiled entrypoint
COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/dist/index.js ./dist/index.js

# Switch to unprivileged non-root user
USER node

# Declare volume for persistent session storage across container restarts
VOLUME ["/home/node/.allegro-lokalnie"]

# Periodically verify CLI diagnostics and runtime health
HEALTHCHECK --interval=60s --timeout=10s --start-period=5s --retries=3 CMD ["node", "dist/index.js", "--check-health"]

# Start the MCP server over stdio transport
ENTRYPOINT ["node", "dist/index.js"]
