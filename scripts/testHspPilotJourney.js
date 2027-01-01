import assert from 'node:assert/strict';
import { createBetaService, scopeFor } from '../src/beta/betaService.js';
import { runHspPilot } from '../src/beta/hspPilot.js';
import { createNationalRailHspClient, HSP_ACTUAL_ARRIVAL_SOURCE } from '../src/delays/nationalRailHspClient.js';
import { journeyConfirmationState } from '../src/beta/journeyConfirmationPolicy.js';
import { AUTHORITY_VERSION, UUID } from '../src/shared/betaPolicy.js';

const owner = '00000000-0000-4000-8000-000000000001';
const commuteId = '00000000-0000-4000-8000-000000000002';
const other = '00000000-0000-4000-8000-000000000003';
const now = () => new Date('2026-12-30T16:00:00Z');
const input = { date: '2026-12-22', from: 'HAP', to: 'LST', departure: '07:27' };
const rid = '202612227102901';
const matches = () => ({ header: { from_location: 'HAP', to_location: 'LST' }, Services: [
  { serviceAttributesMetrics: { origin_location: 'COL', destination_location: 'LST', toc_code: 'LE', gbtt_ptd: '0727', gbtt_pta: '0813', rids: [rid] } },
  { serviceAttributesMetrics: { origin_location: 'CLT', destination_location: 'LST', toc_code: 'LE', gbtt_ptd: '0756', gbtt_pta: '0840', rids: ['202612227102902'] } },
] });
const train = actual => ({ serviceAttributesDetails: {
  date_of_service: input.date, toc_code: 'LE', rid, locations: [
    { location: 'COL', gbtt_ptd: '0701' }, { location: 'HAP', gbtt_ptd: '0727' },
    { location: 'SNF', gbtt_ptd: '0755' }, { location: 'LST', gbtt_pta: '0813', actual_ta: actual },
  ],
} });

function fixture({ actual = '0832', metric = matches(), detail, write = true, status = 200, beforeDetails } = {}) {
  const env = { NATIONAL_RAIL_HSP_API_KEY: 'test-key-no-network', NATIONAL_RAIL_HSP_PILOT_ENABLED: write ? 'true' : 'false' };
  const commute = { id: commuteId, user_id: owner, operator: 'Greater Anglia', origin_station: 'Hatfield Peverel', destination_station: 'London Liverpool Street',
    outbound_time: '07:10-08:50', return_time: '17:30-19:30', travel_days: ['Monday','Tuesday','Wednesday','Thursday','Friday'], monitoring_paused: false };
  const ticket = { id: other, user_id: owner, operator: 'Greater Anglia', origin_station: commute.origin_station, destination_station: commute.destination_station,
    ticket_type: 'Annual season ticket', ticket_cost: 5000, valid_from: '2026-12-01', valid_until: '2027-11-30', smartcard_number: '987654321' };
  const state = { beta_members: [{ user_id: owner, status: 'active' }], commutes: [commute], season_tickets: [ticket],
    beta_authorities: [{ user_id: owner, status: 'active', version: AUTHORITY_VERSION, scope_hash: scopeFor(ticket, commute).hash }],
    beta_account_requests: [], detected_delays: [] };
  const calls = { hsp: [], writes: [], tables: [], delays: [] };
  let insertBarrier;
  const db = { from(table) {
    calls.tables.push(table);
    assert.ok(Object.hasOwn(state, table), `unexpected table ${table}`);
    const filters = [];
    let limit = Infinity, candidate;
    async function execute(single = false) {
      if (candidate) {
        assert.equal(table, 'detected_delays');
        if (insertBarrier) await insertBarrier();
        if (state[table].some(row => row.id === candidate.id)) return { data: null, error: { code: '23505' } };
        state[table].push(candidate);
        calls.writes.push(candidate);
        return { data: { id: candidate.id }, error: null };
      }
      const matching = state[table].filter(row => filters.every(filter=>filter(row))).slice(0, limit);
      return { data: single ? matching[0] || null : matching, error: null };
    }
    const query = {
      select:()=>query, eq:(key,value)=>(filters.push(row=>row[key]===value),query),
      in:(key,values)=>(filters.push(row=>values.includes(row[key])),query),
      or(condition) {
        const alternatives=condition.split(',').map(text=>text.split('.eq.'));
        assert.equal(alternatives.length,2);
        assert.deepEqual(alternatives.map(([key])=>key),['service_date','delay_date']);
        filters.push(row=>alternatives.some(([key,value])=>row[key]===value));
        return query;
      },
      limit:n=>(limit=n,query), insert:row=>(candidate=row,query), maybeSingle:()=>execute(true),
      single:()=>execute(true), then:(resolve,reject)=>execute().then(resolve,reject),
    };
    return query;
  } };
  const beta = createBetaService({ supabase:db, now });
  const hsp = createNationalRailHspClient({ env, now, pause: async delay=>calls.delays.push(delay), fetchImpl: async (url,opts)=>{
    assert.equal(new URL(url).origin, 'https://api1.raildata.org.uk');
    assert.equal(opts.headers['x-apikey'],env.NATIONAL_RAIL_HSP_API_KEY);
    assert.equal(opts.method,'POST');
    assert.equal(opts.redirect,'manual');
    calls.hsp.push({ path:new URL(url).pathname, body:JSON.parse(opts.body) });
    if (url.endsWith('serviceMetrics')) return new Response(JSON.stringify(metric),{status});
    assert.ok(url.endsWith('serviceDetails'));
    await beforeDetails?.(state,env);
    return new Response(JSON.stringify(detail ?? train(actual)),{status:200});
  } });
  return {env,state,commute,ticket,calls,run:(options={})=>runHspPilot({input,db,beta,hsp,env,now,...options}),
    raceInserts() {
      let count=0, release;
      const both=new Promise(resolve=>release=resolve);
      insertBarrier=()=>{ if(++count===2) release(); return both; };
    },
  };
}

