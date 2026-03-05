const axios = require('axios');
const { withRetry, isTransientError } = require('../utils/retry');
const { limiters } = require('../utils/rateLimiter');
const logger = require('../utils/logger');

const BASE_URL = 'https://person.clearbit.com/v2/combined/find';

/**
 * Enrich a lead via Clearbit Combined (Person + Company) API.
 * Clearbit's combined endpoint returns rich person + company data in one call.
 *
 * @param {{ email: string }} lead
 * @returns {Promise<object|null>}
 */
async function enrichWithClearbit(lead) {
  return withRetry(
    () =>
      limiters.clearbit.throttle(async () => {
        const start = Date.now();
        const response = await axios.get(BASE_URL, {
          params: { email: lead.email },
          auth: { username: process.env.CLEARBIT_API_KEY, password: '' },
          timeout: 15_000, // Clearbit can be slow on first lookup
        });

        const { person, company } = response.data || {};
        if (!person && !company) return null;

        logger.debug('[clearbit] enrichment result', { email: lead.email, latency: Date.now() - start });

        return normalizeClearbitResponse(person, company);
      }),
    {
      label: `clearbit:${lead.email}`,
      shouldRetry: (err) => {
        // Clearbit returns 202 Accepted when queuing async lookup — treat as retry
        if (err.response?.status === 202) return true;
        return isTransientError(err);
      },
    }
  );
}

function normalizeClearbitResponse(person, company) {
  return {
    firstName: person?.name?.givenName || null,
    lastName: person?.name?.familyName || null,
    title: person?.employment?.title || null,
    company: person?.employment?.name || company?.name || null,
    domain: company?.domain || null,
    linkedinUrl: person?.linkedin?.handle
      ? `https://www.linkedin.com/in/${person.linkedin.handle}`
      : null,
    phone: person?.phone || null,
    city: person?.geo?.city || company?.geo?.city || null,
    country: person?.geo?.country || company?.geo?.country || null,
    industry: company?.category?.industry || null,
    employeeCount: company?.metrics?.employees || null,
    source: 'clearbit',
  };
}

module.exports = { enrichWithClearbit };
