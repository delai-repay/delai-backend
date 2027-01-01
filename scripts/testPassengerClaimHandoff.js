import assert from 'node:assert/strict';
import express from 'express';
import { createBetaService, installBetaRoutes } from '../src/beta/betaService.js';
import { DARWIN_ACTUAL_ARRIVAL_SOURCE, DARWIN_BOARD_SOURCE } from '../src/delays/nationalRailDarwinClient.js';
import { HSP_ACTUAL_ARRIVAL_SOURCE } from '../src/delays/nationalRailHspClient.js';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const claimId = '33333333-3333-4333-8333-333333333333';
const delayId = '44444444-4444-4444-8444-444444444444';

function fixture() {
  const delay = { id: delayId, user_id: owner, service_date: '2027-01-04', delay_date: '2027-01-04',
    operator: 'Greater Anglia', origin_station: 'London Liverpool Street', destination_station: 'Hatfield Peverel',
    scheduled_departure_time: '18:42:00', delay_minutes: 18, service_status: 'delayed',
    service_identifier: 'fixture-exact-service', passenger_confirmation_status: 'confirmed',
    scheduled_arrival_time: '19:05', actual_arrival_time: '19:23', source: DARWIN_ACTUAL_ARRIVAL_SOURCE };
  const claim = { id: claimId, user_id: owner, detected_delay_id: delayId, detected_delays: delay,
    status: 'prepared', submission_status: 'not_started', claim_type: 'delay_repay', payment_status: 'not_paid',
    decision_status: 'unknown', compensation_payment_status: 'unverified', prepared_summary: 'Must not expose 999999999.' };
  const ticket = { user_id: owner, operator: 'Greater Anglia', origin_crs: 'HAP', destination_crs: 'LST',
    ticket_type: 'Annual season ticket', ticket_cost: '5620.00', valid_from: '2026-10-01', valid_until: '2027-09-30', smartcard_number: '999999999' };
  const tables = { claims: [claim], season_tickets: [ticket], claim_operator_events: [], beta_customer_reports: [],
    operator_submission_attempts: [], beta_members: [{ user_id: owner, status: 'active' }], beta_account_requests: [],
    beta_submission_intents: [], claim_submission_approvals: [], automation_jobs: [] };
  const errors = new Set(), calls = [];
  const supabase = { from(table) {
    const filters = [];
    let single = false, limit = Infinity;
    const query = {
      select() { calls.push(table); return query; },
      eq(key, value) { filters.push(row => row[key] === value); return query; },
      in(key, values) { filters.push(row => values.includes(row[key])); return query; },
      order() { return query; }, limit(count) { limit = count; return query; },
      maybeSingle() { single = true; return query; },
      then(resolve, reject) {
        return Promise.resolve().then(() => {
          if (errors.has(table)) return { data: null, error: new Error('fixture unavailable') };
          assert.ok(Array.isArray(tables[table]), `unexpected table ${table}`);
          const rows = tables[table].filter(row => filters.every(filter => filter(row))).slice(0, limit);
          return { data: single ? rows[0] || null : rows, error: null };
        }).then(resolve, reject);
      },
    };
    return query;
  } };
  const env = { BETA_PASSENGER_HANDOFF_ENABLED: 'true' };
  const service = createBetaService({ supabase, env, now: () => new Date('2027-01-05T12:00:00Z') });
  return { service, env, tables, claim, delay, ticket, errors, calls, read: () => service.claimDetail(owner, claimId) };
}

const f = fixture();
const expected = { version: 1, claim_id: claimId, operator: 'Greater Anglia',
  journey: { from: 'London Liverpool Street', to: 'Hatfield Peverel', date: '2027-01-04', departure: '18:42', deadline: '2027-02-01' },
  ticket: { type: 'Annual season ticket', start: '2026-10-01', end: '2027-09-30', price_pence: 562000 } };
const response = await f.read();
assert.deepEqual(response.passenger_handoff, expected);
assert.equal(response.claim.submission_status, 'not_started');
assert.equal(JSON.stringify(response).includes('999999999'), false);
assert.equal(Object.hasOwn(response.passenger_handoff.journey, 'delay_minutes'), false);

