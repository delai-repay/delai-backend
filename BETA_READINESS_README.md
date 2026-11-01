# Delai beta readiness update

27 October 2026 · existing delai-backend and delai-site projects · target private beta 1 December 2026

This package implements the application changes from audit A01–A12 against the installed Greater Anglia 3.6 baseline. It contains source overlays, an additive database migration, regression tests and operational commands. It does not deploy itself, run SQL during installation, submit a live claim, send email or collect payment.

The phone release in this package is an installable responsive web app (PWA). It is not a native iOS/Android binary or an App Store submission. Operator-supported unattended submission, live outcome/payment feeds, legal business/contact details and real-device acceptance remain launch dependencies.

## What changes

| Audit | Result in this package |
| --- | --- |
| A01 · Financial evidence | Customer reports are append-only review material. No pasted text, ticket price, legacy `paid` label or largest monetary amount can verify compensation. Source-authenticated operator events require a reconciled receipt, matching reference, GBP amount and payment identity. Replays are idempotent. A verified database event is required for accrual and every entry in a collection batch. Existing ledger discrepancies are held for reconciliation. |
| A02 · Status and readiness | One portable policy and central copy drive Home, claim details and Updates. Prepared, uncertain, human verification, approved/payment pending, payment verified, unverified legacy payment and expired claims are distinct. Unknown health does not mean monitoring is active. |
| A03 · Setup | Full passenger details, operator email, required ticket price, validity, smartcard, exact pilot route/CRS, travel days/windows and monitoring pause. Changed ticket/journey invalidates earlier authority. Optional proof uploads are private. |
| A04/A05 · Website | Rebuilt homepage, clear Join beta vs Log in, explicit 10%/90% pricing, limited pilot coverage, one responsive style system, support/privacy/beta-terms routes and a labelled app illustration. The large hero/poster images are no longer in the new homepage bundle. |
| A06 · Accounts | Login/signup/confirmation resend, forgot/reset password, explicit versioned claim authority, revocation, account export, support/deletion request queue and invitation membership. Deletion requests withdraw future claim permission and pause monitoring; final retention/purge is an operational process. |
| A07 · Navigation | Durable claim/account routes, refresh/back support, safe return after login, four main tabs and an Updates route. Requests discard stale data and explain disconnected/uncertain requests. |
| A08 · Evidence/operations | Private durable operator screenshots and ticket evidence; owner checks and 60-second screenshot links. Final Submit requires durable review evidence. Operations report lists blocked/expired/due work and account requests without bank details or raw portal diagnostics. |
| A09 · Workers | Lease one job when capacity is available, token fencing/heartbeats and fenced completion. Recurring checks reschedule the current job. Expired submission leases never replay automatically. A durable claim-specific Submit reservation prevents a second final action. Background worker runs survive an HTTP client finishing and have a recorded run ID. |
| A10 · Authority/travel | Current membership, permission version/scope and job lease are checked again before the protected final action. Actual-travel confirmation and existing fraud declaration, deadline, address, single-use approval and global controls remain. Monitoring excludes inactive, withdrawn, changed-scope and invalid-ticket accounts. No travel is inferred solely from a delay. |
| A11 · Phone web app | Responsive layouts, form labels, large controls, offline explanation, install icons/manifest and static-only service worker. Private API responses and actions are not cached or replayed. |
| A12 · Operators/GBR | Common capability and receipt contract plus authenticated event intake. Greater Anglia and GBR unattended access are explicitly unconfirmed. Future connections can use the same account, authority and verified-event model without pretending catalogue coverage is live integration. |

The executor becomes `greater-anglia-end-to-end-3.7-beta-evidence`. Production dependency versions are unchanged. One pinned test-only dependency, `@electric-sql/pglite@0.5.12`, is added for in-memory PostgreSQL tests.

## Preserve the held claim

Claim `af1e72d0-6652-4a76-be72-434ba7c64a59` remains held after the 27 October final click/CAPTCHA error. This package does not reset its consumed approval, blocked job, claim status or saved attempt. Do not use the older logo-navigation recovery SQL on it. Reconcile a genuine operator receipt or confirmed operator status first; do not submit the journey again to test this update.

Keep these Render backend flags false:

```text
GREATER_ANGLIA_FINAL_SUBMIT_ENABLED=false
PAYMENTS_FEE_COLLECTION_ENABLED=false
PAYMENTS_LIVE_COLLECTION_ENABLED=false
```

