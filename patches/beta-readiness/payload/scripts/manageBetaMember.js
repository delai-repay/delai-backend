import dotenv from 'dotenv';
import {UUID} from '../src/shared/betaPolicy.js';
dotenv.config();
const {supabaseAdmin}=await import('../src/lib/supabaseAdmin.js');
const args=process.argv.slice(2),arg=name=>args[args.indexOf(name)+1];
const userId=arg('--user'),status=arg('--status');
if(!args.includes('--user')||!UUID.test(userId||'')||!['active','suspended'].includes(status))throw new Error('Use --user <confirmed Supabase user UUID> --status active|suspended. Omit --apply to review.');
const user=await supabaseAdmin.auth.admin.getUserById(userId);
if(user.error||!user.data?.user)throw new Error('This user was not found in this Supabase project.');
const current=await supabaseAdmin.from('beta_members').select('user_id,status,invited_at').eq('user_id',userId).maybeSingle();
if(current.error)throw new Error('The beta migration must be installed first.');
console.log(JSON.stringify({review_only:!args.includes('--apply'),user_id:userId,current:current.data,proposed_status:status},null,2));
if(args.includes('--apply')){
 for(const key of ['GREATER_ANGLIA_FINAL_SUBMIT_ENABLED','PAYMENTS_FEE_COLLECTION_ENABLED','PAYMENTS_LIVE_COLLECTION_ENABLED'])if(String(process.env[key]).toLowerCase()==='true')throw new Error('Pause final submission and fee collection before changing beta membership.');
 const result=await supabaseAdmin.from('beta_members').upsert({user_id:userId,status},{onConflict:'user_id'});
 if(result.error)throw new Error('The membership change could not be saved.');
 console.log('Beta membership updated. No claim, approval, job or payment was changed.');
}
