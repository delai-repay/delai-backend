-- Delai beta readiness. Additive schema and fenced execution.
-- Apply with the SQL editor/service-role database owner. No existing claim,
-- approval, job or fee row is reset, approved, charged, deleted or backfilled.
begin;
-- Pause cron and allow active work to finish before applying this migration.
do $$ begin
 if exists(select 1 from public.automation_jobs where status='processing') then
  raise exception 'Active processing jobs exist. Pause cron and review/finish those jobs before applying the beta migration.';
 end if;
end $$;

create table if not exists public.beta_members (
 user_id uuid primary key references auth.users(id) on delete cascade,
 status text not null default 'active' check(status in ('active','suspended')),
 invited_at timestamptz not null default now()
);
-- The already-authorised pilot owner remains a beta participant. No other
-- account is invited automatically and no staff role is granted.
insert into public.beta_members(user_id)
 select user_id from public.claims where id='af1e72d0-6652-4a76-be72-434ba7c64a59'::uuid
 on conflict(user_id) do nothing;

create table if not exists public.beta_authorities (
 user_id uuid primary key references auth.users(id) on delete cascade,
 status text not null check(status in ('active','revoked')),
 mode text not null check(mode in ('prepare_only','automatic_when_supported')),
 version text not null,
 scope_hash text not null,
 scope jsonb not null,
 accepted_at timestamptz not null default now(),
 revoked_at timestamptz,
 updated_at timestamptz not null default now()
);
create table if not exists public.beta_account_requests (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references auth.users(id),
 kind text not null check(kind in ('support','deletion')),
 message text not null default '',
 status text not null default 'open' check(status in ('open','in_progress','completed')),
 created_at timestamptz not null default now(),
 completed_at timestamptz
);
create unique index if not exists beta_one_open_deletion_request
 on public.beta_account_requests(user_id) where kind='deletion' and status in ('open','in_progress');
create table if not exists public.beta_waitlist (
 id uuid primary key default gen_random_uuid(),
 email text not null unique,
 operator text not null,
 name text,
 privacy_version text not null,
 created_at timestamptz not null default now()
);
create table if not exists public.beta_monitoring_health (
 user_id uuid primary key references auth.users(id) on delete cascade,
 status text not null check(status in ('connected','error','not_scheduled','paused')),
 last_success_at timestamptz,
 last_checked_at timestamptz not null default now()
);
create table if not exists public.beta_automation_runs (
 id uuid primary key default gen_random_uuid(),
 status text not null default 'running' check(status in ('running','completed','failed')),
 started_at timestamptz not null default now(),
 completed_at timestamptz,
 summary jsonb
);
create table if not exists public.claim_operator_events (
 id uuid primary key default gen_random_uuid(),
 claim_id uuid not null references public.claims(id),
 user_id uuid not null references auth.users(id),
 source_key text not null,
 event_id text not null,
 event_type text not null check(event_type in ('receipt','approved','rejected','needs_follow_up','payment_pending','paid','returned')),
 operator_reference text not null,
 payment_reference text,
 amount_pence integer check(amount_pence > 0 and amount_pence <= 10000000),
 currency text not null default 'GBP' check(currency='GBP'),
 occurred_at timestamptz not null,
 received_at timestamptz not null default now(),
 payload jsonb not null,
 applied boolean not null default false,
 unique(source_key,event_id)
);
create unique index if not exists claim_operator_payment_reference_unique
 on public.claim_operator_events(source_key,payment_reference) where event_type='paid';
create table if not exists public.beta_ticket_evidence (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references auth.users(id),
 object_path text not null unique,
 mime_type text not null,
 byte_length integer not null check(byte_length > 0 and byte_length <= 5242880),
 sha256 text not null,
 created_at timestamptz not null default now()
);
alter table public.claims
 add column if not exists decision_status text not null default 'unknown',
 add column if not exists compensation_payment_status text not null default 'unverified',
 add column if not exists payment_verified_at timestamptz,
 add column if not exists payment_evidence_id uuid references public.claim_operator_events(id),
 add column if not exists operator_event_at timestamptz;
