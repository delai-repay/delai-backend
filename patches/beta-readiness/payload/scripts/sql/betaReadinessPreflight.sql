-- READ ONLY. Run before the migration, with the cron paused.
-- A processing row or active duplicate requires investigation; do not reset it.
select now() as checked_at,id,claim_id,job_type,status,attempts,run_after,lease_expires_at
from public.automation_jobs where status='processing' order by created_at;
select claim_id,job_type,count(*) as active_count
from public.automation_jobs where status in ('queued','retry','processing')
group by claim_id,job_type having count(*)>1;
select id,status,submission_status,submission_source,submitted_at,operator_reference
from public.claims where id='af1e72d0-6652-4a76-be72-434ba7c64a59';
select status,consumed_at from public.claim_submission_approvals
where claim_id='af1e72d0-6652-4a76-be72-434ba7c64a59';
