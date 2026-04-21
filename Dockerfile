# ---------------------------------------------------------------------------
# Stage 1: install dependencies
# ---------------------------------------------------------------------------
FROM node:20-alpine AS deps

WORKDIR /app

COPY package*.json ./
# Install production deps only — devDependencies are excluded
RUN npm ci --omit=dev

# ---------------------------------------------------------------------------
# Stage 2: production image
# ---------------------------------------------------------------------------
FROM node:20-alpine AS runner

# Non-root user for security
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app

# Copy dependencies from the deps stage
COPY --from=deps /app/node_modules ./node_modules

# Copy application source
COPY src ./src
COPY migrations ./migrations
COPY package.json ./

# Run migrations then start the server
# In production you would run migrations as a separate init-container / job
CMD ["sh", "-c", "node migrations/migrate.js && node src/app.js"]

USER appuser

EXPOSE 3000
