import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {journeyConfirmationState} from '../src/beta/journeyConfirmationPolicy.js';
import {createBetaService} from '../src/beta/betaService.js';
import {checkCancellationResponse} from '../src/beta/cancellationConfirmation.js';
import {CANCELLATION_COPY} from '../src/shared/cancellationConfirmation.js';

const OWNER='11111111-1111-4111-8111-111111111111';
const OTHER='22222222-2222-4222-8222-222222222222';
const ID='33333333-3333-4333-8333-333333333333';
const COMMUTE='44444444-4444-4444-8444-444444444444';
const now=()=>new Date('2026-11-13T21:38:00Z');
const valid={id:ID,user_id:OWNER,commute_id:COMMUTE,direction:'return',operator:'Greater Anglia',service_date:'2026-11-12',scheduled_departure_time:'18:42:00',delay_minutes:18,candidate_rank:1,passenger_confirmation_status:'pending',origin_station:'London Liverpool Street',destination_station:'Hatfield Peverel',service_status:'delayed'};
let passed=0;
async function test(name,fn){try{await fn();passed++;}catch(error){throw new Error(name,{cause:error});}}
const state=(row,options={})=>journeyConfirmationState(row,{now:now(),...options});
await test('a complete, in-window exact service is actionable',()=>assert.equal(state(valid).actionable,true));
await test('seconds are omitted from the displayed departure',()=>assert.equal(state(valid).departureTime,'18:42'));
await test('the existing 28-day deadline is reused',()=>assert.equal(state(valid).deadlineDate,'2026-12-10'));
await test('the photographed July record is closed before missing-field checks',()=>assert.equal(state({...valid,service_date:'2026-07-05',scheduled_departure_time:null,candidate_rank:null}).state,'closed'));
await test('the last UK deadline day is still eligible',()=>assert.equal(state({...valid,service_date:'2026-10-16'}).actionable,true));
await test('the day after the deadline is closed',()=>assert.equal(state({...valid,service_date:'2026-10-15'}).reason,'confirmation_deadline_expired'));
await test('summer midnight uses the UK calendar day',()=>assert.equal(state({...valid,service_date:'2026-06-01'},{now:new Date('2026-06-29T23:30:00Z')}).reason,'confirmation_deadline_expired'));
await test('a future service is not actionable',()=>assert.equal(state({...valid,service_date:'2026-11-14'}).actionable,false));
for(const value of [null,undefined,'',true,NaN,Infinity,-1,'18 minutes']) {
 await test('invalid delay is held: '+String(value),()=>assert.equal(state({...valid,delay_minutes:value}).actionable,false));
}
await test('a numeric feed string is accepted',()=>assert.equal(state({...valid,delay_minutes:'18'}).delayMinutes,18));
await test('a below-threshold delay is closed',()=>assert.equal(state({...valid,delay_minutes:14}).reason,'confirmation_below_threshold'));
for(const value of [null,'','24:00','18:99'])await test('missing or invalid departure is held: '+String(value),()=>assert.equal(state({...valid,scheduled_departure_time:value}).actionable,false));
await test('a missing rank is held by the overview',()=>assert.equal(state({...valid,candidate_rank:null}).actionable,false));
await test('an explicit valid legacy response does not require a newly added rank',()=>assert.equal(state({...valid,candidate_rank:null},{requireCandidateRank:false}).actionable,true));
await test('a recorded rejection can use the existing correction route',()=>assert.equal(state({...valid,passenger_confirmation_status:'rejected'},{allowRejected:true}).actionable,true));
await test('already answered records are closed',()=>assert.equal(state({...valid,passenger_confirmation_status:'confirmed'}).actionable,false));
await test('an unsupported operator is held',()=>assert.equal(state({...valid,operator:'Other'}).actionable,false));
await test('a cancelled service has its own outcome question, not an ordinary travel action',()=>{const decision=state({...valid,service_status:'cancelled'});assert.equal(decision.state,'cancellation');assert.equal(decision.outcomeActionable,true);assert.equal(decision.actionable,false);});
await test('unsupported station pairs are held',()=>assert.equal(state({...valid,destination_station:'Unknown'}).actionable,false));
await test('invalid calendar dates are held',()=>assert.equal(state({...valid,service_date:'2026-02-30'}).actionable,false));