Keep `ALLOW_SIMULATED_OPERATOR_SUBMISSION` false or unset. Leave `OPERATOR_EVENT_SECRETS_JSON` and `OPERATOR_EVENT_COVERAGE_JSON` unset until an approved source and its scope are established. The event endpoint rejects unconfigured sources.

## 1. Apply and test both local checkouts

Download `delai-beta-readiness-update.zip` into Downloads. Extract it to `Downloads\delai-beta-readiness-update`. Run `Install-DelaiBetaReadiness.ps1`, or paste its complete contents into PowerShell. The script checks both baselines before changing either project, installs both overlays, runs `npm ci`, the complete backend regression chain, existing browser fixtures, frontend tests and the production build. It performs no commit or push.

Existing source changes cause a named stop before overwrite. Do not use force or remove a guard. Send the named file and error if a guard or test fails. Existing unrelated files are preserved. The three live Release 2C/2D/2D.1 supporting modules/tests are required and are never replaced by older snapshot copies.

Each installer prints an external temporary source-backup directory. It supports `--check` and `--rollback <that-directory>` from the same checkout. Rollback refuses files edited after installation. This restores local source only, not database/deployed versions. Installation rolls back its source writes if a write fails midway.

## 2. Apply the database update while old automation is paused

Pause the Render cron service `delai-check-submitted-claims`. Let current work finish. Keep the final-submit and fee flags false.

Copy `scripts/sql/betaReadinessPreflight.sql` from the updated backend into Supabase SQL Editor and run it. It is read-only. The first two results must contain no processing jobs or duplicate active claim/type jobs. The following results show the held claim and consumed approval. If processing or duplicates exist, investigate them; do not mass-reset or delete them to make the migration pass.

Then run the complete file:

```text
supabase/migrations/20261027_beta_readiness.sql
```

The migration is transactional and refuses active processing jobs. It adds tables/columns, fences job RPCs, strengthens fee eligibility and creates private storage buckets. It does not backfill or rewrite historic financial claims/fees, reset approvals or jobs, or generate a submission. It preserves owner reads and moves setup writes behind validated backend routes. The existing authorised pilot owner's membership is retained; no other account or staff access is granted automatically.

Do not run it against the separate leads `DATABASE_URL`; use this project's existing Supabase database. It is intended for the complete existing schema with prior releases applied.

During the coordinated migration/deploy window, leave the cron paused; older browser setup writes are intentionally rejected until the new backend and frontend are live. A source rollback does not reverse the database permissions or the new verified-fee RPCs.

After the migration, from the backend with its existing Supabase environment:

```powershell
node scripts/checkBetaReadiness.js
if ($LASTEXITCODE -ne 0) { throw "Beta schema or paused switches need checking." }
```

This is read-only. It checks the schema/fences, event RPC permission and private buckets. Keep the migration file intact for deployment history; do not replace it with manual claim updates.

## 3. Publish the existing projects in order

After both projects' tests pass and the migration is applied, `Publish-DelaiBetaReadiness.ps1` performs the read-only readiness check, commits only paths named by this update, pushes the backend, waits for its public beta version endpoint, then commits/pushes the frontend. The polling is bounded; if deployment takes longer, rerun after Render is live. It stops if any step fails. It does not change Render/Vercel environment settings or enable any live switch. Review `git diff` first if you have overlapping local edits.

If using your usual manual workflow, publish the backend first and wait for Render Live before publishing the frontend. Render's existing build still needs its Playwright Chromium installation/launch check. Keep the current Render build configuration. Do not replace the build command with a line beginning `&&`.

Use the existing frontend environment values for `VITE_SUPABASE_URL`, `VITE_SUPABASE_ANON_KEY` and the backend URL. No environment file or secret is in this package. `vercel.json` adds route rewrites and response headers for this Vite SPA; it does not move hosting or change domains.

On the deployed Render backend shell:

```bash
node scripts/checkBetaReadiness.js
node scripts/betaOperationsReport.js
```

Check all four paused switches and the held claim independently before running a preparation fixture against a new consenting test journey.

## 4. Resume scheduled monitoring

Change the cron command to:

```bash
node scripts/runBetaAutomation.js
```

Keep its existing backend URL, `CRON_SECRET`, Supabase/email/provider settings and every-five-minute schedule:

```text
*/5 * * * *
```

