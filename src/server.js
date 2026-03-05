require('dotenv').config();
const express = require('express');
const rateLimit = require('express-rate-limit');
const { initSchema, checkConnection } = require('./db');
const leadsRouter = require('./routes/leads');
const { startBatchLoop, stopBatchLoop } = require('./workers/batchProcessor');
const logger = require('./utils/logger');

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

// ─── Middleware ────────────────────────────────────────────────────────────

app.use(express.json({ limit: '2mb' }));

// Global rate limiting — protect the API from abuse
app.use(
  rateLimit({
    windowMs: 60_000,       // 1 minute window
    max: 200,               // max 200 req/min per IP
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Too many requests, please slow down.' },
  })
);

// Request logging
app.use((req, _res, next) => {
  logger.info('HTTP request', { method: req.method, path: req.path, ip: req.ip });
  next();
});

// ─── Routes ────────────────────────────────────────────────────────────────

app.get('/health', async (_req, res) => {
  try {
    await checkConnection();
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
  } catch (err) {
    res.status(503).json({ status: 'degraded', error: err.message });
  }
});

app.use('/leads', leadsRouter);

// ─── Error handling ────────────────────────────────────────────────────────

// Catch validation errors and unexpected failures
app.use((err, req, res, _next) => {
  const status = err.statusCode || 500;
  const message = err.message || 'Internal server error';

  if (status >= 500) {
    logger.error('Unhandled error', { error: message, stack: err.stack, path: req.path });
  } else {
    logger.warn('Request error', { error: message, details: err.details, path: req.path });
  }

  res.status(status).json({
    error: message,
    ...(err.details && { details: err.details.map((d) => d.message) }),
  });
});

// ─── Startup ───────────────────────────────────────────────────────────────

async function start() {
  try {
    logger.info('Starting gtm-infra server...');

    await initSchema();
    logger.info('DB schema ready');

    app.listen(PORT, () => {
      logger.info(`Server listening on port ${PORT}`, { env: process.env.NODE_ENV || 'development' });
    });

    // Start the background enrichment loop (polls every 30s)
    startBatchLoop(30_000);
  } catch (err) {
    logger.error('Failed to start server', { error: err.message });
    process.exit(1);
  }
}

// ─── Graceful shutdown ─────────────────────────────────────────────────────

process.on('SIGTERM', () => {
  logger.info('SIGTERM received, shutting down gracefully');
  stopBatchLoop();
  process.exit(0);
});

process.on('SIGINT', () => {
  logger.info('SIGINT received, shutting down gracefully');
  stopBatchLoop();
  process.exit(0);
});

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { reason: String(reason) });
});

start();

module.exports = app; // for testing