let passed = 0;
async function test(label, execute) {
  try { await execute(); passed++; }
  catch (error) { throw new Error(label, { cause: error }); }
}

await test('sample train from Colchester verifies the Hatfield stop and records an early arrival without touching Supabase', async ()=>{
  const f=fixture({actual:'0807'});
  const result=await f.run();
  assert.equal(result.status,'recorded_arrival_verified');
  assert.equal(result.evidence.from_crs,'HAP');
  assert.equal(result.evidence.delay_minutes,-6);
  assert.equal(result.evidence.threshold_met,false);
  assert.equal(result.candidate_created,false);
  assert.deepEqual(f.calls.tables,[]);
  assert.deepEqual(f.calls.hsp[0].body,{from_loc:'HAP',to_loc:'LST',from_time:'0722',to_time:'0733',from_date:'2026-12-22',to_date:'2026-12-22',days:'WEEKDAY'});
  assert.deepEqual(f.calls.hsp[1].body,{rid});
  assert.deepEqual(f.calls.delays,[1200]);
});
await test('early and 14-minute-late trains cannot create candidates', async ()=>{
  for (const actual of ['0807','0827']) {
    const f=fixture({actual});
    assert.equal((await f.run({queue:true})).status,'below_delay_threshold');
    assert.equal(f.calls.writes.length,0);
  }
});
await test('a recorded delay on the threshold creates one owner-scoped pending Home prompt with no claim or send work', async ()=>{
  const f=fixture({actual:'0828'});
  const r=await f.run({queue:true});
  assert.equal(r.status,'pending_passenger_confirmation');
  assert.equal(f.calls.writes.length,1);
  const [candidate]=f.calls.writes;
  assert.equal(candidate.source,HSP_ACTUAL_ARRIVAL_SOURCE);
  assert.equal(candidate.passenger_confirmation_status,'pending');
  assert.equal(candidate.status,'awaiting_confirmation');
  assert.equal(candidate.candidate_rank,1);
  assert.equal(candidate.user_id,owner);
  assert.equal(candidate.commute_id,commuteId);
  assert.equal(candidate.delay_minutes,15);
  assert.equal(candidate.actual_arrival_time,'08:28');
  assert.equal(candidate.service_date,input.date);
  assert.equal(candidate.service_identifier,`hsp:${rid}`);
  assert.equal(candidate.id,r.candidate_id);
  assert.ok(UUID.test(candidate.id));
  assert.equal(journeyConfirmationState(candidate,{now:now()}).actionable,true);
  assert.equal((await f.run({queue:true})).status,'candidate_already_exists');
  assert.equal(f.calls.hsp.length,2);
});
await test('a past Darwin candidate blocks the same window even if service IDs and commute row differ', async ()=>{
  const f=fixture();
  f.state.detected_delays.push({ id:other, user_id:owner, commute_id:other, direction:'outbound',
    delay_date:input.date, origin_station:'Hatfield Peverel', destination_station:'London Liverpool Street', service_identifier:'darwin-old-id' });
  assert.equal((await f.run({queue:true})).status,'candidate_already_exists');
  assert.deepEqual(f.calls.hsp,[]);
  assert.deepEqual(f.calls.writes,[]);
});
await test('a concurrent retry cannot insert a duplicate candidate', async ()=>{
  const f=fixture(); f.raceInserts();
  const results=await Promise.all([f.run({queue:true}),f.run({queue:true})]);
  assert.deepEqual(results.map(x=>x.status).sort(),['candidate_already_exists','pending_passenger_confirmation']);
  assert.equal(f.calls.writes.length,1);
  assert.equal(results[0].candidate_id,results[1].candidate_id);
});
await test('an opt-in switch and the global submission and fee locks gate writes before any feed calls', async ()=>{
  const f=fixture({write:false});
  assert.equal((await f.run({queue:true})).status,'hsp_pilot_write_disabled');
  assert.equal(f.calls.hsp.length,0);
  for (const name of ['GREATER_ANGLIA_FINAL_SUBMIT_ENABLED','GREATER_ANGLIA_CANCELLATION_FINAL_SUBMIT_ENABLED','PAYMENTS_FEE_COLLECTION_ENABLED']) {
    const on=fixture(); on.env[name]='true';
    assert.equal((await on.run({queue:true})).status,'submission_or_fee_switch_not_off');
    assert.equal(on.calls.hsp.length,0);
  }
});
await test('the one-account gate does not select an arbitrary passenger', async ()=>{
  const f=fixture();
  f.state.beta_members.push({user_id:other,status:'active'});
  assert.equal((await f.run({queue:true})).status,'pilot_account_not_isolated');
  assert.equal(f.calls.hsp.length,0);
});
await test('revoked authority during a rail lookup cannot race a candidate write', async ()=>{
  const f=fixture({ beforeDetails: state=>{ state.beta_authorities[0].status='revoked'; } });
  assert.equal((await f.run({queue:true})).status,'pilot_permissions_changed');
  assert.equal(f.calls.writes.length,0);
});
await test('same-day, non-pilot and out-of-claim-window requests never write or call the feed', async ()=>{
  const f=fixture();
  assert.equal((await f.run({queue:true,input:{...input,date:'2026-12-30'}})).status,'invalid_pilot_journey');
  assert.equal((await f.run({queue:true,input:{...input,from:'SNF'}})).status,'invalid_pilot_journey');
  assert.equal((await f.run({queue:true,input:{...input,date:'2026-10-07'}})).status,'journey_outside_claim_window');
  assert.deepEqual(f.calls.hsp,[]);
});
await test('a valid current ticket must also cover the historical day', async ()=>{
  const f=fixture();
  f.ticket.valid_from='2026-12-23';
  f.state.beta_authorities[0].scope_hash=scopeFor(f.ticket,f.commute).hash;
  assert.equal((await f.run({queue:true})).status,'ticket_not_valid_for_journey');
  assert.deepEqual(f.calls.hsp,[]);
});
await test('only the saved directional window is used', async ()=>{
  const f=fixture();
  assert.equal((await f.run({queue:true,input:{...input,departure:'18:45'}})).status,'outside_pilot_journey_scope');
  assert.deepEqual(f.calls.hsp,[]);
});
await test('cancelled, estimated-only, wrong station, wrong time and wrong date details do not verify a journey', async ()=>{
  for (const [change, expected] of [
    [d=>Object.assign(d.locations[3],{actual_ta:'',estimated_ta:'0832'}),'no_recorded_arrival'],
    [d=>{d.locations[3].cancelled=true;},'cancelled_service_not_supported'],
    [d=>{d.locations[1].location='WITH';},'service_stops_mismatch'],
    [d=>{d.locations[1].gbtt_ptd='0726';},'service_stops_mismatch'],
    [d=>{d.date_of_service='2026-12-23';},'service_details_mismatch'],
    [d=>{d.locations[3].actual_ta='0030';},'arrival_times_need_review'],
  ]) {
    const detail=train('0832'); change(detail.serviceAttributesDetails);
    const f=fixture({detail}); assert.equal((await f.run({queue:true})).status,expected);
    assert.equal(f.calls.writes.length,0);
  }
});
await test('same-minute competing RIDs are held before requesting details', async ()=>{
  const metric=matches(); metric.Services.push({serviceAttributesMetrics:{...metric.Services[0].serviceAttributesMetrics,rids:['202612227102910']}});
  const f=fixture({metric});
  assert.equal((await f.run()).status,'ambiguous_departure');
  assert.equal(f.calls.hsp.length,1);
});
await test('gateway limits, redirects and authentication failures are reported without credentials or body leakage', async ()=>{
  for (const [status, label] of [[401,'hsp_access_denied'],[429,'hsp_rate_limited'],[302,'hsp_redirect_rejected']]) {
    const f=fixture({status}); const r=await f.run();
    assert.equal(r.status,label);
    assert.equal(r.stage,'metrics');
    assert.ok(!JSON.stringify(r).includes(f.env.NATIONAL_RAIL_HSP_API_KEY));
    assert.equal(f.calls.hsp.length,1);
  }
});
console.log(`HSP pilot fallback: ${passed} scenarios passed. All feed responses and candidate writes were synthetic.`);