alter table public.season_tickets
 add column if not exists ticket_cost numeric(12,2),
 add column if not exists origin_crs text,
 add column if not exists destination_crs text;
alter table public.commutes
 add column if not exists monitoring_paused boolean not null default false,
 add column if not exists origin_crs text,
 add column if not exists destination_crs text;
alter table public.automation_jobs add column if not exists lease_token uuid;

-- Fail the transaction on pre-existing overlapping jobs rather than changing
-- their history. The installer/readiness query identifies any required review.
drop index if exists public.automation_jobs_one_active_claim_job_idx;
create unique index automation_jobs_one_active_claim_job_idx
 on public.automation_jobs(user_id,coalesce(claim_id,'00000000-0000-0000-0000-000000000000'::uuid),job_type)
 where status in ('queued','retry','processing');

create or replace function public.lease_automation_jobs(p_limit integer default 20,p_worker_id text default null,p_lease_seconds integer default 300)
returns setof public.automation_jobs language plpgsql security definer set search_path='' as $$
begin
 return query with candidates as (
  select j.id from public.automation_jobs j
  where (j.status in ('queued','retry') and coalesce(j.run_after,now())<=now())
    or (j.status='processing' and j.job_type<>'claim_submit' and j.lease_expires_at<=now())
  order by coalesce(j.run_after,j.created_at),j.created_at
  for update skip locked limit least(greatest(coalesce(p_limit,1),1),100)
 )
 update public.automation_jobs j set status='processing',attempts=coalesce(j.attempts,0)+1,
  locked_at=now(),locked_by=coalesce(nullif(trim(p_worker_id),''),'delai-worker'),
  lease_token=gen_random_uuid(),lease_expires_at=now()+make_interval(secs=>least(greatest(coalesce(p_lease_seconds,300),30),1800)),
  last_error=null,updated_at=now()
 from candidates c where j.id=c.id returning j.*;
end $$;
create or replace function public.beta_renew_job_lease(p_job_id uuid,p_worker_id text,p_token uuid,p_seconds integer default 300)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 update public.automation_jobs set lease_expires_at=now()+make_interval(secs=>least(greatest(p_seconds,30),1800)),updated_at=now()
 where id=p_job_id and status='processing' and locked_by=p_worker_id and lease_token=p_token and lease_expires_at>now();
 return found;
end $$;
create or replace function public.beta_job_lease_valid(p_job_id uuid,p_worker_id text,p_token uuid)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.automation_jobs where id=p_job_id and status='processing' and locked_by=p_worker_id and lease_token=p_token and lease_expires_at>now());
$$;
create or replace function public.beta_finish_job(p_job_id uuid,p_worker_id text,p_token uuid,p_status text,p_error text default null,p_run_after timestamptz default null,p_reset_attempts boolean default false)
returns boolean language plpgsql security definer set search_path='' as $$
begin
 if p_status not in ('completed','blocked','retry','failed') then raise exception 'Invalid terminal job state'; end if;
 update public.automation_jobs set status=p_status,
  completed_at=case when p_status='completed' then now() else null end,
  last_error=left(p_error,1000),run_after=coalesce(p_run_after,run_after),
  attempts=case when p_reset_attempts then 0 else attempts end,
  locked_at=null,locked_by=null,lease_token=null,lease_expires_at=null,updated_at=now()
 where id=p_job_id and status='processing' and locked_by=p_worker_id and lease_token=p_token and lease_expires_at>now();
 return found;
end $$;

