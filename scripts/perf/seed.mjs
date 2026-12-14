/**
 * Deterministic seed-data generator (queue item 21).
 *
 * Generates the in-process dataset the perf scenarios run against, at a
 * stated scale, from a fixed PRNG seed — same input, same data, so
 * baseline numbers are comparable run to run. It deliberately does NOT
 * write to a database: seeding a disposable stack goes through the
 * platform's own fixtures/onboarding (RLS, consent, audit rows must be
 * real), and the HTTP mode of run.mjs documents that prerequisite.
 * The shapes here mirror the hot-path row shapes (inbox ordering,
 * customer search fields, campaign eligibility inputs).
 */
import { mulberry32 } from './lib.mjs';

export const SCALE_PRESETS = {
  small: {
    tenants: 2,
    customersPerTenant: 1_000,
    conversationsPerTenant: 500,
    ticketsPerTenant: 200,
    recipients: 1_000,
  },
  medium: {
    tenants: 10,
    customersPerTenant: 10_000,
    conversationsPerTenant: 5_000,
    ticketsPerTenant: 2_000,
    recipients: 10_000,
  },
  large: {
    tenants: 50,
    customersPerTenant: 20_000,
    conversationsPerTenant: 20_000,
    ticketsPerTenant: 10_000,
    recipients: 50_000,
  },
};

const FIRST_NAMES = [
  'Ahmed',
  'Fatma',
  'Mohamed',
  'Sara',
  'Omar',
  'Nour',
  'Karim',
  'Layla',
  'Youssef',
  'Mona',
];
const LAST_NAMES = [
  'Hassan',
  'Ibrahim',
  'Ali',
  'Mahmoud',
  'Said',
  'Khalil',
  'Aziz',
  'Farouk',
  'Nasser',
  'Haddad',
];
const CHANNELS = ['WHATSAPP', 'INSTAGRAM', 'MESSENGER', 'EMAIL', 'WEB_CHAT'];
const STATUSES = ['OPEN', 'PENDING', 'CLOSED'];

export function generateDataset(scale = SCALE_PRESETS.medium, seed = 42) {
  const random = mulberry32(seed);
  const pick = (items) => items[Math.floor(random() * items.length)];
  const tenants = [];
  for (let tenantIndex = 0; tenantIndex < scale.tenants; tenantIndex += 1) {
    const tenantId = `tenant-${tenantIndex}`;
    const customers = Array.from({ length: scale.customersPerTenant }, (_, index) => ({
      id: `${tenantId}-customer-${index}`,
      tenantId,
      displayName: `${pick(FIRST_NAMES)} ${pick(LAST_NAMES)} ${index}`,
      phone: `+2010${String(10_000_000 + Math.floor(random() * 89_999_999))}`,
      status: random() < 0.95 ? 'ACTIVE' : 'ARCHIVED',
    }));
    const conversations = Array.from({ length: scale.conversationsPerTenant }, (_, index) => ({
      id: `${tenantId}-conversation-${index}`,
      tenantId,
      customerId: customers[Math.floor(random() * customers.length)].id,
      channel: pick(CHANNELS),
      status: pick(STATUSES),
      lastMessageAt: Date.now() - Math.floor(random() * 30 * 24 * 3600 * 1000),
      lastInboundAt: Date.now() - Math.floor(random() * 30 * 24 * 3600 * 1000),
      lastOutboundAt: Date.now() - Math.floor(random() * 30 * 24 * 3600 * 1000),
      preview: 'Seeded message preview text for inbox rendering cost',
    }));
    const tickets = Array.from({ length: scale.ticketsPerTenant }, (_, index) => ({
      id: `${tenantId}-ticket-${index}`,
      tenantId,
      status: pick(['OPEN', 'PENDING', 'RESOLVED', 'CLOSED']),
      createdAt: Date.now() - Math.floor(random() * 30 * 24 * 3600 * 1000),
    }));
    tenants.push({ tenantId, customers, conversations, tickets });
  }
  const recipients = Array.from({ length: scale.recipients }, (_, index) => ({
    customerId: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
    customerStatus: random() < 0.97 ? 'ACTIVE' : 'ARCHIVED',
    consentStatus: random() < 0.8 ? 'OPTED_IN' : random() < 0.5 ? 'UNKNOWN' : 'OPTED_OUT',
    suppressedUntil: null,
    campaignSuppressed: random() < 0.02,
    hasDispatchableConversation: random() < 0.9,
  }));
  return { scale, seed, tenants, recipients };
}

export function datasetManifest(dataset) {
  return {
    seed: dataset.seed,
    tenants: dataset.tenants.length,
    customers: dataset.tenants.reduce((sum, tenant) => sum + tenant.customers.length, 0),
    conversations: dataset.tenants.reduce((sum, tenant) => sum + tenant.conversations.length, 0),
    tickets: dataset.tenants.reduce((sum, tenant) => sum + tenant.tickets.length, 0),
    campaignRecipients: dataset.recipients.length,
  };
}
