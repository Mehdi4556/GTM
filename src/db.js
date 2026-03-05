require('dotenv').config();
const { Pool } = require('pg');
const logger = require('./utils/logger');

const pool = new Pool({
  host: process.env.DB_HOST || 'localhost',
  port: parseInt(process.env.DB_PORT || '5432', 10),
  database: process.env.DB_NAME || 'gtm_leads',
  user: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD,
  max: parseInt(process.env.DB_POOL_MAX || '10', 10),
  idleTimeoutMillis: parseInt(process.env.DB_POOL_IDLE_TIMEOUT || '30000', 10),
  connectionTimeoutMillis: parseInt(process.env.DB_POOL_CONNECTION_TIMEOUT || '2000', 10),
});

pool.on('connect', () => logger.debug('DB: new client connected'));
pool.on('error', (err) => logger.error('DB: idle client error', { error: err.message }));

/**
 * Run a query against the pool.
 * @param {string} text   - Parameterized SQL
 * @param {any[]}  params - Query parameters
 */
async function query(text, params) {
  const start = Date.now();
  const result = await pool.query(text, params);
  const duration = Date.now() - start;
  logger.debug('DB query executed', { query: text.slice(0, 80), duration, rows: result.rowCount });
  return result;
}

/**
 * Run multiple queries inside a single transaction.
 * @param {(client: import('pg').PoolClient) => Promise<any>} callback
 */
async function withTransaction(callback) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Initialize database schema. Safe to call on every startup (idempotent).
 */
async function initSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS leads (
      id              SERIAL PRIMARY KEY,
      email           TEXT NOT NULL UNIQUE,
      first_name      TEXT,
      last_name       TEXT,
      company         TEXT,
      title           TEXT,
      domain          TEXT,
      linkedin_url    TEXT,
      phone           TEXT,
      city            TEXT,
      country         TEXT,
      industry        TEXT,
      employee_count  INTEGER,
      status          TEXT NOT NULL DEFAULT 'pending',
      enrichment_source TEXT,
      enriched_at     TIMESTAMPTZ,
      enrichment_attempts INTEGER NOT NULL DEFAULT 0,
      last_error      TEXT,
      icp_score       INTEGER,
      matches_icp     BOOLEAN,
      icp_reasons     JSONB,
      created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  // Idempotent migrations: add ICP columns to existing tables that predate them
  await query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS icp_score   INTEGER`);
  await query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS matches_icp BOOLEAN`);
  await query(`ALTER TABLE leads ADD COLUMN IF NOT EXISTS icp_reasons JSONB`);

  await query(`
    CREATE TABLE IF NOT EXISTS enrichment_log (
      id         SERIAL PRIMARY KEY,
      lead_id    INTEGER NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      provider   TEXT NOT NULL,
      success    BOOLEAN NOT NULL,
      response   JSONB,
      error      TEXT,
      latency_ms INTEGER,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await query(`CREATE INDEX IF NOT EXISTS idx_leads_status      ON leads(status)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_leads_email       ON leads(email)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_leads_matches_icp ON leads(matches_icp)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_enrichment_log_lead_id ON enrichment_log(lead_id)`);

  logger.info('DB: schema initialized');
}

async function checkConnection() {
  const result = await query('SELECT NOW() AS now');
  logger.info('DB: connection healthy', { serverTime: result.rows[0].now });
}

module.exports = { query, withTransaction, initSchema, checkConnection, pool };

// Allow direct execution: `node src/db.js`
if (require.main === module) {
  initSchema()
    .then(() => process.exit(0))
    .catch((err) => {
      logger.error('DB: schema init failed', { error: err.message });
      process.exit(1);
    });
}
