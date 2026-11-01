import dotenv from 'dotenv';
dotenv.config();
const {supabaseAdmin}=await import('../src/lib/supabaseAdmin.js');
const now=new Date().toISOString();
const requests=[
 ['blocked_jobs',supabaseAdmin.from('automation_jobs').select('id,claim_id,job_type,status,created_at').eq('status','blocked').order('created_at',{ascending:false}).limit(50)],
 ['expired_processing_jobs',supabaseAdmin.from('automation_jobs').select('id,claim_id,job_type,status,lease_expires_at').eq('status','processing').lt('lease_expires_at',now).limit(50)],
 ['due_jobs',supabaseAdmin.from('automation_jobs').select('id,claim_id,job_type,status,run_after').in('status',['queued','retry']).lte('run_after',now).limit(100)],
 ['account_requests',supabaseAdmin.from('beta_account_requests').select('id,user_id,kind,status,created_at').in('status',['open','in_progress']).order('created_at',{ascending:true}).limit(50)],
 ['unverified_recorded_payments',supabaseAdmin.from('claims').select('id,payment_status,outcome').eq('outcome','paid').is('payment_verified_at',null).limit(100)],
 ['stalled_automation_runs',supabaseAdmin.from('beta_automation_runs').select('id,status,started_at').eq('status','running').lt('started_at',new Date(Date.now()-15*60000).toISOString()).limit(50)],
 ['schema',supabaseAdmin.rpc('beta_readiness_status')],
];
const results=await Promise.all(requests.map(async([name,q])=>{const {data,error}=await q;if(error)throw new Error(name+' could not be read; check that the beta migration is applied.');return[name,data];}));
console.log(JSON.stringify({checked_at:now,read_only:true,...Object.fromEntries(results)},null,2));
