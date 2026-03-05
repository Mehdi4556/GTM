const rules = require('../config/icpRules');

/**
 * Normalize a lead object that may come from either:
 *   - enrichment result (camelCase: employeeCount, linkedinUrl …)
 *   - a DB row         (snake_case: employee_count, linkedin_url …)
 *
 * Returns a consistent shape for the scorer.
 */
function normalizeLead(lead) {
  return {
    country:       lead.country       ?? null,
    industry:      lead.industry      ?? null,
    domain:        lead.domain        ?? null,
    title:         lead.title         ?? null,
    employeeCount: lead.employeeCount ?? lead.employee_count ?? null,
  };
}

/**
 * Score a lead against the configured ICP rules.
 *
 * Accepts both enrichment-result objects (camelCase) and DB row objects
 * (snake_case) — normalization is handled internally.
 *
 * @param {object} lead - Raw lead data (enrichment result or DB row)
 * @param {object} [overrideRules] - Optional rules object to use instead of the default config
 * @returns {{ score: number, matchesICP: boolean, reasons: string[] }}
 */
function scoreLeadICP(lead, overrideRules) {
  const cfg = overrideRules || rules;
  const { country, industry, domain, title, employeeCount } = normalizeLead(lead);

  let score = 0;
  const reasons = [];

  // ── Country ──────────────────────────────────────────────────────────────
  if (country) {
    const countryUpper = country.trim().toUpperCase();
    const matched = cfg.targetCountries.some(
      (c) => c.toUpperCase() === countryUpper
    );
    if (matched) {
      score += cfg.scores.country;
      reasons.push(`country_match:${country}`);
    } else {
      reasons.push(`country_miss:${country}`);
    }
  } else {
    reasons.push('country_missing');
  }

  // ── Employee count ────────────────────────────────────────────────────────
  if (employeeCount != null) {
    const [min, max] = cfg.employeeRange;
    if (employeeCount >= min && employeeCount <= max) {
      score += cfg.scores.employeeRange;
      reasons.push(`employee_range_match:${employeeCount}`);
    } else {
      reasons.push(`employee_range_miss:${employeeCount}(target:${min}-${max})`);
    }
  } else {
    reasons.push('employee_count_missing');
  }

  // ── Industry ──────────────────────────────────────────────────────────────
  if (industry) {
    const industryLower = industry.toLowerCase();
    const matched = cfg.industries.some((i) => industryLower.includes(i.toLowerCase()));
    if (matched) {
      score += cfg.scores.industry;
      reasons.push(`industry_match:${industry}`);
    } else {
      reasons.push(`industry_miss:${industry}`);
    }
  } else {
    reasons.push('industry_missing');
  }

  // ── Decision-maker title ──────────────────────────────────────────────────
  if (title) {
    const matched = cfg.decisionTitles.some((keyword) =>
      title.toLowerCase().includes(keyword.toLowerCase())
    );
    if (matched) {
      score += cfg.scores.decisionTitle;
      reasons.push(`title_match:${title}`);
    } else {
      reasons.push(`title_miss:${title}`);
    }
  } else {
    reasons.push('title_missing');
  }

  // ── Domain present ────────────────────────────────────────────────────────
  if (domain && domain.trim().length > 0) {
    score += cfg.scores.domain;
    reasons.push(`domain_present:${domain}`);
  } else {
    reasons.push('domain_missing');
  }

  return {
    score,
    matchesICP: score >= cfg.minScore,
    reasons,
  };
}

module.exports = { scoreLeadICP };
