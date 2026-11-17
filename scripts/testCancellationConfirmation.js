import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {journeyConfirmationState} from '../src/beta/journeyConfirmationPolicy.js';
import {checkCancellationResponse} from '../src/beta/cancellationConfirmation.js';
import {isCancelledService} from '../src/delays/journeyDisruptionRouting.js';
import {CANCELLATION_COPY} from '../src/shared/cancellationConfirmation.js';

const OWNER='11111111-1111-4111-8111-111111111111',OTHER='22222222-2222-4222-8222-222222222222';
const ID='33333333-3333-4333-8333-333333333333',COMMUTE='44444444-4444-4444-8444-444444444444';
const now=new Date('2026-11-17T09:00:00Z');
const row={id:ID,user_id:OWNER,commute_id:COMMUTE,direction:'return',operator:'Greater Anglia',service_date:'2026-11-12',scheduled_departure_time:'18:42:00',delay_minutes:null,service_status:'cancelled',candidate_rank:1,passenger_confirmation_status:'pending',status:'awaiting_confirmation',origin_station:'London Liverpool Street',destination_station:'Hatfield Peverel'};
const decision=(candidate,options={})=>journeyConfirmationState(candidate,{now,...options});
let passed=0;
async function test(name,fn){try{await fn();passed++;}catch(error){throw new Error(name,{cause:error});}}
await test('the reported cancellation with no delay receives an outcome question',()=>{const r=decision(row);assert.equal(r.state,'cancellation');assert.equal(r.outcomeActionable,true);assert.equal(r.actionable,false);assert.equal(r.delayMinutes,null);});
await test('partial cancellation also needs an explicit whole-journey outcome',()=>assert.equal(decision({...row,service_status:'part_cancelled'}).outcomeActionable,true));
await test('an unknown abandonment status is not enough to enable an action',()=>assert.notEqual(decision({...row,service_status:'abandoned'}).outcomeActionable,true));
for(const change of [{service_date:'2026-07-05'},{service_date:'2026-11-18'},{scheduled_departure_time:null},{candidate_rank:null},{operator:'Other'},{commute_id:null},{direction:null}])await test('incomplete/out-of-window cancellation stays held '+JSON.stringify(change),()=>assert.notEqual(decision({...row,...change}).outcomeActionable,true));