create or replace function public.beta_record_operator_event(p_event jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare
 c public.claims%rowtype;
 e public.claim_operator_events%rowtype;
 old_event public.claim_operator_events%rowtype;
 v_type text := p_event->>'event_type';
 v_at timestamptz := (p_event->>'occurred_at')::timestamptz;
 v_amount integer := (p_event->>'amount_pence')::integer;
begin
 if not (v_type=any(array['receipt','approved','rejected','needs_follow_up','payment_pending','paid','returned'])) then raise exception 'Invalid event type'; end if;
 if p_event->>'currency'<>'GBP' or length(coalesce(p_event->>'source_key','')) not between 1 and 64 or
  length(coalesce(p_event->>'event_id','')) not between 1 and 128 or length(coalesce(p_event->>'operator_reference','')) not between 1 and 100 or
  v_at is null or v_at>now()+interval '5 minutes' then raise exception 'Invalid event metadata'; end if;
 if v_type='paid' and (v_amount is null or v_amount<=0 or v_amount>10000000 or length(coalesce(p_event->>'payment_reference','')) not between 1 and 128) then raise exception 'A paid event requires its own payment reference and amount'; end if;
 select * into c from public.claims where id=(p_event->>'claim_id')::uuid for update;
 if not found then raise exception 'Claim not found'; end if;
 select * into old_event from public.claim_operator_events where source_key=p_event->>'source_key' and event_id=p_event->>'event_id';
 if found then
  if old_event.payload<>p_event then raise exception 'Conflicting event replay'; end if;
  return jsonb_build_object('id',old_event.id,'replayed',true,'applied',old_event.applied);
 end if;
 if c.operator_reference is not null and c.operator_reference<>p_event->>'operator_reference' then raise exception 'Reference mismatch'; end if;
 if v_type<>'receipt' and (c.status<>'submitted' or c.operator_reference is null) then raise exception 'Receipt must be reconciled first'; end if;
 if v_type='receipt' and c.status not in ('ready_to_submit','prepared','submitted') then raise exception 'Claim is not eligible for receipt reconciliation'; end if;
 insert into public.claim_operator_events(claim_id,user_id,source_key,event_id,event_type,operator_reference,payment_reference,amount_pence,currency,occurred_at,payload)
 values(c.id,c.user_id,p_event->>'source_key',p_event->>'event_id',v_type,p_event->>'operator_reference',nullif(p_event->>'payment_reference',''),v_amount,'GBP',v_at,p_event)
 returning * into e;
 if c.operator_event_at is not null and v_at<c.operator_event_at then
  return jsonb_build_object('id',e.id,'replayed',false,'applied',false,'reason','older_event');
 end if;
 if c.payment_verified_at is not null and v_type not in ('paid','returned') then
  return jsonb_build_object('id',e.id,'replayed',false,'applied',false,'reason','payment_already_verified');
 end if;
 if v_type='paid' and c.payment_evidence_id is not null then
  if round(c.compensation_amount*100)::integer<>v_amount then raise exception 'Conflicting verified payment'; end if;
  return jsonb_build_object('id',e.id,'replayed',false,'applied',false,'reason','payment_already_verified');
 end if;
 if v_type='paid' and exists(select 1 from public.fee_transactions where claim_id=c.id and status in ('confirmed','paid_out')) then
  raise exception 'Legacy collected fee needs explicit reconciliation';
 end if;
 update public.claims set operator_event_at=v_at,
  status=case when v_type='receipt' then 'submitted' else status end,
  submission_status=case when v_type='receipt' then 'submitted' else submission_status end,
  submitted_at=case when v_type='receipt' then coalesce(submitted_at,v_at) else submitted_at end,
  operator_reference=case when v_type='receipt' then p_event->>'operator_reference' else operator_reference end,
  submission_error=case when v_type='receipt' then null else submission_error end,
  decision_status=case when v_type in ('approved','rejected','needs_follow_up') then v_type when v_type in ('payment_pending','paid') then 'approved' else decision_status end,
  compensation_payment_status=case when v_type='paid' then 'paid' when v_type='returned' then 'returned' when v_type in ('approved','payment_pending') then 'pending' else compensation_payment_status end,
  outcome=case when v_type='paid' then 'paid' when v_type='rejected' then 'rejected' when v_type='needs_follow_up' then 'needs_follow_up' else outcome end,
  outcome_updated_at=case when v_type in ('paid','rejected','needs_follow_up') then now() else outcome_updated_at end,
  compensation_amount=case when v_type='paid' then v_amount::numeric/100 else compensation_amount end,
  fee_percentage=case when v_type='paid' then 10 else fee_percentage end,
  delai_fee_amount=case when v_type='paid' then round((v_amount::numeric/100)*0.1,2) else delai_fee_amount end,
  user_payout_amount=case when v_type='paid' then v_amount::numeric/100-round((v_amount::numeric/100)*0.1,2) else user_payout_amount end,
  payment_status=case when v_type='paid' then 'fee_due' else payment_status end,
  payment_recorded_at=case when v_type='paid' then now() else payment_recorded_at end,
  payment_verified_at=case when v_type='paid' then now() else payment_verified_at end,
  payment_evidence_id=case when v_type='paid' then e.id else payment_evidence_id end
 where id=c.id;
 update public.claim_operator_events set applied=true where id=e.id;
 return jsonb_build_object('id',e.id,'replayed',false,'applied',true);
end $$;

-- The backend cannot accrue a fee from a customer-entered or legacy amount.
create or replace function public.beta_assert_claim_payment(p_claim_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.claims c join public.claim_operator_events e on e.id=c.payment_evidence_id
 where c.id=p_claim_id and c.compensation_payment_status='paid' and c.payment_verified_at is not null and c.outcome='paid'
 and e.claim_id=c.id and e.user_id=c.user_id and e.event_type='paid' and e.applied=true and e.currency='GBP'
 and e.amount_pence=round(c.compensation_amount*100)::integer);
$$;

-- Private server-created buckets. Refuse an existing public bucket.
-- The beta forms validate writes through the authenticated backend. Browser
-- clients retain owner reads, but cannot bypass membership/setup validation.
revoke insert,update,delete on public.profiles,public.commutes,public.season_tickets from anon,authenticated;
revoke insert,update,delete on public.claims,public.detected_delays from anon,authenticated;
do $$
begin
 if to_regclass('storage.buckets') is not null then
  insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types) values
   ('operator-evidence','operator-evidence',false,10485760,array['image/png']),
   ('ticket-evidence','ticket-evidence',false,5242880,array['image/png','image/jpeg','application/pdf'])
  on conflict(id) do nothing;
  if exists(select 1 from storage.buckets where id in ('operator-evidence','ticket-evidence') and public=true) then
   raise exception 'Evidence bucket is public; review its access before continuing';
  end if;
 end if;