function fakeClient(delays=[],claims=[]){
 const calls=[],writes=[];
 const tables={detected_delays:delays,claims,beta_members:[{user_id:OWNER,status:'active'}]};
 const client={from(table){let fields='*',filters=[],limit=Infinity,single=false;const query={
  select(value='*'){fields=value;return query;},eq(key,value){calls.push({table,key,value});filters.push(row=>row[key]===value);return query;},
  order(){return query;},limit(value){limit=value;return query;},maybeSingle(){single=true;return query;},
  insert(){writes.push(table);throw new Error('Unexpected write');},update(){writes.push(table);throw new Error('Unexpected write');},upsert(){writes.push(table);throw new Error('Unexpected write');},
  then(resolve,reject){return Promise.resolve().then(()=>{let data=(tables[table]||[]).filter(row=>filters.every(check=>check(row))).slice(0,limit);if(fields!=='*'&&!fields.startsWith('*,'))data=data.map(row=>Object.fromEntries(fields.split(',').map(key=>[key,row[key]])));return {data:single?data[0]||null:data,error:null};}).then(resolve,reject);},
 };return query;}};
 return {client,calls,writes};
}
await test('overview includes safe classifications without changing records',async()=>{
 const rows=[valid,{...valid,id:OTHER,service_date:'2026-11-11',delay_minutes:null},{...valid,id:OWNER,service_date:'2026-07-05'}];
 const before=structuredClone(rows),f=fakeClient(rows);
 const service=createBetaService({supabase:f.client,now,env:{}}),result=await service.overview(OWNER);
 assert.deepEqual(result.delays.map(row=>row.confirmation.state),['ready','checking','closed']);
 assert.deepEqual(rows,before);assert.equal(f.writes.length,0);
});
await test('a separately queried confirmed group suppresses a newer sibling',async()=>{
 const f=fakeClient([valid,{...valid,id:OTHER,passenger_confirmation_status:'confirmed'}]);
 const service=createBetaService({supabase:f.client,now,env:{}});
 assert.equal((await service.overview(OWNER)).delays.length,0);
 assert(f.calls.some(call=>call.key==='passenger_confirmation_status'&&call.value==='confirmed'));
});
await test('another owner’s data does not reach the overview',async()=>{
 const f=fakeClient([{...valid,user_id:OTHER}]);const service=createBetaService({supabase:f.client,now,env:{}});
 assert.equal((await service.overview(OWNER)).delays.length,0);
});

// Run the actual response handler against a bounded in-memory owner lookup.
// Unexpected writes/queues are observable; no portal or live DB is reachable.
const serverSource=await readFile(new URL('../src/server.js',import.meta.url),'utf8');
const begin=serverSource.indexOf('async function handleDelayConfirmationResponse(');
const end=serverSource.indexOf('\napp.post("/prepare-claim"',begin);
assert(begin>=0&&end>begin);
async function respond(row,{owner=OWNER,response='yes'}={}){
 const writes=[],queued=[],lookups=[];let payload,status=200;
 const supabaseAdmin={from(table){let filters=[],change=null;const query={select(){return query;},eq(key,value){filters.push([key,value]);return query;},update(value){change=value;return query;},async maybeSingle(){lookups.push(filters);return {data:filters.every(([key,value])=>row[key]===value)?row:null,error:null};},async single(){writes.push({table,change});return {data:{...row,...change},error:null};}};return query;}};
 const context={supabaseAdmin,withTimeout:async value=>await value,betaService:{confirmationState:(candidate,options)=>state(candidate,options)},checkCancellationResponse,CANCELLATION_COPY,
  isCancelledService:value=>value==='cancelled',findConfirmedDelayForGroup:async()=>null,
  normaliseExactServiceTime:value=>typeof value==='string'?value.slice(0,5):null,
  resolveDelayConfirmationNotification:async()=>0,closeSiblingCandidatesAfterConfirmation:async()=>[],
  ensureClaimForDetectedDelay:async candidate=>{queued.push(candidate.id);return {claim:{id:ID},automationJob:{id:OTHER}};},
  ensureCancelledAbandonedCompensationCase:async candidate=>{queued.push(candidate.id);return {claim:{id:ID},route:{compensationRoute:'cancellation_compensation'}};},
  console:{error(){}},Date,
 };
 const handler=vm.runInNewContext(serverSource.slice(begin,end)+'\nhandleDelayConfirmationResponse;',context);
 const res={status(value){status=value;return res;},json(value){payload=value;return res;}};
 await handler({authUser:{id:owner},body:{detected_delay_id:row.id,response}},res);
 return {status,payload,writes,queued,lookups};
}
for(const [name,change] of [
 ['expired',{service_date:'2026-07-05'}],['missing delay',{delay_minutes:null}],
 ['missing departure',{scheduled_departure_time:null}],['future',{service_date:'2026-11-14'}],
 ['below threshold',{delay_minutes:5}],['unsupported operator',{operator:'Other'}],
])await test('POST refuses '+name+' before writes or jobs',async()=>{const result=await respond({...valid,...change});assert.equal(result.status,409);assert.equal(result.writes.length,0);assert.equal(result.queued.length,0);});
await test('POST enforces owner lookup',async()=>{const result=await respond(valid,{owner:OTHER});assert.equal(result.status,404);assert.equal(result.writes.length,0);assert.equal(result.queued.length,0);});
await test('a valid explicit response keeps the existing preparation path',async()=>{const result=await respond(valid);assert.equal(result.status,200);assert.equal(result.writes.length,1);assert.equal(result.queued.length,1);assert.equal(result.payload.response,'yes');});
await test('the separate cancelled/abandoned route is preserved',async()=>{const result=await respond({...valid,service_status:'cancelled',delay_minutes:null});assert.equal(result.status,200);assert.equal(result.payload.compensation_route,'cancellation_compensation');});
console.log('Mobile Home confirmation policy/API: '+passed+' checks passed. Synthetic data only; no portal, email, payment or live database was used.');
