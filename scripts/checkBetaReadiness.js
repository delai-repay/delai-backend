import dotenv from 'dotenv';
dotenv.config();
const {supabaseAdmin}=await import('../src/lib/supabaseAdmin.js');
const names=['GREATER_ANGLIA_FINAL_SUBMIT_ENABLED','PAYMENTS_FEE_COLLECTION_ENABLED','PAYMENTS_LIVE_COLLECTION_ENABLED','ALLOW_SIMULATED_OPERATOR_SUBMISSION'];
const switches=Object.fromEntries(names.map(k=>[k,String(process.env[k]||'false').toLowerCase()==='true']));
const {data,error}=await supabaseAdmin.rpc('beta_readiness_status');
console.log(JSON.stringify({read_only:true,switches,schema:error?{ready:false,note:'Apply the beta migration and rerun this check.'}:data},null,2));
if(error||Object.values(switches).some(Boolean)||!data?.ready)process.exitCode=1;
