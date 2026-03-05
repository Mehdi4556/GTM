const axios = require('axios');
const { withRetry, isTransientError } = require('../utils/retry');
const { limiters } = require('../utils/rateLimiter');
const logger = require('../utils/logger');

const BASE_URL = 'https://api.hunter.io/v2';

/**
 * Enrich a lead via Hunter.io Email Finder / Email Verifier.
 * Uses the email-finder endpoint when domain + name are available,
 * otherwise verifies the existing email and extracts what it can.
 *
 * @param {{ email: string, firstName?: string, lastName?: string, domain?: string }} lead
 * @returns {Promise<object|null>}
 */
async function enrichWithHunter(lead) {
  return withRetry(
    () =>
      limiters.hunter.throttle(async () => {
        const start = Date.now();

        // If we have a domain + name, try to find/confirm the email
        const endpoint =
          lead.domain && (lead.firstName || lead.lastName)
            ? _findByName(lead)
            : _verifyEmail(lead);

        const data = await endpoint;
        logger.debug('[hunter] enrichment result', { email: lead.email, latency: Date.now() - start });
        return data;
      }),
    {
      label: `hunter:${lead.email}`,
      shouldRetry: isTransientError,
    }
  );
}

async function _verifyEmail(lead) {
  const response = await axios.get(`${BASE_URL}/email-verifier`, {
    params: { email: lead.email, api_key: process.env.HUNTER_API_KEY },
    timeout: 10_000,
  });

  const d = response.data?.data;
  if (!d || d.status === 'invalid') return null;

  return {
    firstName: d.first_name || null,
    lastName: d.last_name || null,
    domain: d.domain || null,
    company: d.company || null,
    linkedinUrl: null,
    phone: d.phone_number || null,
    title: d.position || null,
    source: 'hunter',
  };
}

async function _findByName(lead) {
  const response = await axios.get(`${BASE_URL}/email-finder`, {
    params: {
      domain: lead.domain,
      first_name: lead.firstName,
      last_name: lead.lastName,
      api_key: process.env.HUNTER_API_KEY,
    },
    timeout: 10_000,
  });

  const d = response.data?.data;
  if (!d?.email) return null;

  return {
    email: d.email,
    firstName: lead.firstName || null,
    lastName: lead.lastName || null,
    domain: lead.domain,
    company: null,
    phone: null,
    title: d.position || null,
    linkedinUrl: d.linkedin || null,
    source: 'hunter',
  };
}

module.exports = { enrichWithHunter };
