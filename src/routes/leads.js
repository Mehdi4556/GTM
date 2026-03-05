const express = require('express');
const Joi = require('joi');
const { query, withTransaction } = require('../db');
const { enrichLead, saveEnrichmentResult } = require('../services/enrichment');
const { scoreLeadICP } = require('../services/icpScoring');
const { runBatch } = require('../workers/batchProcessor');
const logger = require('../utils/logger');

const router = express.Router();

// ─── Validation schemas ────────────────────────────────────────────────────

const leadSchema = Joi.object({
  email: Joi.string().email().required(),
  firstName: Joi.string().max(100).optional(),
  lastName: Joi.string().max(100).optional(),
  company: Joi.string().max(200).optional(),
  title: Joi.string().max(200).optional(),
  domain: Joi.string().domain().optional(),
  linkedinUrl: Joi.string().uri().optional(),
  phone: Joi.string().max(30).optional(),
});

const bulkLeadSchema = Joi.array().items(leadSchema).min(1).max(500).required();

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Reshape a DB row to include explicit ICP fields in the API response.
 * icp_reasons is stored as JSONB; pg returns it already parsed.
 */
function formatLeadICP(row) {
  return {
    ...row,
    score:      row.icp_score   ?? null,
    matchesICP: row.matches_icp ?? null,
    icpReasons: row.icp_reasons ?? null,
  };
}

function validate(schema, data) {
  const { error, value } = schema.validate(data, { abortEarly: false, stripUnknown: true });
  if (error) throw Object.assign(new Error('Validation failed'), { statusCode: 400, details: error.details });
  return value;
}

function paginate(req) {
  const page = Math.max(1, parseInt(req.query.page || '1', 10));
  const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || '20', 10)));
  const offset = (page - 1) * limit;
  return { page, limit, offset };
}

// ─── Routes ────────────────────────────────────────────────────────────────

/**
 * GET /leads
 * List leads with pagination and optional status filter.
 */
router.get('/', async (req, res) => {
  const { page, limit, offset } = paginate(req);
  const { status } = req.query;

  const conditions = [];
  const params = [];

  if (status) {
    params.push(status);
    conditions.push(`status = $${params.length}`);
  }

  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const [dataResult, countResult] = await Promise.all([
    query(
      `SELECT * FROM leads ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset]
    ),
    query(`SELECT COUNT(*) AS total FROM leads ${where}`, params),
  ]);

  res.json({
    data: dataResult.rows.map(formatLeadICP),
    pagination: {
      page,
      limit,
      total: parseInt(countResult.rows[0].total, 10),
      pages: Math.ceil(countResult.rows[0].total / limit),
    },
  });
});

/**
 * GET /leads/icp
 * Return only leads that match the ICP, sorted by icp_score descending.
 * Supports the same pagination (?page, ?limit) as GET /leads.
 */
router.get('/icp', async (req, res) => {
  const { page, limit, offset } = paginate(req);

  const [dataResult, countResult] = await Promise.all([
    query(
      `SELECT * FROM leads
       WHERE matches_icp = true
       ORDER BY icp_score DESC, created_at DESC
       LIMIT $1 OFFSET $2`,
      [limit, offset]
    ),
    query(`SELECT COUNT(*) AS total FROM leads WHERE matches_icp = true`),
  ]);

  res.json({
    data: dataResult.rows.map(formatLeadICP),
    pagination: {
      page,
      limit,
      total: parseInt(countResult.rows[0].total, 10),
      pages: Math.ceil(countResult.rows[0].total / limit),
    },
  });
});

/**
 * GET /leads/:id
 * Get a single lead with its enrichment log.
 */
router.get('/:id', async (req, res) => {
  const [lead, logs] = await Promise.all([
    query('SELECT * FROM leads WHERE id = $1', [req.params.id]),
    query(
      'SELECT * FROM enrichment_log WHERE lead_id = $1 ORDER BY created_at DESC',
      [req.params.id]
    ),
  ]);

  if (!lead.rows.length) return res.status(404).json({ error: 'Lead not found' });

  res.json({ ...formatLeadICP(lead.rows[0]), enrichmentLog: logs.rows });
});

/**
 * POST /leads
 * Create a single lead (queued for enrichment).
 */
router.post('/', async (req, res) => {
  const data = validate(leadSchema, req.body);

  const result = await query(
    `INSERT INTO leads (email, first_name, last_name, company, title, domain, linkedin_url, phone)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (email) DO UPDATE
       SET updated_at = NOW()
     RETURNING *`,
    [
      data.email,
      data.firstName || null,
      data.lastName || null,
      data.company || null,
      data.title || null,
      data.domain || null,
      data.linkedinUrl || null,
      data.phone || null,
    ]
  );

  const lead = result.rows[0];
  logger.info('[leads] lead created', { leadId: lead.id, email: lead.email });

  res.status(201).json(lead);
});

/**
 * POST /leads/bulk
 * Upsert up to 500 leads in a single transaction.
 */
router.post('/bulk', async (req, res) => {
  const leads = validate(bulkLeadSchema, req.body);

  const inserted = await withTransaction(async (client) => {
    const rows = [];
    for (const l of leads) {
      const r = await client.query(
        `INSERT INTO leads (email, first_name, last_name, company, title, domain, linkedin_url, phone)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (email) DO UPDATE SET updated_at = NOW()
         RETURNING id, email, status`,
        [l.email, l.firstName || null, l.lastName || null, l.company || null,
         l.title || null, l.domain || null, l.linkedinUrl || null, l.phone || null]
      );
      rows.push(r.rows[0]);
    }
    return rows;
  });

  logger.info('[leads] bulk import', { count: inserted.length });
  res.status(201).json({ inserted: inserted.length, leads: inserted });
});

/**
 * POST /leads/:id/enrich
 * Trigger on-demand enrichment for a single lead (synchronous response).
 */
router.post('/:id/enrich', async (req, res) => {
  const result = await query('SELECT * FROM leads WHERE id = $1', [req.params.id]);
  if (!result.rows.length) return res.status(404).json({ error: 'Lead not found' });

  const lead = result.rows[0];

  // Normalize column names for the enrichment service
  const normalized = {
    id: lead.id,
    email: lead.email,
    firstName: lead.first_name,
    lastName: lead.last_name,
    domain: lead.domain,
  };

  logger.info('[leads] on-demand enrichment triggered', { leadId: lead.id });

  const enrichmentResult = await enrichLead(normalized);
  await saveEnrichmentResult(lead.id, enrichmentResult);

  const updated = await query('SELECT * FROM leads WHERE id = $1', [lead.id]);
  res.json(formatLeadICP(updated.rows[0]));
});

/**
 * POST /leads/batch/enrich
 * Trigger a batch enrichment run (async — returns immediately).
 */
router.post('/batch/enrich', async (req, res) => {
  res.json({ message: 'Batch enrichment started', status: 'accepted' });

  // Fire and forget — runs in the background
  runBatch().catch((err) =>
    logger.error('[leads] batch enrichment error', { error: err.message })
  );
});

/**
 * DELETE /leads/:id
 */
router.delete('/:id', async (req, res) => {
  const result = await query('DELETE FROM leads WHERE id = $1 RETURNING id', [req.params.id]);
  if (!result.rows.length) return res.status(404).json({ error: 'Lead not found' });
  res.status(204).end();
});

module.exports = router;
