import dotenv from 'dotenv';
dotenv.config();
const base=String(process.env.BACKEND_URL||'https://delai-backend.onrender.com').replace(/\/$/,'');
const secret=process.env.CRON_SECRET;
if(!secret)throw new Error('CRON_SECRET is required.');
async function call(path,body){const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),45000);try{
 const response=await fetch(base+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','x-cron-secret':secret},body:body===undefined?undefined:JSON.stringify(body),signal:controller.signal});
 const data=await response.json();if(!response.ok||data.success===false||data.ok===false)throw new Error(path+' did not complete. Check the backend operations report.');return data;
}finally{clearTimeout(timer);}}
console.log('Checking supported commute monitoring...');
const monitoring=await call('/monitor-commutes',{});
console.log({provider_status:monitoring.provider_status||'checked',created_count:monitoring.created_count||0});
const accepted=await call('/process-automation-jobs',{background:true,limit:Math.min(Math.max(Number(process.env.CRON_JOB_LIMIT)||20,1),100)});
if(!accepted.accepted||!accepted.run_id)throw new Error('The background worker was not accepted.');
console.log('Automation accepted. Run ID:',accepted.run_id);
// HTTP request lifetime is separate from worker execution. This client polls
// only the run record; it never leases a job or submits a claim itself.
for(let i=0;i<24;i++){
 const status=await call('/automation-runs/'+accepted.run_id);
 if(status.run.status!=='running'){
  console.log({status:status.run.status,...status.run.summary});
  if(status.run.status==='failed')process.exitCode=1;
  break;
 }
 if(i===23){console.log('Worker continues in the backend. Check the recorded run status later.');break;}
 await new Promise(resolve=>setTimeout(resolve,5000));
}
