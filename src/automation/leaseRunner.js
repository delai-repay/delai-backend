import { AsyncLocalStorage } from 'node:async_hooks';
export const executionContext = new AsyncLocalStorage();

export function requestCurrentJobReschedule({userId,claimId,jobType,runAfter}) {
  const context = executionContext.getStore();
  if (!context || context.job.user_id !== userId || context.job.claim_id !== claimId || context.job.job_type !== jobType) return false;
  context.rescheduleAt = runAfter || new Date(Date.now()+86400000).toISOString();
  return true;
}

export async function requireCurrentLease() {
  const context = executionContext.getStore();
  if (!context) throw new Error('Live submission requires a fenced automation job.');
  await context.assertValid();
}

export async function runFencedJob({supabase,job,processJob,leaseSeconds=300,heartbeatMs=20000,retryLimit=3}) {
  if (!job.lease_token || !job.locked_by) throw new Error('The beta job migration is required before processing jobs.');
  const lease = {p_job_id:job.id,p_worker_id:job.locked_by,p_token:job.lease_token};
  let lost = false, renewing = null;
  const context = {job,rescheduleAt:null,async assertValid(){
    if (lost) throw new Error('Automation lease was lost. Reconciliation is required.');
    const {data,error}=await supabase.rpc('beta_job_lease_valid',lease);
    if (error || data !== true) {lost=true;throw new Error('Automation lease could not be verified. Reconciliation is required.');}
  }};
  const beat = async () => {
    if (renewing) return renewing;
    renewing = (async()=>{try {
      const {data,error}=await supabase.rpc('beta_renew_job_lease',{...lease,p_seconds:leaseSeconds});
      if(error || data!==true) lost=true;
    }catch{lost=true;}finally{renewing=null;}})();
    return renewing;
  };
  const timer=setInterval(()=>void beat(),heartbeatMs);timer.unref?.();
  let result, failure;
  try { await context.assertValid(); result=await executionContext.run(context,()=>processJob(job)); }
  catch(error){failure=error;}
  finally {clearInterval(timer);if(renewing)await renewing;}
  if(lost) return {success:false,lease_lost:true,message:'Worker lease lost. The job was not finalised; review the saved attempt before retrying.'};
  const uncertainSubmit = failure && job.job_type==='claim_submit';
  const status = failure ? uncertainSubmit ? 'blocked' : Number(job.attempts||0)>=retryLimit ? 'failed':'retry' :
    result?.blocked ? 'blocked' : context.rescheduleAt ? 'retry':'completed';
  const message = failure ? (uncertainSubmit ? 'Submission was interrupted. Check the operator attempt before another run.' : 'Automation failed; a retry is scheduled.') : result?.message || null;
  const {data,error}=await supabase.rpc('beta_finish_job',{...lease,p_status:status,p_error:status==='completed'?null:message,
    p_run_after:context.rescheduleAt || (status==='retry'?new Date(Date.now()+1200000).toISOString():null),p_reset_attempts:!failure && !!context.rescheduleAt});
  if(error || data!==true) return {success:false,lease_lost:true,message:'The job result could not be fenced. Reconciliation is required.'};
  return {success:!failure,status,result:result||null,message};
}