end $$;

-- Tables are backend-only. Existing owner-scoped claim SELECT permissions
-- remain unchanged. No browser may grant itself membership or verified events.
do $$
declare t text;
begin
 foreach t in array array['beta_members','beta_authorities','beta_account_requests','beta_waitlist','beta_monitoring_health','beta_automation_runs','claim_operator_events','beta_ticket_evidence'] loop
  execute format('alter table public.%I enable row level security',t);
  execute format('revoke all on table public.%I from public,anon,authenticated',t);
  execute format('grant all on table public.%I to service_role',t);
 end loop;
end $$;
revoke all on function public.lease_automation_jobs(integer,text,integer) from public,anon,authenticated;
revoke all on function public.beta_renew_job_lease(uuid,text,uuid,integer) from public,anon,authenticated;
revoke all on function public.beta_job_lease_valid(uuid,text,uuid) from public,anon,authenticated;
revoke all on function public.beta_finish_job(uuid,text,uuid,text,text,timestamptz,boolean) from public,anon,authenticated;
revoke all on function public.beta_record_operator_event(jsonb) from public,anon,authenticated;
revoke all on function public.beta_assert_claim_payment(uuid) from public,anon,authenticated;
grant execute on function public.lease_automation_jobs(integer,text,integer) to service_role;
grant execute on function public.beta_renew_job_lease(uuid,text,uuid,integer) to service_role;
grant execute on function public.beta_job_lease_valid(uuid,text,uuid) to service_role;
grant execute on function public.beta_finish_job(uuid,text,uuid,text,text,timestamptz,boolean) to service_role;
grant execute on function public.beta_record_operator_event(jsonb) to service_role;
grant execute on function public.beta_assert_claim_payment(uuid) to service_role;


