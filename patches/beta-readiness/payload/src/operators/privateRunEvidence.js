import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { UUID } from '../shared/betaPolicy.js';

export async function persistOperatorScreenshot({filePath,claimId,runId,name,client=null}) {
 if(!client)client=(await import('../lib/supabaseAdmin.js')).supabaseAdmin;
 if(!UUID.test(claimId||'')||!/^[a-z0-9-]{1,110}$/i.test(runId||'')||!/^[a-z0-9_-]{1,100}$/i.test(name||''))throw new Error('Invalid evidence scope.');
 const bytes=await readFile(filePath);
 if(bytes.length>10485760||bytes.length<8||!bytes.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10])))throw new Error('Screenshot evidence must be a bounded PNG.');
 const objectPath=claimId+'/'+runId+'/'+name+'.png';
 const sha256=createHash('sha256').update(bytes).digest('hex');
 const result=await client.storage.from('operator-evidence').upload(objectPath,bytes,{contentType:'image/png',cacheControl:'0',upsert:false});
 if(result.error)throw new Error('Private screenshot storage is unavailable.');
 return {bucket:'operator-evidence',objectPath,sha256,byteLength:bytes.length,storedAt:new Date().toISOString()};
}

export async function requireDurableReviewEvidence(runContext) {
 const evidence=[...(runContext.screenshots||[])].reverse().find(s=>/before_final_confirmation/.test(s.name));
 if(!evidence?.storage?.objectPath)throw new Error('Final review evidence was not saved durably. Final Submit remains paused.');
 return true;
}
