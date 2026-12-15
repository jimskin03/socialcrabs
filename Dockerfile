# ClawSocial Docker Image
# Production-ready social media automation platform

FROM mcr.microsoft.com/playwright:v1.58.1-jammy

# Set working directory
WORKDIR /app

# Install dependencies
COPY package*.json ./
RUN npm ci --only=production

# Copy source
COPY dist ./dist

# Create directories for persistent data
RUN mkdir -p /app/sessions /app/browser-data /app/logs \
  && chown -R pwuser:pwuser /app/sessions /app/browser-data /app/logs

# Set environment defaults
ENV NODE_ENV=production
ENV PORT=3847
ENV WS_PORT=3848
ENV HOST=0.0.0.0
ENV BROWSER_HEADLESS=true
ENV BROWSER_DATA_DIR=/app/browser-data
ENV SESSION_DIR=/app/sessions
ENV LOG_LEVEL=info
ENV LOG_FILE=/app/logs/clawsocial.log

# Expose ports
EXPOSE 3847 3848

# Health check (the Playwright base image does not include curl)
HEALTHCHECK --interval=30s --timeout=10s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3847/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# Run as non-root user
USER pwuser

# dist/index.js only exports the library. The server is the CLI serve command.
# Bind 0.0.0.0 so published ports reach the process.
CMD ["node", "dist/cli.js", "serve", "--host", "0.0.0.0", "--port", "3847", "--ws-port", "3848"]