const hsp=fixture();
Object.assign(hsp.delay,{source:HSP_ACTUAL_ARRIVAL_SOURCE,service_identifier:'hsp:202701041234567'});
assert.deepEqual((await hsp.read()).passenger_handoff,expected);
hsp.delay.actual_arrival_time='19:15';
assert.equal((await hsp.read()).passenger_handoff,undefined,'HSP arrival and claimed delay must agree');

const block = [
  ['flag disabled', x => delete x.env.BETA_PASSENGER_HANDOFF_ENABLED],
  ['sending enabled', x => x.env.GREATER_ANGLIA_FINAL_SUBMIT_ENABLED = 'true'],
  ['fee collection enabled', x => x.env.PAYMENTS_FEE_COLLECTION_ENABLED = 'true'],
  ['inactive membership', x => x.tables.beta_members[0].status = 'suspended'],
  ['account deletion', x => x.tables.beta_account_requests.push({ user_id: owner, kind: 'deletion', status: 'open' })],
  ['unconfirmed passenger', x => x.delay.passenger_confirmation_status = 'pending'],
  ['no exact departure', x => x.delay.scheduled_departure_time = 'Evening'],
  ['no exact service', x => x.delay.service_identifier = null],
  ['legacy Darwin arrival could be a forecast', x => x.delay.source = DARWIN_BOARD_SOURCE],
  ['not a pilot station', x => x.delay.origin_station = 'Shenfield'],
  ['unknown operator', x => x.delay.operator = null],
  ['cancelled service', x => x.delay.service_status = 'cancelled'],
  ['unqualified recorded delay', x => x.delay.delay_minutes = 14],
  ['wrong season ticket', x => x.ticket.valid_from = '2027-01-05'],
  ['expired deadline', x => x.claim.submission_deadline_date = '2027-01-04'],
  ['conflicting dates', x => x.delay.delay_date = '2027-01-02'],
  ['future journey', x => x.delay.service_date = x.delay.delay_date = '2027-01-06'],
  ['future departure today', x => x.delay.service_date = x.delay.delay_date = '2027-01-05'],
  ['refund', x => x.claim.claim_type = 'cancellation_refund'],
  ['reference recorded', x => x.claim.operator_reference = 'GA/DR/123'],
  ['uncertain prior submission', x => x.claim.submission_error = 'Greater Anglia may have received this claim. Check the operator receipt before another attempt.'],
  ['prior timestamp', x => x.claim.submission_attempted_at = '2027-01-05T11:00:00Z'],
  ['another passenger’s linked journey', x => x.delay.user_id = other],
  ['carryover approval', x => x.tables.claim_submission_approvals.push({ id: delayId, claim_id: claimId, user_id: owner, status: 'consumed' })],
  ['reserved send', x => x.tables.beta_submission_intents.push({ id: delayId, claim_id: claimId, user_id: owner })],
  ['active submission job', x => x.tables.automation_jobs.push({ id: delayId, claim_id: claimId, user_id: owner, job_type: 'claim_submit', status: 'queued' })],
  ['previous operator attempt', x => x.tables.operator_submission_attempts.push({ id: delayId, claim_id: claimId, user_id: owner })],
  ['reported operator receipt', x => x.tables.beta_customer_reports.push({ id: delayId, claim_id: claimId, user_id: owner, kind: 'receipt' })],
  ['verified operator update', x => x.tables.claim_operator_events.push({ id: delayId, claim_id: claimId, user_id: owner, applied: true })],
  ['prior send check unavailable', x => x.errors.add('beta_submission_intents')],
];
for (const [name, set] of block) {
  const caseData = fixture();
  set(caseData);
  assert.equal((await caseData.read()).passenger_handoff, undefined, name);
}

const app = express();
const next = (_req, _res, n) => n();
installBetaRoutes(app, { service: f.service, rateLimit: next, earlyLimit: next,
  requireAuthenticatedUser(req, res, n) {
    const id = req.headers.authorization;
    if (!id) return res.sendStatus(401);
    req.authUser = { id };
    return n();
  },
});
const server = await new Promise(resolve => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
try {
  const url = `http://127.0.0.1:${server.address().port}/beta/claims/${claimId}`;
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url, { headers: { Authorization: other } })).status, 404);
  const owned = await fetch(url, { headers: { Authorization: owner } });
  assert.equal(owned.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await owned.json()).passenger_handoff, expected);
} finally {
  await new Promise(resolve => server.close(resolve));
}
console.log(`Passenger handoff backend: ${block.length} block cases and authenticated read-only review passed.`);