create table if not exists public.beta_customer_reports (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references auth.users(id),
 claim_id uuid not null references public.claims(id),
 kind text not null check(kind in ('receipt','outcome','payment','correspondence')),
 content text not null check(length(content) between 1 and 5000),
 created_at timestamptz not null default now()
);
create table if not exists public.beta_submission_intents (
 id uuid primary key default gen_random_uuid(),
 claim_id uuid not null unique references public.claims(id),
 user_id uuid not null references auth.users(id),
 job_id uuid not null references public.automation_jobs(id),
 run_id text not null,
 recorded_at timestamptz not null default now()
);
alter table public.claim_operator_events add column if not exists notified_at timestamptz;
create table if not exists public.beta_notifications (
 id uuid primary key default gen_random_uuid(),
 user_id uuid not null references auth.users(id),
 claim_id uuid not null references public.claims(id),
 event_id uuid not null unique references public.claim_operator_events(id),
 type text not null,title text not null,message text not null,read boolean not null default false,
 created_at timestamptz not null default now()
);


create or replace function public.beta_fee_batch_verified(p_batch_id uuid)
returns boolean language sql stable security definer set search_path='' as $$
 select exists(select 1 from public.fee_collection_batches b where b.id=p_batch_id and
 b.entry_count=(select count(*) from public.fee_transactions e where e.collection_batch_id=b.id) and
 b.amount_pence=(select sum(e.fee_amount_pence) from public.fee_transactions e where e.collection_batch_id=b.id) and
 not exists(select 1 from public.fee_transactions e join public.claims c on c.id=e.claim_id
 where e.collection_batch_id=b.id and (not public.beta_assert_claim_payment(e.claim_id) or e.user_id<>b.user_id or c.user_id<>b.user_id or
 e.compensation_amount<>c.compensation_amount or e.fee_amount_pence<>round(c.compensation_amount*10)::integer or e.fee_percentage<>10))
 and exists(select 1 from public.fee_transactions e where e.collection_batch_id=b.id));
$$;

create or replace function public.beta_fee_entry_status(p_user_id uuid)
returns table(id uuid,verified boolean) language sql stable security definer set search_path='' as $$
 select e.id, public.beta_assert_claim_payment(e.claim_id) and e.compensation_amount=c.compensation_amount and
 e.fee_amount_pence=round(c.compensation_amount*10)::integer and e.fee_percentage=10 and e.user_id=c.user_id
 from public.fee_transactions e join public.claims c on c.id=e.claim_id where e.user_id=p_user_id;
$$;

create or replace function public.beta_publish_event_notification(p_event_id uuid)
returns boolean language plpgsql security definer set search_path='' as $$
declare e public.claim_operator_events%rowtype;v_title text;v_message text;
begin
 select * into e from public.claim_operator_events where id=p_event_id for update;
 if not found or not e.applied or e.notified_at is not null then return false; end if;
 v_title:=case e.event_type when 'receipt' then 'Operator receipt confirmed' when 'approved' then 'Claim approved' when 'payment_pending' then 'Compensation payment pending' when 'paid' then 'Compensation payment verified' when 'rejected' then 'Claim rejected' when 'returned' then 'Compensation needs review' else 'More information needed' end;
 v_message:=case e.event_type when 'paid' then 'The compensation payment has been verified. Your claim shows the amount and any agreed success fee.' when 'receipt' then 'The operator reference is saved with your claim.' when 'approved' then 'The operator approved your claim. Payment has not yet been verified.' when 'payment_pending' then 'The operator reports that your compensation payment is pending.' else 'Open your claim to see the confirmed update and any action needed.' end;
 insert into public.beta_notifications(user_id,claim_id,event_id,type,title,message,read)
 values(e.user_id,e.claim_id,e.id,'operator_'||e.event_type,v_title,v_message,false);
 update public.claim_operator_events set notified_at=now() where id=e.id;
 return true;
end $$;


