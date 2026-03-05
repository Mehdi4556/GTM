const pLimit = require('p-limit');
const { query } = require('../db');
const { enrichLead, saveEnrichmentResult } = require('../services/enrichment');
const logger = require('../utils/logger');

const CONCURRENCY = parseInt(process.env.BATCH_CONCURRENCY || '5', 10);
const BATCH_SIZE = parseInt(process.env.BATCH_SIZE || '50', 10);

let isRunning = false;

/**
 * Fetch a batch of leads that need enrichment.
 * Locks rows with FOR UPDATE SKIP LOCKED to allow safe concurrent workers.
 *
 * @param {number} limit
 */
async function fetchPendingLeads(limit) {
  const result = await query(
    `SELECT id, email, first_name AS "firstName", last_name AS "lastName", domain
     FROM leads
     WHERE status IN ('pending', 'failed')
       AND enrichment_attempts < 3
     ORDER BY created_at ASC
     LIMIT $1
     FOR UPDATE SKIP LOCKED`,
    [limit]
  );
  return result.rows;
}

/**
 * Mark leads as "processing" so concurrent workers don't pick them up.
 */
async function markAsProcessing(leadIds) {
  if (!leadIds.length) return;
  await query(
    `UPDATE leads SET status = 'processing', updated_at = NOW()
     WHERE id = ANY($1::int[])`,
    [leadIds]
  );
}

/**
 * Process a single lead: enrich and persist.
 */
async function processLead(lead) {
  logger.info('[batch] processing lead', { leadId: lead.id, email: lead.email });
  try {
    const result = await enrichLead(lead);
    await saveEnrichmentResult(lead.id, result);
    logger.info('[batch] lead enriched', {
      leadId: lead.id,
      source: result?.source || 'none',
    });
  } catch (err) {
    logger.error('[batch] unexpected error enriching lead', {
      leadId: lead.id,
      error: err.message,
    });
    await query(
      `UPDATE leads
       SET status = 'failed',
           last_error = $2,
           enrichment_attempts = enrichment_attempts + 1,
           updated_at = NOW()
       WHERE id = $1`,
      [lead.id, err.message]
    );
  }
}

/**
 * Run a single enrichment batch.
 * Fetches up to BATCH_SIZE leads and processes CONCURRENCY at a time.
 *
 * @returns {{ processed: number, total: number }}
 */
async function runBatch() {
  const limit = pLimit(CONCURRENCY);

  // fetchPendingLeads must run inside a transaction to hold the row locks
  // For simplicity we fetch + mark in two steps (works well under low concurrency)
  const leads = await fetchPendingLeads(BATCH_SIZE);

  if (!leads.length) {
    logger.info('[batch] no pending leads, skipping');
    return { processed: 0, total: 0 };
  }

  await markAsProcessing(leads.map((l) => l.id));
  logger.info(`[batch] starting batch of ${leads.length} leads`);

  const tasks = leads.map((lead) => limit(() => processLead(lead)));
  await Promise.allSettled(tasks);

  return { processed: leads.length, total: leads.length };
}

/**
 * Continuous batch loop — polls for work on an interval.
 * Call once on server start; stops gracefully on SIGTERM.
 *
 * @param {number} intervalMs - Polling interval when queue is empty (default 30s)
 */
async function startBatchLoop(intervalMs = 30_000) {
  if (isRunning) {
    logger.warn('[batch] loop already running');
    return;
  }

  isRunning = true;
  logger.info('[batch] continuous enrichment loop started', { intervalMs, concurrency: CONCURRENCY });

  const loop = async () => {
    if (!isRunning) return;

    try {
      const { processed } = await runBatch();
      // If we processed a full batch there's likely more — run immediately
      const delay = processed >= BATCH_SIZE ? 0 : intervalMs;
      setTimeout(loop, delay);
    } catch (err) {
      logger.error('[batch] loop error', { error: err.message });
      setTimeout(loop, intervalMs); // backoff on unexpected errors
    }
  };

  loop();
}

function stopBatchLoop() {
  isRunning = false;
  logger.info('[batch] loop stopping');
}

module.exports = { runBatch, startBatchLoop, stopBatchLoop };
