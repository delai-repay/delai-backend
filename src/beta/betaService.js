import express from "express";
import { getPassengerClaimHandoff, isPassengerClaimHandoffMode } from './passengerClaimHandoff.js'; // delai-passenger-handoff-v1
import { createHash, randomUUID } from 'node:crypto';
import { AUTHORITY_VERSION,BETA_POLICY_VERSION,UUID,buildAccountReadiness,clean,operatorKey,validateTicketInput,station,claimLifecycle,verifiedMoneyTotals } from '../shared/betaPolicy.js';
import { getConnectorCapabilities } from '../operators/connectorCapabilities.js';
import { authenticateOperatorEvent,parseOperatorEvent } from '../claims/claimEvidence.js';
import { journeyConfirmationState } from './journeyConfirmationPolicy.js';

export const AUTHORITY_ACKNOWLEDGEMENT = 'I authorise Delai to prepare eligible claims for journeys I actually travel, and to submit them only through an available approved route within my chosen permission. I understand the 10% success fee after verified compensation and can withdraw future claim permission.';
const PUBLIC_CLAIM_FIELDS = ['id','detected_delay_id','claim_type','compensation_route','journey_outcome','status','submission_status','submission_source','submitted_at','operator_reference','outcome','outcome_updated_at','payment_status','decision_status','compensation_payment_status','payment_verified_at','payment_evidence_id','compensation_amount','delai_fee_amount','user_payout_amount','submission_deadline_date','created_at'];
const uncertainReasons = [
 'Greater Anglia may have received this claim. Check the operator receipt before another attempt.',
 'Greater Anglia submission may have completed, but no operator reference number could be detected. Manual review is required.',
];
export function safeClaim(claim) {
 const result=Object.fromEntries(PUBLIC_CLAIM_FIELDS.map(k=>[k,claim[k]??null]));
 if(uncertainReasons.includes(claim.submission_error))result.submission_error=claim.submission_error;
 if(claim.receipt_status==='uncertain')result.receipt_status='uncertain';
 result.lifecycle=claimLifecycle(claim);
 const d=claim.detected_delays;
 if(d)result.detected_delays={id:d.id,origin_station:d.origin_station,destination_station:d.destination_station,delay_date:d.delay_date||d.service_date,service_date:d.service_date,scheduled_departure_time:d.scheduled_departure_time,delay_minutes:d.delay_minutes,operator:d.operator};
 return result;
}
export function scopeFor(ticket,commute) {
 const fields={ticketId:ticket?.id||null,operator:operatorKey(ticket?.operator),type:ticket?.ticket_type||null,cost:ticket?.ticket_cost??ticket?.cost??ticket?.purchase_price??null,
  validFrom:ticket?.valid_from||ticket?.ticket_start_date||null,validUntil:ticket?.valid_until||ticket?.ticket_end_date||null,
  origin:ticket?.origin_crs||ticket?.origin_station||null,destination:ticket?.destination_crs||ticket?.destination_station||null,
  smartcard:ticket?.smartcard_number||null,booking:ticket?.ticket_reference||null,
  commuteOrigin:commute?.origin_station||null,commuteDestination:commute?.destination_station||null,days:[...(commute?.travel_days||[])].sort(),
  outbound:commute?.outbound_time||null,return:commute?.return_time||null};
 const hash=createHash('sha256').update(JSON.stringify(fields)).digest('hex');
 // The persisted/displayed scope never includes a full smartcard/reference.
 return {hash,scope:{ticketId:fields.ticketId,operator:fields.operator,type:fields.type,cost:fields.cost,validFrom:fields.validFrom,validUntil:fields.validUntil,origin:fields.origin,destination:fields.destination,days:fields.days,outbound:fields.outbound,return:fields.return}};
}
export function pendingJourneyCandidates(rows) {
 const key=d=>[d.commute_id,d.service_date,d.direction].join('|');
 const confirmed=new Set(rows.filter(d=>d.passenger_confirmation_status==='confirmed').map(key));
 const seen=new Set();
 return rows.filter(d=>d.passenger_confirmation_status==='pending'&&!confirmed.has(key(d))).sort((a,b)=>(a.candidate_rank??999)-(b.candidate_rank??999)).filter(d=>{const k=key(d);if(seen.has(k))return false;seen.add(k);return true;});
}
function betaError(message,status=400){const e=new Error(message);e.status=status;return e;}
export function createBetaService({supabase,getPaymentProfileSummary=async()=>null,getAllOperators=()=>[],queueAutomationJob=async()=>{},env=process.env,now=()=>new Date()}) {
 function confirmationState(row,options={}) { return journeyConfirmationState(row,{...options,now:now()}); }
 async function one(table,userId,key='user_id') {
  const {data,error}=await supabase.from(table).select('*').eq(key,userId).maybeSingle();
  if(error)throw betaError('The beta data update is required or this information is temporarily unavailable.',503);
  return data;
 }
 async function ownClaim(userId,id) {
  if(!UUID.test(id||''))throw betaError('Invalid claim ID.');
  const {data,error}=await supabase.from('claims').select('*,detected_delays(*)').eq('id',id).eq('user_id',userId).maybeSingle();
  if(error)throw betaError('The claim could not be loaded.',503);
  if(!data)throw betaError('Claim not found.',404);
  return data;
 }
 async function activeMember(userId) {
  const m=await one('beta_members',userId);
  if(m?.status!=='active')throw betaError('This account is not currently enabled for the private beta.',403);
  const {data,error}=await supabase.from('beta_account_requests').select('id').eq('user_id',userId).eq('kind','deletion').in('status',['open','in_progress']).limit(1);
  if(error)throw betaError('Account permissions could not be checked.',503);
  if(data?.length)throw betaError('Automation is paused while your deletion request is handled.',403);
  return m;
 }
 async function currentScope(userId) {
  const [ticket,commute]=await Promise.all([one('season_tickets',userId),one('commutes',userId)]);
  return {ticket,commute,...scopeFor(ticket,commute)};
 }
 async function assertExecution(claim,job=null) {
  if(claimLifecycle(claim)==='submission_uncertain'||claim.status==='submitted')throw betaError('Reconcile the existing operator receipt before another submission.',409);
  await activeMember(claim.user_id);
  const [a,s]=await Promise.all([one('beta_authorities',claim.user_id),currentScope(claim.user_id)]);
  if(a?.status!=='active'||a.version!==AUTHORITY_VERSION||a.scope_hash!==s.hash)throw betaError('Your claim permission needs to be reviewed after a change to your journey or ticket.',409);
  if(job && (job.claim_id!==claim.id || job.user_id!==claim.user_id))throw betaError('The automation job does not match this claim.',403);
  return true;
 }
 async function eligibleMonitoringCommutes(rows=null) {
  if(rows===null){const result=await supabase.from('commutes').select('*');if(result.error)throw betaError('Monitoring could not be loaded.',503);rows=result.data||[];}
  const [members,authorities,tickets,requests]=await Promise.all([
   supabase.from('beta_members').select('user_id,status'),supabase.from('beta_authorities').select('*'),
   supabase.from('season_tickets').select('*'),supabase.from('beta_account_requests').select('user_id,kind,status').eq('kind','deletion').in('status',['open','in_progress']),
  ]);
  if([members,authorities,tickets,requests].some(r=>r.error))throw betaError('Monitoring permissions could not be checked.',503);
  const active=new Set((members.data||[]).filter(m=>m.status==='active').map(m=>m.user_id));
  const deleting=new Set((requests.data||[]).map(r=>r.user_id));
  return rows.filter(c=>{
   const ticket=(tickets.data||[]).find(t=>t.user_id===c.user_id),a=(authorities.data||[]).find(a=>a.user_id===c.user_id);
   return !c.monitoring_paused&&active.has(c.user_id)&&!deleting.has(c.user_id)&&validateTicketInput(ticket||{},{now:now()}).valid&&
    a?.status==='active'&&a.version===AUTHORITY_VERSION&&a.scope_hash===scopeFor(ticket,c).hash;
  });
 }
 async function overview(userId) {
  const [profile,ticket,commute,authority,member,monitoring,payment,claimResult,delayResult,confirmedResult] = await Promise.all([
   one('profiles',userId,'id'),one('season_tickets',userId),one('commutes',userId),one('beta_authorities',userId),one('beta_members',userId),one('beta_monitoring_health',userId),
   getPaymentProfileSummary(userId),supabase.from('claims').select('*,detected_delays(*)').eq('user_id',userId).order('created_at',{ascending:false}).limit(100),
   supabase.from('detected_delays').select('id,origin_station,destination_station,operator,delay_date,service_date,scheduled_departure_time,delay_minutes,passenger_confirmation_status,status,commute_id,direction,candidate_rank,service_status').eq('user_id',userId).eq('passenger_confirmation_status','pending').order('created_at',{ascending:false}).limit(20),
   supabase.from('detected_delays').select('commute_id,service_date,direction,passenger_confirmation_status').eq('user_id',userId).eq('passenger_confirmation_status','confirmed').limit(1000),
  ]);
  if(claimResult.error||delayResult.error||confirmedResult.error)throw betaError('Your claims or journeys could not be refreshed. Please try again.',503);
  const key=operatorKey(ticket?.operator||commute?.operator||'greater_anglia');
  const capability=getConnectorCapabilities(key), scope=scopeFor(ticket,commute);
  const checkedAuthority=authority && authority.scope_hash===scope.hash ? authority : authority?{...authority,status:'scope_changed'}:null;
  return {version:BETA_POLICY_VERSION,checked_at:now().toISOString(),profile,ticket,commute,authority:checkedAuthority,member,payment,
   capability,readiness:buildAccountReadiness({profile,ticket,commute,authority:checkedAuthority,capability,monitoring,payment,member,now:now()}),
   claims:(claimResult.data||[]).map(safeClaim),delays:pendingJourneyCandidates([...(delayResult.data||[]),...(confirmedResult.data||[])]).map(row=>({...row,confirmation:confirmationState(row)})),totals:verifiedMoneyTotals(claimResult.data||[]),
   authority_acknowledgement:AUTHORITY_ACKNOWLEDGEMENT};
 }
 async function saveProfile(userId,input) {
  await activeMember(userId);
  const required=['title','full_name','email','address_line_1','town_city','postcode','country'];
  if(required.some(k=>typeof input[k]!=='string'||!input[k].trim()||input[k].length>200)||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email))throw betaError('Complete your passenger details, email and address.');
  if(!['Mr','Mrs','Ms','Miss','Mx','Dr','Prof','Sir','Dame','Rev'].includes(input.title))throw betaError('Choose a supported title.');
  const payload=Object.fromEntries(required.map(k=>[k,input[k].trim()]));
  Object.assign(payload,{id:userId,user_id:userId,salutation:payload.title,email:payload.email.toLowerCase(),address_line_2:clean(input.address_line_2).slice(0,200),mobile:clean(input.mobile).slice(0,40),phone:clean(input.mobile).slice(0,40),city:payload.town_city,postal_code:payload.postcode.toUpperCase(),postcode:payload.postcode.toUpperCase(),updated_at:now().toISOString()});
  const {data,error}=await supabase.from('profiles').upsert(payload,{onConflict:'id'}).select('*').single();
  if(error)throw betaError('Your passenger details could not be saved.',503);return data;
 }
 async function notifications(userId) {
  const [legacy,trusted]=await Promise.all([
   supabase.from('notifications').select('id,claim_id,detected_delay_id,type,title,message,read,created_at').eq('user_id',userId).order('created_at',{ascending:false}).limit(100),
   supabase.from('beta_notifications').select('id,claim_id,type,title,message,read,created_at').eq('user_id',userId).order('created_at',{ascending:false}).limit(100),
  ]);
  if(legacy.error||trusted.error)throw betaError('Your updates could not be refreshed.',503);
  return [...(legacy.data||[]).map(n=>({...n,verified_event:false})),...(trusted.data||[]).map(n=>({...n,verified_event:true}))].sort((a,b)=>Date.parse(b.created_at)-Date.parse(a.created_at)).slice(0,100);
 }
 async function markNotification(userId,id) {
  if(!UUID.test(id||''))throw betaError('Invalid update ID.');
  for(const table of ['beta_notifications','notifications']){
   const {data,error}=await supabase.from(table).update({read:true}).eq('id',id).eq('user_id',userId).select('id').maybeSingle();
   if(error)throw betaError('The update could not be marked read.',503);if(data)return {success:true};
  }
  throw betaError('Update not found.',404);
 }
 async function claimDetail(userId,id) {
  const claim=await ownClaim(userId,id);
  const [events,reports,attempts]=await Promise.all([
   supabase.from('claim_operator_events').select('id,event_type,amount_pence,currency,occurred_at,applied').eq('claim_id',id).eq('user_id',userId).eq('applied',true).order('occurred_at',{ascending:false}).limit(30),
   supabase.from('beta_customer_reports').select('id,kind,content,created_at').eq('claim_id',id).eq('user_id',userId).order('created_at',{ascending:false}).limit(20),
   supabase.from('operator_submission_attempts').select('id,started_at,screenshots').eq('claim_id',id).eq('user_id',userId).order('started_at',{ascending:false}).limit(5),
  ]);
  if(events.error||reports.error||attempts.error)throw betaError('Your claim history could not be refreshed.',503);
  const passengerHandoff=await getPassengerClaimHandoff({supabase,env,claim,userId,history:[events.data,reports.data,attempts.data],activeMember,now:now()});
  return {...(isPassengerClaimHandoffMode(env,claim)?{passenger_handoff_mode:true}:{}),...(passengerHandoff?{passenger_handoff:passengerHandoff}:{}),claim:safeClaim(claim),events:events.data||[],reports:reports.data||[],attempts:(attempts.data||[]).map(a=>({id:a.id,started_at:a.started_at,evidence:(a.screenshots||[]).map((shot,index)=>({index,available:shot.storage?.bucket==='operator-evidence',label:/final|confirmation/.test(shot.name)?'Review screenshot':/error/.test(shot.name)?'Attempt screenshot':'Preparation screenshot'}))}))};
 }
 async function saveTicket(userId,input) {
  await activeMember(userId);
  const checked=validateTicketInput(input,{now:now(),allowExpired:true});
  if(!checked.valid)throw betaError(checked.errors.join(' '));
  if(!getConnectorCapabilities('greater_anglia').supportedTicketTypes.includes(checked.value.ticket_type))throw betaError('The current live-preparation pilot supports annual season tickets. Join the waiting list for other ticket types.');
  const {data,error}=await supabase.from('season_tickets').upsert({user_id:userId,...checked.value},{onConflict:'user_id'}).select('*').single();
  if(error)throw betaError('Your ticket could not be saved.',503);
  return data;
 }
 async function saveCommute(userId,input) {
  await activeMember(userId);
  const from=station(input.origin_station),to=station(input.destination_station);
  const days=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday'];
  const validWindow=v=>typeof v==='string'&&/^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(v)&&v.slice(0,5)<v.slice(6);
  if(!from||!to||from.crs===to.crs||!Array.isArray(input.travel_days)||!input.travel_days.length||input.travel_days.some(d=>!days.includes(d))||!validWindow(input.outbound_time)||!validWindow(input.return_time))throw betaError('Check your journey, travel days and time windows.');
  const {data,error}=await supabase.from('commutes').upsert({user_id:userId,operator:'Greater Anglia',origin_station:from.name,destination_station:to.name,origin_crs:from.crs,destination_crs:to.crs,
   travel_days:[...new Set(input.travel_days)],outbound_time:input.outbound_time,return_time:input.return_time,monitoring_paused:input.monitoring_paused===true,updated_at:now().toISOString()},{onConflict:'user_id'}).select('*').single();
  if(error)throw betaError('Your journey could not be saved.',503);return data;
 }
 async function setAuthority(userId,input) {
  await activeMember(userId);
  if(input.accepted!==true||input.version!==AUTHORITY_VERSION||input.acknowledgement!==AUTHORITY_ACKNOWLEDGEMENT||!['prepare_only','automatic_when_supported'].includes(input.mode))throw betaError('Read and explicitly accept the current claim permission.');
  const s=await currentScope(userId);
  if(!validateTicketInput(s.ticket||{},{now:now(),allowExpired:true}).valid||!s.commute)throw betaError('Save a valid ticket and journey before granting permission.');
  const {data,error}=await supabase.from('beta_authorities').upsert({user_id:userId,status:'active',mode:input.mode,version:AUTHORITY_VERSION,scope_hash:s.hash,scope:s.scope,accepted_at:now().toISOString(),revoked_at:null,updated_at:now().toISOString()},{onConflict:'user_id'}).select('*').single();
  if(error)throw betaError('Your claim permission could not be saved.',503);return data;
 }
 async function revokeAuthority(userId) {
  const {error}=await supabase.from('beta_authorities').update({status:'revoked',revoked_at:now().toISOString(),updated_at:now().toISOString()}).eq('user_id',userId);
  if(error)throw betaError('Your permission could not be withdrawn. Please try again.',503);
  // Do not rewrite claims, consumed approvals or blocked jobs. Execution checks
  // observe the revocation before an external Submit action.
  return {status:'revoked'};
 }
 async function requestAccountAction(userId,{kind,message=''}) {
  if(!['support','deletion'].includes(kind)||typeof message!=='string'||message.length>2000)throw betaError('Check your request.');
  if(kind==='deletion') {
   await revokeAuthority(userId);
   const paused=await supabase.from('commutes').update({monitoring_paused:true}).eq('user_id',userId);
   if(paused.error)throw betaError('Your permission is withdrawn, but monitoring pause could not be confirmed. Please try the deletion request again.',503);
  }
  const {data,error}=await supabase.from('beta_account_requests').insert({user_id:userId,kind,message:clean(message)}).select('id,kind,status,created_at').single();
  if(error?.code==='23505'&&kind==='deletion')return {kind,status:'open',already_requested:true};
  if(error)throw betaError('Your request could not be recorded. Please try again.',503);return data;
 }
 async function exportAccount(userId) {
  const data=await overview(userId);
  const requests=await supabase.from('beta_account_requests').select('id,kind,message,status,created_at').eq('user_id',userId);
  if(requests.error)throw betaError('Your account export could not be created.',503);
  return {exported_at:now().toISOString(),profile:data.profile,ticket:data.ticket,journey:data.commute,authority:data.authority,claims:data.claims,requests:requests.data||[],
   payment_summary:data.payment,note:'This export excludes encrypted bank details, authentication secrets and private operator diagnostics.'};
 }
 async function waitlist(input) {
  if(input.website) return {accepted:true}; // Empty honeypot, no disclosure.
  if(typeof input.email!=='string'||input.email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(input.email)||typeof input.operator!=='string'||input.operator.length<2||input.operator.length>100||input.privacy_accepted!==true)throw betaError('Enter your email, operator and privacy acknowledgement.');
  const {error}=await supabase.from('beta_waitlist').upsert({email:input.email.trim().toLowerCase(),operator:input.operator.trim(),name:typeof input.name==='string'?input.name.trim().slice(0,100):null,privacy_version:BETA_POLICY_VERSION},{onConflict:'email',ignoreDuplicates:true});
  if(error)throw betaError('Your interest could not be saved. Please try again later.',503);
  return {accepted:true};
 }
 async function recordMonitoring(body) {
  const {data,error}=await supabase.from('commutes').select('*');
  if(error)return;
  const eligible=new Set((await eligibleMonitoringCommutes(data||[])).map(c=>c.id));
  const day=now().toLocaleDateString('en-GB',{timeZone:'Europe/London',weekday:'long'});
  const success=body.ok===true&&['connected','exact_service_model_active'].includes(body.provider_status);
  const rows=(data||[]).map(c=>({user_id:c.user_id,status:!eligible.has(c.id)?'paused':!c.travel_days?.includes(day)?'not_scheduled':success&&!(body.skipped_commutes||[]).some(x=>x.commute_id===c.id)?'connected':'error',last_checked_at:now().toISOString(),...(success&&eligible.has(c.id)&&c.travel_days?.includes(day)&&!(body.skipped_commutes||[]).some(x=>x.commute_id===c.id)?{last_success_at:now().toISOString()}: {})}));
  for(const row of rows)await supabase.from('beta_monitoring_health').upsert(row,{onConflict:'user_id'});
 }
 async function ownerEvidence(userId,attemptId,index) {
  if(!UUID.test(attemptId||'')||!Number.isInteger(index)||index<0||index>50)throw betaError('Invalid evidence request.');
  const {data,error}=await supabase.from('operator_submission_attempts').select('id,user_id,claim_id,screenshots').eq('id',attemptId).eq('user_id',userId).maybeSingle();
  if(error||!data)throw betaError('Evidence not found.',404);
  const shot=data.screenshots?.[index];
  if(!shot?.storage?.objectPath||shot.storage.bucket!=='operator-evidence')throw betaError('This older screenshot is not available in durable storage.',404);
  if(!shot.storage.objectPath.startsWith(data.claim_id+'/'))throw betaError('Invalid evidence scope.',403);
  const signed=await supabase.storage.from('operator-evidence').createSignedUrl(shot.storage.objectPath,60,{download:true});
  if(signed.error)throw betaError('Evidence is temporarily unavailable.',503);return {url:signed.data.signedUrl,expires_in:60};
 }
 async function recordReport(userId,claimId,kind,content) {
  const claim=await ownClaim(userId,claimId);
  if(!['receipt','outcome','payment','correspondence'].includes(kind)||typeof content!=='string'||!content.trim()||content.length>5000)throw betaError('Check the reported information.');
  const {data,error}=await supabase.from('beta_customer_reports').insert({user_id:userId,claim_id:claimId,kind,content:content.trim()}).select('id,kind,created_at').single();
  if(error)throw betaError('Your report could not be saved.',503);
  return {success:true,reported:true,verified:false,report:data,claim:safeClaim(claim),message:'Your report is saved for verification. No submission, payment or fee status was changed.'};
 }
 async function recordSubmitIntent(claim,job,runId) {
  await assertExecution(claim,job);
  if(!job?.id||!UUID.test(claim.id)||!/^[a-z0-9-]{1,110}$/i.test(runId||''))throw betaError('Invalid submission intent.');
  const {error}=await supabase.from('beta_submission_intents').insert({claim_id:claim.id,user_id:claim.user_id,job_id:job.id,run_id:runId});
  if(error)throw betaError('This claim has a prior or uncertain submission reservation. Reconcile it before another attempt.',409);
 }
 async function uploadTicketProof(userId,bytes,mimeType) {
  await activeMember(userId);
  if(!Buffer.isBuffer(bytes)||bytes.length===0||bytes.length>5242880)throw betaError('Choose a PNG, JPEG or PDF up to 5 MB.');
  const isPng=bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const isJpeg=bytes[0]===255&&bytes[1]===216&&bytes[2]===255;
  const isPdf=bytes.subarray(0,5).toString()==='%PDF-';
  const type=isPng?'image/png':isJpeg?'image/jpeg':isPdf?'application/pdf':null;
  if(!type||type!==mimeType)throw betaError('The file content does not match an allowed image or PDF.');
  const path=userId+'/'+randomUUID()+(isPng?'.png':isJpeg?'.jpg':'.pdf');
  const upload=await supabase.storage.from('ticket-evidence').upload(path,bytes,{contentType:type,cacheControl:'0',upsert:false});
  if(upload.error)throw betaError('The private file could not be uploaded.',503);
  const {data,error}=await supabase.from('beta_ticket_evidence').insert({user_id:userId,object_path:path,mime_type:type,byte_length:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}).select('id,mime_type,byte_length,created_at').single();
  if(error){await supabase.storage.from('ticket-evidence').remove([path]);throw betaError('The private file could not be recorded.',503);}
  return data;
 }
 async function receiveOperatorEvent(req) {
  let secrets;try{secrets=JSON.parse(env.OPERATOR_EVENT_SECRETS_JSON||'{}');}catch{throw betaError('Operator event intake is not configured.',503);}
  const source=String(req.headers['x-operator-source']||'');
  if(!authenticateOperatorEvent({rawBody:req.rawBody,signature:req.headers['x-operator-signature'],sourceKey:source,secrets,timestamp:req.headers['x-operator-timestamp'],now:now().getTime()}))throw betaError('Operator event authentication failed.',401);
  const event=parseOperatorEvent(req.body,source,now());
  const {data:claim,error}=await supabase.from('claims').select('id,user_id,detected_delays(operator)').eq('id',event.claim_id).maybeSingle();
  if(error||!claim)throw betaError('Claim not found.',404);
  if(operatorKey(claim.detected_delays?.operator)!==event.operator_key)throw betaError('The operator does not match this claim.',409);
  // The source must explicitly be provisioned for this operator by the owner.
  let coverage;try{coverage=JSON.parse(env.OPERATOR_EVENT_COVERAGE_JSON||'{}');}catch{throw betaError('Operator coverage is not configured.',503);}
  if(!Array.isArray(coverage[source])||!coverage[source].includes(event.operator_key))throw betaError('This source is not configured for this operator.',403);
  const {data,error:writeError}=await supabase.rpc('beta_record_operator_event',{p_event:event});
  if(writeError)throw betaError('The event could not be reconciled. Review its reference and event identity.',409);
  const notification=await supabase.rpc('beta_publish_event_notification',{p_event_id:data.id});
  if(notification.error)throw betaError('The event was recorded but its notification needs another delivery attempt.',503);
  await queueAutomationJob({userId:claim.user_id,claimId:claim.id,jobType:event.event_type==='paid'?'claim_check_payment':'claim_check_outcome'});
  return data;
 }
 return {one,ownClaim,activeMember,currentScope,assertExecution,eligibleMonitoringCommutes,confirmationState,overview,saveProfile,notifications,markNotification,claimDetail,saveTicket,saveCommute,setAuthority,revokeAuthority,requestAccountAction,exportAccount,waitlist,recordMonitoring,ownerEvidence,receiveOperatorEvent,recordReport,recordSubmitIntent,uploadTicketProof};
}
export function installBetaRoutes(app,{service,requireAuthenticatedUser,requireAutomationSecret,rateLimit,earlyLimit,getAllOperators=()=>[]}) {
 const wrap=fn=>async(req,res)=>{try {res.setHeader('Cache-Control','no-store');await fn(req,res);}catch(e){res.status(e.status||503).json({success:false,error:e.status?e.message:'This service is temporarily unavailable. Please try again.'});}};
 const auth=[requireAuthenticatedUser,rateLimit];
 if(requireAutomationSecret)app.use(['/monitor-commutes','/detect-delays'],requireAutomationSecret,async(_req,res,next)=>{
  try{res.locals.betaCommuteIds=new Set((await service.eligibleMonitoringCommutes()).map(c=>c.id));next();}
  catch{res.status(503).json({ok:false,error:'Monitoring permissions could not be checked.'});}
 });
 app.use('/monitor-commutes',(req,res,next)=>{
  const originalJson=res.json.bind(res);
  res.json=body=>{void service.recordMonitoring(body).catch(()=>{});return originalJson(body);};next();
 });
 app.get('/beta/config',wrap(async(_req,res)=>res.json({version:BETA_POLICY_VERSION,authority_version:AUTHORITY_VERSION,authority_acknowledgement:AUTHORITY_ACKNOWLEDGEMENT,
  operators:getAllOperators().map(o=>({key:o.key,name:o.displayName,capabilities:getConnectorCapabilities(o.key)})),support_mode:'in_app',beta_scope:'Greater Anglia annual season tickets: London Liverpool Street and Hatfield Peverel. Submission is paused; operator integration access is being arranged.'})));
 app.post('/beta/waitlist',earlyLimit,wrap(async(req,res)=>res.status(202).json(await service.waitlist(req.body))));
 app.get('/beta/notifications',...auth,wrap(async(req,res)=>res.json({notifications:await service.notifications(req.authUser.id)})));
 app.post('/beta/notifications/read',...auth,wrap(async(req,res)=>res.json(await service.markNotification(req.authUser.id,req.body.id))));
 app.get('/beta/overview',...auth,wrap(async(req,res)=>res.json(await service.overview(req.authUser.id))));
 app.post('/beta/profile',...auth,wrap(async(req,res)=>res.json({success:true,profile:await service.saveProfile(req.authUser.id,req.body)})));
 app.post('/beta/ticket',...auth,wrap(async(req,res)=>res.json({success:true,ticket:await service.saveTicket(req.authUser.id,req.body)})));
 app.post('/beta/journey',...auth,wrap(async(req,res)=>res.json({success:true,journey:await service.saveCommute(req.authUser.id,req.body)})));
 app.post('/beta/authority',...auth,wrap(async(req,res)=>res.json({success:true,authority:await service.setAuthority(req.authUser.id,req.body)})));
 app.post('/beta/authority/revoke',...auth,wrap(async(req,res)=>res.json(await service.revokeAuthority(req.authUser.id))));
 app.post('/beta/account-request',...auth,wrap(async(req,res)=>res.status(202).json(await service.requestAccountAction(req.authUser.id,req.body))));
 app.get('/beta/account-export',...auth,wrap(async(req,res)=>res.json(await service.exportAccount(req.authUser.id))));
 app.get('/beta/claims/:id',...auth,wrap(async(req,res)=>res.json(await service.claimDetail(req.authUser.id,req.params.id))));
 app.get('/beta/evidence/:attemptId/:index',...auth,wrap(async(req,res)=>res.json(await service.ownerEvidence(req.authUser.id,req.params.attemptId,Number(req.params.index)))));
 app.post('/beta/report',...auth,wrap(async(req,res)=>res.status(202).json(await service.recordReport(req.authUser.id,req.body.claim_id,req.body.kind,req.body.content))));
 app.post('/beta/ticket-proof',...auth,express.raw({type:'application/octet-stream',limit:'5mb'}),wrap(async(req,res)=>res.status(201).json({success:true,file:await service.uploadTicketProof(req.authUser.id,req.body,req.headers['x-file-type'])})));
 app.post('/integrations/operator-events',rateLimit,wrap(async(req,res)=>res.json({success:true,event:await service.receiveOperatorEvent(req)})));
}

