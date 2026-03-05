const { enrichWithApollo } = require('./apollo');
const { enrichWithHunter } = require('./hunter');
const { enrichWithClearbit } = require('./clearbit');
const { scoreLeadICP } = require('./icpScoring');
const { query } = require('../db');
const logger = require('../utils/logger');

/**
 * Fields that define a "complete enough" enrichment result.
 * Waterfall moves to the next provider only when these are missing.
 */
const REQUIRED_FIELDS = ['firstName', 'lastName', 'title', 'company'];

function isEnrichmentSufficient(data) {
  if (!data) return false;
  return REQUIRED_FIELDS.every((f) => Boolean(data[f]));
}

/**
 * Merge enrichment results: base fields + fill in any missing from patch.
 */
function mergeEnrichment(base, patch) {
  if (!patch) return base;
  if (!base) return patch;
  const merged = { ...base };
  for (const [key, val] of Object.entries(patch)) {
    if (val !== null && val !== undefined && !merged[key]) {
      merged[key] = val;
    }
  }
  return merged;
}

/**
 * Waterfall enrichment: Apollo → Hunter → Clearbit.
 *
 * Each provider is attempted in order. If the current result already
 * has all required fields, subsequent providers are skipped.
 * Results from multiple providers are merged (fill-in strategy).
 *
 * @param {{ id: number, email: string, firstName?: string, lastName?: string, domain?: string }} lead
 * @returns {Promise<{ data: object, source: string } | null>}
 */
async function enrichLead(lead) {
  const providers = [
    { name: 'apollo', fn: enrichWithApollo },
    { name: 'hunter', fn: enrichWithHunter },
    { name: 'clearbit', fn: enrichWithClearbit },
  ];

  let accumulated = null;
  const triedProviders = [];

  for (const { name, fn } of providers) {
    if (isEnrichmentSufficient(accumulated)) {
      logger.info(`[enrichment] sufficient data after ${triedProviders.join(', ')}, skipping ${name}`, {
        leadId: lead.id,
      });
      break;
    }

    const start = Date.now();
    let providerData = null;
    let success = false;
    let errorMsg = null;

    try {
      logger.info(`[enrichment] trying ${name}`, { leadId: lead.id, email: lead.email });
      providerData = await fn(lead);
      success = Boolean(providerData);
    } catch (err) {
      errorMsg = err.message;
      logger.warn(`[enrichment] ${name} failed`, { leadId: lead.id, error: err.message });
    }

    const latency = Date.now() - start;
    await logEnrichmentAttempt(lead.id, name, success, providerData, errorMsg, latency);

    if (providerData) {
      accumulated = mergeEnrichment(accumulated, providerData);
      triedProviders.push(name);
    }
  }

  if (!accumulated) {
    logger.warn('[enrichment] all providers exhausted with no data', { leadId: lead.id });
    return null;
  }

  const { score, matchesICP, reasons } = scoreLeadICP(accumulated);
  logger.info('[enrichment] ICP score computed', {
    leadId: lead.id,
    score,
    matchesICP,
  });

  return {
    data: accumulated,
    source: triedProviders.join('+'),
    icpScore: score,
    matchesICP,
    icpReasons: reasons,
  };
}

async function logEnrichmentAttempt(leadId, provider, success, response, error, latencyMs) {
  try {
    await query(
      `INSERT INTO enrichment_log (lead_id, provider, success, response, error, latency_ms)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [leadId, provider, success, response ? JSON.stringify(response) : null, error, latencyMs]
    );
  } catch (err) {
    logger.error('[enrichment] failed to write enrichment_log', { error: err.message });
  }
}

/**
 * Persist enrichment result back to the leads table.
 */
async function saveEnrichmentResult(leadId, result) {
  if (!result) {
    await query(
      `UPDATE leads
       SET status = 'failed',
           enrichment_attempts = enrichment_attempts + 1,
           last_error = 'all providers returned no data',
           updated_at = NOW()
       WHERE id = $1`,
      [leadId]
    );
    return;
  }

  const { data, source, icpScore, matchesICP, icpReasons } = result;

  await query(
    `UPDATE leads
     SET status            = 'enriched',
         first_name        = COALESCE($2, first_name),
         last_name         = COALESCE($3, last_name),
         title             = COALESCE($4, title),
         company           = COALESCE($5, company),
         domain            = COALESCE($6, domain),
         linkedin_url      = COALESCE($7, linkedin_url),
         phone             = COALESCE($8, phone),
         city              = COALESCE($9, city),
         country           = COALESCE($10, country),
         industry          = COALESCE($11, industry),
         employee_count    = COALESCE($12, employee_count),
         enrichment_source = $13,
         enriched_at       = NOW(),
         enrichment_attempts = enrichment_attempts + 1,
         last_error        = NULL,
         icp_score         = $14,
         matches_icp       = $15,
         icp_reasons       = $16,
         updated_at        = NOW()
     WHERE id = $1`,
    [
      leadId,
      data.firstName,
      data.lastName,
      data.title,
      data.company,
      data.domain,
      data.linkedinUrl,
      data.phone,
      data.city,
      data.country,
      data.industry,
      data.employeeCount,
      source,
      icpScore   ?? null,
      matchesICP ?? null,
      icpReasons ? JSON.stringify(icpReasons) : null,
    ]
  );
}

module.exports = { enrichLead, saveEnrichmentResult };
