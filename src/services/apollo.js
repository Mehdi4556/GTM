const axios = require('axios');
const { withRetry, isTransientError } = require('../utils/retry');
const { limiters } = require('../utils/rateLimiter');
const logger = require('../utils/logger');

const BASE_URL = 'https://api.apollo.io/v1';

/**
 * Enrich a lead via Apollo.io People Match API.
 * Returns a normalized lead object or null if no match found.
 *
 * @param {{ email: string, firstName?: string, lastName?: string, domain?: string }} lead
 * @returns {Promise<object|null>}
 */
async function enrichWithApollo(lead) {
  return withRetry(
    () =>
      limiters.apollo.throttle(async () => {
        const start = Date.now();
        const response = await axios.post(
          `${BASE_URL}/people/match`,
          {
            email: lead.email,
            first_name: lead.firstName,
            last_name: lead.lastName,
            domain: lead.domain,
            reveal_personal_emails: false,
          },
          {
            headers: {
              'Content-Type': 'application/json',
              'Cache-Control': 'no-cache',
              'X-Api-Key': process.env.APOLLO_API_KEY,
            },
            timeout: 10_000,
          }
        );

        const person = response.data?.person;
        if (!person) return null;

        logger.debug('[apollo] match found', { email: lead.email, latency: Date.now() - start });

        return normalizeApolloResponse(person);
      }),
    {
      label: `apollo:${lead.email}`,
      shouldRetry: isTransientError,
    }
  );
}

function normalizeApolloResponse(person) {
  return {
    firstName: person.first_name || null,
    lastName: person.last_name || null,
    title: person.title || null,
    company: person.organization?.name || null,
    domain: person.organization?.primary_domain || null,
    linkedinUrl: person.linkedin_url || null,
    phone: person.phone_numbers?.[0]?.sanitized_number || null,
    city: person.city || null,
    country: person.country || null,
    industry: person.organization?.industry || null,
    employeeCount: person.organization?.estimated_num_employees || null,
    source: 'apollo',
  };
}

module.exports = { enrichWithApollo };