-- VERIFIED_FEE_FUNCTIONS
create or replace function public.prepare_fee_collection_batch(
  p_user_id uuid,
  p_threshold_pence integer default 500,
  p_annual_residual_days integer default 365,
  p_minimum_annual_pence integer default 100,
  p_force_reason text default null
)
returns setof public.fee_collection_batches
language plpgsql
security definer
set search_path = public
as $$
declare
  v_total_pence integer;
  v_entry_count integer;
  v_oldest_accrued_at timestamptz;
  v_trigger_reason text;
  v_batch_id uuid;
begin
  if p_user_id is null then
    raise exception 'p_user_id is required';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text, 0));

  return query
  select batch.*
  from public.fee_collection_batches batch
  where batch.user_id = p_user_id
    and batch.status in ('scheduled', 'pending_submission', 'submitted')
  order by batch.created_at
  limit 1;

  if found then
    return;
  end if;

  perform 1
  from public.fee_transactions entry
  where entry.user_id = p_user_id
    and entry.collection_batch_id is null
    and entry.status in ('outstanding', 'pending')
    and public.beta_assert_claim_payment(entry.claim_id)
    and entry.fee_amount_pence = round(entry.compensation_amount * 10)::integer
    and entry.fee_percentage = 10
    and exists(select 1 from public.claims verified_claim where verified_claim.id=entry.claim_id and verified_claim.user_id=entry.user_id and verified_claim.compensation_amount=entry.compensation_amount)
  for update;

  select
    coalesce(sum(entry.fee_amount_pence), 0)::integer,
    count(*)::integer,
    min(entry.accrued_at)
  into v_total_pence, v_entry_count, v_oldest_accrued_at
  from public.fee_transactions entry
  where entry.user_id = p_user_id
    and entry.collection_batch_id is null
    and entry.status in ('outstanding', 'pending')
    and public.beta_assert_claim_payment(entry.claim_id)
    and entry.fee_amount_pence = round(entry.compensation_amount * 10)::integer
    and entry.fee_percentage = 10
    and exists(select 1 from public.claims verified_claim where verified_claim.id=entry.claim_id and verified_claim.user_id=entry.user_id and verified_claim.compensation_amount=entry.compensation_amount);

  if v_entry_count = 0 then
    return;
  end if;

  if p_force_reason in ('account_closure', 'manual') then
    v_trigger_reason := p_force_reason;
  elsif v_total_pence >= greatest(coalesce(p_threshold_pence, 500), 1) then
    v_trigger_reason := 'threshold';
  elsif v_total_pence >= greatest(coalesce(p_minimum_annual_pence, 100), 1)
    and v_oldest_accrued_at <= now() - make_interval(
      days => greatest(coalesce(p_annual_residual_days, 365), 1)
    ) then
    v_trigger_reason := 'annual_residual';
  else
    return;
  end if;

  insert into public.fee_collection_batches (
    user_id,
    amount_pence,
    entry_count,
    trigger_reason,
    status
  ) values (
    p_user_id,
    v_total_pence,
    v_entry_count,
    v_trigger_reason,
    'scheduled'
  )
  returning id into v_batch_id;

  update public.fee_transactions entry
  set
    status = 'batched',
    collection_batch_id = v_batch_id,
    reserved_at = now(),
    updated_at = now()
  where entry.user_id = p_user_id
    and entry.collection_batch_id is null
    and entry.status in ('outstanding', 'pending')
    and public.beta_assert_claim_payment(entry.claim_id)
    and entry.fee_amount_pence = round(entry.compensation_amount * 10)::integer
    and entry.fee_percentage = 10
    and exists(select 1 from public.claims verified_claim where verified_claim.id=entry.claim_id and verified_claim.user_id=entry.user_id and verified_claim.compensation_amount=entry.compensation_amount);

  return query
  select batch.*
  from public.fee_collection_batches batch
  where batch.id = v_batch_id;
end;
$$;

revoke all on function public.prepare_fee_collection_batch(
  uuid, integer, integer, integer, text
) from public, anon, authenticated;
grant execute on function public.prepare_fee_collection_batch(
  uuid, integer, integer, integer, text
) to service_role;



