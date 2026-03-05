/**
 * ICP (Ideal Customer Profile) scoring rules.
 *
 * Edit this file to tune targeting criteria without touching scoring logic.
 * All string comparisons are case-insensitive at runtime.
 */
module.exports = {
  // Countries that qualify (ISO alpha-2 or full name as returned by enrichment providers)
  targetCountries: ['US', 'United States'],

  // Industries that qualify (partial match — "saas" matches "saas", "b2b saas", etc.)
  industries: ['software', 'saas'],

  // [min, max] inclusive headcount band
  employeeRange: [20, 200],

  // Title keywords that signal a decision-maker (substring match)
  decisionTitles: ['Founder', 'CEO', 'CTO', 'VP', 'Director', 'Head'],

  // Minimum score (0–100) required to set matchesICP = true
  minScore: 70,

  // Point values for each passing criterion (must sum to 100)
  scores: {
    country:       25,
    employeeRange: 25,
    industry:      20,
    decisionTitle: 20,
    domain:        10,
  },
};
