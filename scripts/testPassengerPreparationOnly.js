import assert from 'node:assert/strict';
import fs from 'node:fs';
import { isPassengerPreparationOnly, isNewPassengerDraft } from '../src/beta/passengerClaimPreparation.js';
import { claimLifecycle } from '../src/shared/betaPolicy.js';
import { isCancelledService } from '../src/delays/journeyDisruptionRouting.js';
import { HSP_ACTUAL_ARRIVAL_SOURCE } from '../src/delays/nationalRailHspClient.js';

const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const delay = { id: 'journey-fixture', user_id: 'passenger-fixture', operator: 'Greater Anglia', service_status: 'delayed',
  origin_station: 'Hatfield Peverel', destination_station: 'London Liverpool Street',
  passenger_confirmation_status: 'confirmed', scheduled_departure_time: '07:45' };
const draft = { id: 'claim-fixture', user_id: delay.user_id, detected_delay_id: delay.id,
  claim_type: 'delay_repay', status: 'draft', submission_status: 'not_started' };
const prepared = { ...draft, status: 'prepared' };
const job = { claim_id: draft.id, user_id: delay.user_id };

let passed = 0;
async function test(label, execute) {
  try { await execute(); passed++; }
  catch (error) { throw new Error(label, { cause: error }); }
}
function section(start, end) {
  const first = src.indexOf(start), last = src.indexOf(end, first + start.length);
  assert.ok(first >= 0 && last > first);
  return src.slice(first, last).trim();
}
function fixture(claim, opts = {}) {
  const calls = { queued: [], prepared: 0, mutations: 0, submitChecks: 0 };
  const journey = { ...delay, ...opts.delay };
  const data = (table, columns) => table === 'claims'
    ? (claim && columns.startsWith('*,detected_delays') ? { ...claim, detected_delays: columns.includes(',source)') ? journey : { ...journey, source: undefined } } : claim)
    : table === 'detected_delays' ? journey : null;
  const supabaseAdmin = { from(table) {
    let inserted, columns = '*';
    const q = {
      select(next) { columns = next; return q; }, eq() { return q; },
      insert(rows) { calls.mutations++; inserted = rows[0]; return q; },
      maybeSingle() { return Promise.resolve({ data: data(table, columns), error: null }); },
      single() { return Promise.resolve({ data: { ...inserted, id: draft.id }, error: null }); },
    };
    return q;
  } };
  const deps = {
    process: { env: opts.env || {} }, supabaseAdmin,
    isPassengerPreparationOnly, isNewPassengerDraft, claimLifecycle, isCancelledService,
    withTimeout: query => query,
    normaliseExactServiceTime: value => value,
    prepareClaimRecord: async () => { calls.prepared++; return prepared; },
    queueAutomationJob: async payload => { calls.queued.push(payload); return payload; },
    betaService: { assertExecution: async () => {} },
    evaluateAndPersistGreaterAngliaDeadline: async () => { calls.submitChecks++; return { eligible: false }; },
    buildSafeClaimResponse: row => row,
  };
  const run = (name, tail, ...args) => new Function(...Object.keys(deps), `return (${section('async function '+name+'(', tail)});`)(...Object.values(deps))(...args);
  const manual = async () => {
    let handler;
    const register = { ...deps, app: { post: (...args) => { handler = args.at(-1); } },
      requireAuthenticatedUser: () => {}, requireSafeBetaSubmission: () => {}, claimMutationRateLimiter: () => {}, requireClaimId: () => {},
    };
    new Function(...Object.keys(register), section('app.post("/submit-claim-with-delai",', '\napp.post('))(...Object.values(register));
    let status = 200, body;
    const res = { status(value) { status = value; return res; }, json(value) { body = value; return res; } };
    await handler({ authUser: { id: delay.user_id }, body: { claim_id: draft.id } }, res);
    return { status, body };
  };
  return { calls, manual,
    confirm: () => run('ensureClaimForDetectedDelay', '\nasync function ensureCancelledAbandonedCompensationCase(', journey),
    prepare: () => run('processClaimPrepareJob', '\nasync function processCancellationCompensationSubmitJob(', job),
    submit: () => run('processClaimSubmitJob', '\nasync function queueAutomationJob(', job),
  };
}