const source=await readFile(new URL('../src/server.js',import.meta.url),'utf8');
const start=source.indexOf('async function handleDelayConfirmationResponse('),end=source.indexOf('\napp.post("/prepare-claim"',start);
assert(start>=0&&end>start);
async function fixture(initial=row,options={}){
 let current=structuredClone(initial),payload,status=200,routeFailures=options.routeFailures||0;
 const writes=[],members=[],ordinary=[],cancelled=[],queued=[],next=[],closed=[];
 const client={from(table){assert.equal(table,'detected_delays');const filters=[];let update=null;const q={
  select(){return q;},eq(key,value){filters.push([key,value]);return q;},update(value){update=value;return q;},
  async maybeSingle(){return{data:filters.every(([key,value])=>current[key]===value)?structuredClone(current):null,error:null};},
  async single(){if(options.race)current.passenger_confirmation_status='rejected';if(!filters.every(([key,value])=>current[key]===value))return{data:null,error:{code:'PGRST116',message:'No matching row'}};writes.push(structuredClone(update));current={...current,...update};return{data:structuredClone(current),error:null};},
 };return q;}};
 class ClockDate extends Date{constructor(...args){super(...(args.length?args:[now.getTime()]));}static now(){return now.getTime();}}
 const handler=vm.runInNewContext(source.slice(start,end)+'\nhandleDelayConfirmationResponse;',{
  supabaseAdmin:client,withTimeout:async value=>await value,Date:ClockDate,console:{error(){}},isCancelledService,CANCELLATION_COPY,
  checkCancellationResponse:args=>checkCancellationResponse({...args,now}),
  betaService:{confirmationState:decision,activeMember:async id=>{members.push(id);if(options.inactive)throw Object.assign(new Error('Beta membership is inactive.'),{status:403});}},
  findConfirmedDelayForGroup:async()=>options.competing?{id:OTHER}:null,
  normaliseExactServiceTime:value=>typeof value==='string'?value.slice(0,5):null,
  resolveDelayConfirmationNotification:async()=>0,
  closeSiblingCandidatesAfterConfirmation:async r=>{closed.push(r.id);return[];},
  ensureClaimForDetectedDelay:async r=>{ordinary.push(r.id);return{claim:{id:OTHER},automationJob:{id:OTHER}};},
  ensureCancelledAbandonedCompensationCase:async r=>{cancelled.push(r.id);if(routeFailures-->0)throw new Error('Synthetic route interruption');if(!queued.includes(r.id))queued.push(r.id);return{claim:{id:OTHER},route:{compensationRoute:'season_ticket_cancelled_journey'},automationJob:{id:OTHER}};},
  notifyNextDelayCandidateForGroup:async r=>{next.push(r);return{candidate:null,notification:null};},
 });
 async function send(response,extra={}){status=200;payload=null;const res={status(value){status=value;return res;},json(value){payload=value;return res;}};await handler({authUser:{id:options.owner||OWNER},body:{detected_delay_id:ID,response,...extra}},res);return{status,payload};}
 return{send,writes,members,ordinary,cancelled,queued,next,closed,current:()=>current};
}
await test('abandonment requires an explicit no-travel acknowledgement',async()=>{const f=await fixture();const r=await f.send('abandoned');assert.equal(r.status,400);assert.equal(f.writes.length,0);assert.equal(f.cancelled.length,0);});
await test('abandonment saves no invented minutes and uses only the cancellation route',async()=>{const f=await fixture();const r=await f.send('abandoned',{abandonment_acknowledged:true});assert.equal(r.status,200);assert.equal(f.current().journey_outcome,'abandoned');assert.equal(f.current().delay_minutes,null);assert.equal(f.ordinary.length,0);assert.equal(f.cancelled.length,1);assert.equal(f.queued.length,1);assert.equal(f.next.length,0);assert.equal(f.closed.length,1);});
await test('alternative travel is recorded without an abandoned or ordinary claim',async()=>{const f=await fixture();const r=await f.send('other_service');assert.equal(r.status,200);assert.equal(r.payload.response,'other_service');assert.equal(f.current().journey_outcome,'travelled');assert.equal(f.current().compensation_route,'manual_review');assert.equal(f.current().passenger_confirmation_status,'rejected');assert.equal(f.current().service_status,'cancelled');assert.equal(f.current().delay_minutes,null);assert.equal(f.ordinary.length+f.cancelled.length+f.queued.length,0);assert.equal(f.next.length,1);assert.equal(f.closed.length,0);});
await test('not my journey rejects the candidate without an abandonment assertion',async()=>{const f=await fixture();const r=await f.send('not_my_journey');assert.equal(r.status,200);assert.equal(f.current().journey_outcome,'not_travelled');assert.equal(f.current().compensation_route,null);assert.equal(f.cancelled.length+f.ordinary.length,0);assert.equal(f.next.length,1);});
for(const response of ['abandoned','other_service','not_my_journey']){
 await test(response+' is owner scoped before membership or changes',async()=>{const f=await fixture(row,{owner:OTHER});assert.equal((await f.send(response,{abandonment_acknowledged:true})).status,404);assert.equal(f.members.length+f.writes.length+f.queued.length,0);});
 await test(response+' refuses an inactive account',async()=>{const f=await fixture(row,{inactive:true});assert.equal((await f.send(response,{abandonment_acknowledged:true})).status,403);assert.equal(f.writes.length+f.queued.length,0);});
 await test(response+' refuses a service no longer cancelled',async()=>{const f=await fixture({...row,service_status:'delayed',delay_minutes:20});assert.equal((await f.send(response,{abandonment_acknowledged:true})).status,409);assert.equal(f.writes.length+f.queued.length,0);});
 for(const change of [{service_date:'2026-07-05'},{service_date:'2026-11-18'},{scheduled_departure_time:null},{operator:'Other'}])await test(response+' rechecks live eligibility '+JSON.stringify(change),async()=>{const f=await fixture({...row,...change});assert.equal((await f.send(response,{abandonment_acknowledged:true})).status,409);assert.equal(f.writes.length+f.queued.length,0);});
 await test(response+' cannot overwrite a concurrent response',async()=>{const f=await fixture(row,{race:true});assert.equal((await f.send(response,{abandonment_acknowledged:true})).status,409);assert.equal(f.writes.length+f.queued.length+f.cancelled.length+f.next.length,0);});
}
await test('a repeated alternative-travel response has no second write or notification',async()=>{const f=await fixture();await f.send('other_service');const r=await f.send('other_service');assert.equal(r.status,200);assert.equal(r.payload.already_saved,true);assert.equal(f.writes.length,1);assert.equal(f.next.length,1);});
await test('a repeated not-my-journey response has no second write',async()=>{const f=await fixture();await f.send('not_my_journey');assert.equal((await f.send('not_my_journey')).payload.already_saved,true);assert.equal(f.writes.length,1);});
await test('a conflicting correction cannot silently switch alternative travel to abandonment',async()=>{const f=await fixture();await f.send('other_service');assert.equal((await f.send('abandoned',{abandonment_acknowledged:true})).status,409);assert.equal(f.current().journey_outcome,'travelled');assert.equal(f.cancelled.length,0);});
await test('abandonment retry repairs interrupted case routing without a second answer write',async()=>{const f=await fixture(row,{routeFailures:1});assert.equal((await f.send('abandoned',{abandonment_acknowledged:true})).status,500);assert.equal(f.current().passenger_confirmation_status,'confirmed');assert.equal((await f.send('abandoned',{abandonment_acknowledged:true})).status,200);assert.equal(f.writes.length,1);assert.equal(f.queued.length,1);});
await test('an expired recorded abandonment is not newly routed on replay',async()=>{const f=await fixture({...row,service_date:'2026-07-05',passenger_confirmation_status:'confirmed',journey_outcome:'abandoned'});assert.equal((await f.send('abandoned',{abandonment_acknowledged:true})).payload.already_saved,true);assert.equal(f.cancelled.length+f.writes.length,0);});
await test('a confirmed competing service prevents a cancellation claim',async()=>{const f=await fixture(row,{competing:true});assert.equal((await f.send('abandoned',{abandonment_acknowledged:true})).payload.response,'not_applicable');assert.equal(f.cancelled.length,0);});
await test('the existing normal delayed-service path is preserved',async()=>{const f=await fixture({...row,service_status:'delayed',delay_minutes:18});assert.equal((await f.send('yes')).status,200);assert.equal(f.ordinary.length,1);assert.equal(f.cancelled.length,0);});
await test('legacy cancelled-journey yes keeps its existing explicit abandonment semantics',async()=>{const f=await fixture();assert.equal((await f.send('yes')).status,200);assert.equal(f.cancelled.length,1);assert.equal(f.ordinary.length,0);});
await test('unknown response values are rejected before data access',async()=>{const f=await fixture();assert.equal((await f.send('maybe')).status,400);assert.equal(f.members.length+f.writes.length,0);});
console.log('Cancellation confirmation policy/handler: '+passed+' checks passed. Synthetic account and database fixtures only.');