Then resume it. The new command calls the existing authenticated monitoring route, requests a background worker run and polls its saved run ID. It leaves the existing `checkSubmittedClaims.js` file and Release 2C/2D/2D.1 helpers intact. Failed feed checks are reported; they do not become successful monitoring.

A newly migrated account needs to save its current ticket/journey and explicitly accept claim permission before monitoring is eligible. Invitation alone does not constitute permission or establish actual travel. All future live submission remains separately gated.

## 5. Accounts, email and beta invitations

In Supabase Auth URL Configuration, retain the production site URL and allow the exact production `/home` and `/reset-password` redirects used by signup/password recovery. Verify custom SMTP/deliverability and confirmation/reset emails using a consenting test account. This package did not send a real email or change Auth configuration.

Only invite a confirmed Supabase user UUID. In the Render shell, review first:

```bash
node scripts/manageBetaMember.js --user CONFIRMED_USER_UUID --status active
```

After checking the identity, add `--apply` to enable that specific tester. Use `--status suspended --apply` to pause a participant. This utility checks that the user exists, requires paused submission/fee switches and changes membership only. It does not create authority or grant staff access. Do not paste secrets or full user exports into chat.

Run `betaOperationsReport.js` daily during the private beta and review support/deletion requests. Respond through an agreed support process. Do not mark a deletion request complete until the account and storage cleanup, authentication deletion and any justified retained open-claim/payment records are actually handled. A recorded request is not a completed purge.

Before broader invitations, supply Delai's verified legal operator identity and public support/privacy contact and review the published policy text. No company registration, postal address, retention duration or support email was invented in this package. Password recovery cannot substitute for a reachable support contact when email access is lost.

## 6. Acceptance before 1 December

Use a separate consenting beta account and a fresh eligible journey; do not reuse the held claim. Check:

- Join waiting list, invite the intended account only, signup/confirmation, login/logout and password recovery on the real domain.
- Passenger email/address, ticket price/validity/card and journey setup; revoked/changed permission and suspended membership stop future automation.
- Supported service checks show their actual freshness; travel questions do not repeat already closed sibling candidates.
- Dashboard, claim and Updates show the same current status. Refresh/back/deep links work. Test slow/offline/reconnected requests without assuming an action failed or was submitted.
- Human-verification and uncertain submissions offer no automatic retry. The held claim, consumed approval and blocked job still match the preflight record.
- New private screenshots survive a redeploy and only their owner can retrieve a short-lived link. Do not share personal/payment screenshots publicly.
- A genuine approved operator event source can be tested in staging with receipt/approval/payment fixtures before enabling any source in production. Customer reports and old `paid` labels produce no received-money total or collectible fee.
- iPhone Safari and Android Chrome, home-screen install, keyboard/form behaviour and real email links. Desktop/static viewport fixtures are not physical-device acceptance.

No unattended portal route or API agreement is supplied by this update. Continue the Tracsis/operator enquiry. Do not use CAPTCHA solving as a substitute. Native release work needs an actual native project and device/store testing; an untested web wrapper is not called a finished native app.

## Validation completed here

- 51 policy/final-action checks; 35 account/API checks; 13 worker checks; 27 in-memory PostgreSQL checks, including real SQL migrations/RPCs, idempotency, role restrictions, broad-policy storage isolation, receipt/payment replays, valid/tampered fee batches, fencing and no expired Submit replay.
- 39 frontend routing/presentation/offline-cache checks; existing central status, 20 refresh, 16 human-verification/uncertain and 15 claim-review API checks.
- 21 rendered React cases covering expired/uncertain/security/payment-pending claims, mismatched/stale responses, account controls and required ticket data.
- 44 static responsive fixtures at 320/390/768/1440 px. No horizontal overflow in those fixtures; form inputs meet the checked size constraints.
- Existing 26 confirmation, 15 human-verification and 14 address Chromium fixtures. Synthetic pages only; no challenge/token interaction and no operator request.
- All 14 available existing backend regression scripts passed. The supporting source snapshot lacks Release 2C, 2D and 2D.1 helper/test files. They are preserved and the installer script runs the complete current chain on your actual checkout before any publish.
- Frontend Vite 8.0.10 production build and generated static service worker passed. Backend lockfile dry-run adds only the pinned test dependency.

Installer test results and exact file hashes are in `VALIDATION.md` and each `BETA_READINESS_MANIFEST.json`. No production database mutation, operator submission, email, fee collection or native build was performed during this validation.
