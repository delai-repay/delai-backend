import assert from 'node:assert/strict';
import {cancellationCaseKind,claimLifecycle,verifiedMoneyTotals} from '../src/shared/betaPolicy.js';
import {safeClaim} from '../src/beta/betaService.js';

let passed=0;
function test(name,fn){try{fn();passed++;}catch(error){throw new Error(name,{cause:error});}}
const ID='33333333-3333-4333-8333-333333333333';
const august={id:ID,claim_type:'cancellation_compensation',status:'ready_to_submit',submission_status:'cancellation_form_draft_ready',submission_deadline_date:null,submitted_at:null,operator_reference:null,created_at:'2026-08-17T11:32:42.233Z',detected_delays:{service_date:'2026-08-17',delay_date:'2026-08-17',operator:'Greater Anglia',delay_minutes:null}};
const held='Greater Anglia may have received this claim. Check the operator receipt before another attempt.';
const newCase={...august,compensation_route:'season_ticket_cancelled_journey',journey_outcome:'abandoned',submission_status:'cancellation_adapter_ready',created_at:'2026-11-17T10:00:00Z'};
const refund={...august,claim_type:'cancellation_refund',compensation_route:'unused_ticket_refund',submission_status:'awaiting_retailer_refund_adapter'};

test('the observed August checkpoint is a cancellation review, not saved delay details',()=>assert.equal(claimLifecycle(august),'cancellation_review'));
test('the newly confirmed abandoned season-ticket journey has the same review state',()=>assert.equal(claimLifecycle(newCase),'cancellation_review'));
test('the retailer refund route stays separate',()=>assert.equal(claimLifecycle(refund),'retailer_refund_review'));
for(const status of ['awaiting_cancellation_adapter','cancellation_adapter_ready','cancellation_form_draft_ready','cancellation_executor_blocked'])test('older API checkpoint is recognised without new metadata: '+status,()=>assert.equal(claimLifecycle({status:'ready_to_submit',submission_status:status}),'cancellation_review'));
for(const [claim,kind] of [[{claim_type:'cancellation_compensation'},'compensation'],[{compensation_route:'season_ticket_cancelled_journey'},'compensation'],[{claim_type:'cancellation_refund'},'refund'],[{compensation_route:'unused_ticket_refund'},'refund'],[{submission_status:'awaiting_retailer_refund_adapter'},'refund'],[{claim_type:'delay_compensation'},null]])test('route classification '+JSON.stringify(claim),()=>assert.equal(cancellationCaseKind(claim),kind));
for(const day of [null,'2026-08-17','2026-11-12','invalid'])test('a service date never invents a cancellation deadline: '+day,()=>{const input={...august,detected_delays:{service_date:day},submission_deadline_date:null};const before=structuredClone(input);const output=safeClaim(input);assert.equal(output.lifecycle,'cancellation_review');assert.equal(output.submission_deadline_date,null);assert.deepEqual(input,before);});
const priority=[
 [{submission_error:held},'submission_uncertain'],
 [{receipt_status:'uncertain'},'submission_uncertain'],
 [{submission_source:'greater_anglia_playwright_human_verification_required'},'operator_human_verification_required'],
 [{submission_status:'processing'},'processing'],
 [{submission_status:'approved_for_submission'},'approval_pending'],
 [{submission_status:'awaiting_information'},'needs_details'],
 [{submission_status:'claim_deadline_expired'},'deadline_expired'],
 [{decision_status:'rejected'},'rejected'],
 [{decision_status:'needs_follow_up'},'needs_follow_up'],
 [{decision_status:'approved'},'payment_pending'],
 [{compensation_payment_status:'returned'},'needs_follow_up'],
 [{compensation_payment_status:'pending'},'payment_pending'],
 [{outcome:'paid',compensation_amount:6},'payment_unverified'],
 [{status:'submitted',operator_reference:'SYNTHETIC-GA-1'},'submitted'],
 [{submission_status:'submitted',operator_reference:'SYNTHETIC-GA-1'},'submitted'],
 [{status:'submitted'},'submission_uncertain'],
 [{submitted_at:'2026-11-17T10:00:00Z'},'submission_uncertain'],
 [{operator_reference:'SYNTHETIC-GA-1'},'submission_uncertain'],
 [{outcome:'paid',compensation_payment_status:'paid',payment_evidence_id:ID,payment_verified_at:'2026-11-17T10:00:00Z',compensation_amount:6},'paid'],
];
for(const [patch,state] of priority)test('existing evidence/hold takes priority: '+state+' '+JSON.stringify(patch),()=>assert.equal(claimLifecycle({...august,...patch}),state));
test('an uncertain receipt wins even over a payment field',()=>assert.equal(claimLifecycle({...august,...priority.at(-1)[0],receipt_status:'uncertain'}),'submission_uncertain'));
test('the sanitized API exposes the cancellation route and outcome',()=>{const result=safeClaim(newCase);assert.equal(result.claim_type,'cancellation_compensation');assert.equal(result.compensation_route,'season_ticket_cancelled_journey');assert.equal(result.journey_outcome,'abandoned');assert.equal(claimLifecycle(result),result.lifecycle);});
test('uncertainty survives the API serialization boundary',()=>{const result=JSON.parse(JSON.stringify(safeClaim({...august,receipt_status:'uncertain'})));assert.equal(result.receipt_status,'uncertain');assert.equal(claimLifecycle(result),'submission_uncertain');});
test('raw diagnostics and arbitrary receipt values remain private',()=>{const result=safeClaim({...newCase,submission_error:'PRIVATE DIAGNOSTIC',receipt_status:'PRIVATE DIAGNOSTIC',bank_account:'PRIVATE DIAGNOSTIC',debug_payload:{secret:'PRIVATE DIAGNOSTIC'}});assert(!JSON.stringify(result).includes('PRIVATE DIAGNOSTIC'));});
test('the existing held final-action message is retained exactly',()=>{const result=safeClaim({...august,submission_error:held});assert.equal(result.submission_error,held);assert.equal(result.lifecycle,'submission_uncertain');});
test('the original claim status and checkpoint are not rewritten',()=>{const result=safeClaim(august);assert.equal(result.status,'ready_to_submit');assert.equal(result.submission_status,'cancellation_form_draft_ready');assert.equal(result.submitted_at,null);assert.equal(result.operator_reference,null);});
test('a recorded deadline is retained without evaluating a new rule',()=>assert.equal(safeClaim({...august,submission_deadline_date:'2026-09-14'}).submission_deadline_date,'2026-09-14'));
test('ordinary ready-to-submit behaviour is preserved',()=>assert.equal(claimLifecycle({status:'ready_to_submit',submission_status:'not_started'}),'details_saved'));
test('ordinary expired behaviour is preserved',()=>assert.equal(claimLifecycle({status:'ready_to_submit',submission_status:'claim_deadline_expired'}),'deadline_expired'));
test('ordinary safety-locked review behaviour is preserved',()=>assert.equal(claimLifecycle({status:'ready_to_submit',submission_status:'awaiting_operator_integration',submission_source:'greater_anglia_playwright_executor_safety_locked'}),'review_ready'));
test('cancellation review creates no money received',()=>assert.deepEqual(verifiedMoneyTotals([august,newCase,refund]),{compensationPence:0,feePence:0,retainedPence:0}));
console.log('Cancellation status/API checks: '+passed+' passed. Synthetic data only; no database, approval, job, operator or payment action.');