alter table public.beta_notifications enable row level security;
revoke all on public.beta_notifications from public,anon,authenticated;
grant all on public.beta_notifications to service_role;
alter table public.beta_customer_reports enable row level security;
alter table public.beta_submission_intents enable row level security;
revoke all on public.beta_customer_reports,public.beta_submission_intents from public,anon,authenticated;
grant all on public.beta_customer_reports,public.beta_submission_intents to service_role;
revoke all on function public.beta_fee_batch_verified(uuid) from public,anon,authenticated;
revoke all on function public.beta_fee_entry_status(uuid) from public,anon,authenticated;
revoke all on function public.beta_publish_event_notification(uuid) from public,anon,authenticated;
grant execute on function public.beta_fee_batch_verified(uuid) to service_role;
grant execute on function public.beta_fee_entry_status(uuid) to service_role;
grant execute on function public.beta_publish_event_notification(uuid) to service_role;


-- A restrictive policy protects these buckets even if another application
-- has a broad permissive storage policy. The service role bypasses RLS.
do $$ begin
 if to_regclass('storage.objects') is not null then
  drop policy if exists delai_private_evidence_server_only on storage.objects;
  create policy delai_private_evidence_server_only on storage.objects as restrictive for all to public
   using(bucket_id not in ('operator-evidence','ticket-evidence'))
   with check(bucket_id not in ('operator-evidence','ticket-evidence'));
 end if;
end $$;
create or replace function public.get_fee_ledger_totals(p_user_id uuid)
returns table(outstanding_pence bigint,in_collection_pence bigint,collected_pence bigint)
language sql stable security definer set search_path='' as $$
 select coalesce(sum(e.fee_amount_pence) filter(where e.status in ('outstanding','pending','failed','cancelled','charged_back') and v.verified),0)::bigint,
 coalesce(sum(e.fee_amount_pence) filter(where e.status in ('batched','pending_submission','submitted') and v.verified),0)::bigint,
 coalesce(sum(e.fee_amount_pence) filter(where e.status in ('confirmed','paid_out')),0)::bigint
 from public.fee_transactions e join public.beta_fee_entry_status(p_user_id) v on v.id=e.id where e.user_id=p_user_id;
$$;
revoke all on function public.get_fee_ledger_totals(uuid) from public,anon,authenticated;
grant execute on function public.get_fee_ledger_totals(uuid) to service_role;


create or replace function public.beta_readiness_status()
returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object('ready',
 to_regclass('public.beta_members') is not null and to_regclass('public.claim_operator_events') is not null and
 exists(select 1 from pg_catalog.pg_indexes where schemaname='public' and indexname='automation_jobs_one_active_claim_job_idx' and indexdef like '%processing%') and
 not has_function_privilege('authenticated','public.beta_record_operator_event(jsonb)','execute') and
 (select count(*)=2 from storage.buckets where id in ('operator-evidence','ticket-evidence') and public=false) and
 exists(select 1 from pg_catalog.pg_policies where schemaname='storage' and tablename='objects' and policyname='delai_private_evidence_server_only' and permissive='RESTRICTIVE'),
 'verified_event_intake',to_regclass('public.claim_operator_events') is not null,
 'fenced_jobs',to_regprocedure('public.beta_finish_job(uuid,text,uuid,text,text,timestamptz,boolean)') is not null,
 'active_job_index_includes_processing',exists(select 1 from pg_catalog.pg_indexes where schemaname='public' and indexname='automation_jobs_one_active_claim_job_idx' and indexdef like '%processing%'),
 'customer_cannot_write_operator_events',not has_function_privilege('authenticated','public.beta_record_operator_event(jsonb)','execute'),
 'private_evidence_buckets',(select count(*)=2 from storage.buckets where id in ('operator-evidence','ticket-evidence') and public=false));
$$;
revoke all on function public.beta_readiness_status() from public,anon,authenticated;
grant execute on function public.beta_readiness_status() to service_role;

notify pgrst,'reload schema';
commit;