await test('pilot scope uses both directions and stays independent of review visibility', () => {
  assert.equal(isPassengerPreparationOnly({}, draft, delay), true);
  assert.equal(isPassengerPreparationOnly({ BETA_PASSENGER_HANDOFF_ENABLED: 'true' }, draft, {
    ...delay, origin_station: delay.destination_station, destination_station: delay.origin_station,
  }), true);
});
await test('HSP preparation and submission workers keep the claim in passenger review even if global switches change', async () => {
  const options = { delay: { source: HSP_ACTUAL_ARRIVAL_SOURCE }, env: {
    ENABLE_GREATER_ANGLIA_LIVE_SUBMISSION: 'true', GREATER_ANGLIA_FINAL_SUBMIT_ENABLED: 'true', PAYMENTS_FEE_COLLECTION_ENABLED: 'true',
  } };
  const preparedFixture = fixture(draft, options);
  assert.equal((await preparedFixture.prepare()).claim.status, 'prepared');
  assert.equal(preparedFixture.calls.queued.length, 0);
  const sendFixture = fixture(prepared, options);
  assert.equal((await sendFixture.submit()).code, 'passenger_preparation_only');
  assert.equal(sendFixture.calls.submitChecks + sendFixture.calls.mutations, 0);
  assert.equal((await sendFixture.confirm()).passengerPreparationOnly, true);
  assert.equal(sendFixture.calls.queued.length, 0);
});
await test('cancellations, other routes and operators leave this workflow alone', () => {
  assert.equal(isPassengerPreparationOnly({}, draft, { ...delay, service_status: 'cancelled' }), false);
  assert.equal(isPassengerPreparationOnly({}, draft, { ...delay, destination_station: 'Chelmsford' }), false);
  assert.equal(isPassengerPreparationOnly({}, draft, { ...delay, operator: 'Other operator' }), false);
  assert.equal(isPassengerPreparationOnly({}, { ...draft, claim_type: 'cancellation_refund' }, delay), false);
});
await test('confirmation creates a draft and queues preparation only', async () => {
  const f = fixture(null);
  const result = await f.confirm();
  assert.equal(result.claim.status, 'draft');
  assert.deepEqual(f.calls.queued.map(a => a.jobType), ['claim_prepare']);
});
await test('preparation leaves a fresh draft prepared and unattempted', async () => {
  const f = fixture(draft);
  const result = await f.prepare();
  assert.deepEqual(result.claim, prepared);
  assert.equal(result.claim.submission_status, 'not_started');
  assert.equal(f.calls.prepared, 1);
  assert.equal(f.calls.queued.length, 0);
});
await test('an old attempt is not cleared during preparation', async () => {
  const previouslyAttempted = { ...draft, submission_attempted_at: '2026-10-27T11:35:14Z' };
  const f = fixture(previouslyAttempted);
  const result = await f.prepare();
  assert.equal(result.blocked, true);
  assert.deepEqual(result.claim, previouslyAttempted);
  assert.equal(f.calls.prepared + f.calls.queued.length + f.calls.mutations, 0);
});
await test('a second confirmation cannot queue submission for a prepared claim', async () => {
  const f = fixture(prepared);
  const result = await f.confirm();
  assert.equal(result.passengerPreparationOnly, true);
  assert.equal(f.calls.queued.length, 0);
});
await test('a previously queued submit stops before touching the claim', async () => {
  const f = fixture(prepared);
  const result = await f.submit();
  assert.equal(result.code, 'passenger_preparation_only');
  assert.equal(result.blocked, true);
  assert.equal(f.calls.submitChecks + f.calls.prepared + f.calls.queued.length + f.calls.mutations, 0);
});
await test('uncertain prior submission remains under review', async () => {
  const f = fixture({ ...prepared, receipt_status: 'uncertain' });
  const result = await f.submit();
  assert.equal(result.code, 'submission_uncertain');
  assert.equal(f.calls.submitChecks + f.calls.mutations, 0);
});
await test('normal operator preparation remains available when its switches are enabled', async () => {
  const f = fixture(prepared, { env: { ENABLE_GREATER_ANGLIA_LIVE_SUBMISSION: 'true', GREATER_ANGLIA_PLAYWRIGHT_EXECUTOR_ENABLED: 'true' } });
  await f.prepare();
  assert.equal(f.calls.queued[0]?.jobType, 'claim_submit');
});
await test('manual preparation prepares an untouched draft without attempting submission', async () => {
  const f = fixture(draft);
  const { status, body } = await f.manual();
  assert.equal(status, 200);
  assert.equal(body.submitted, false);
  assert.equal(body.claim_status, 'prepared');
  assert.equal(body.submission_status, 'not_started');
  assert.equal(f.calls.prepared, 1);
  assert.equal(f.calls.queued.length + f.calls.mutations, 0);
});
await test('manual action does not wipe old submission review details', async () => {
  const old = { ...prepared, submission_status: 'awaiting_operator_integration', submission_error: 'receipt being checked' };
  const f = fixture(old);
  const { body } = await f.manual();
  assert.deepEqual(body.claim, old);
  assert.equal(f.calls.prepared + f.calls.queued.length + f.calls.mutations, 0);
});

console.log(`Passenger preparation routing: ${passed} checks passed. Synthetic journeys and jobs only.`);
