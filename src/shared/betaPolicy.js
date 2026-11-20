// Portable policy shared verbatim by delai-backend and delai-site.
export const BETA_POLICY_VERSION = "delai-beta-2026-10-27-v1";
export const AUTHORITY_VERSION = "automatic-claims-2026-10-27-v1";
export const FEE_TERMS_VERSION = "delai-success-fee-10-2026-10-27-v1";
export const TICKET_TYPES = Object.freeze(["Daily ticket", "Weekly season ticket", "Monthly season ticket", "Annual season ticket", "Flexi season ticket", "Other"]);
export const PILOT_STATIONS = Object.freeze([
  { name: "London Liverpool Street", crs: "LST" },
  { name: "Hatfield Peverel", crs: "HAP" },
]);
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function clean(value) { return typeof value === "string" ? value.trim() : ""; }
export function operatorKey(value) { return clean(value).toLowerCase().replace(/&/g,"and").replace(/[^a-z0-9]+/g,"_").replace(/^_|_$/g,""); }
export function moneyToPence(value, { max = 10000000 } = {}) {
  const text = typeof value === "number" && Number.isFinite(value) ? String(value) : clean(value);
  if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(text)) return null;
  const [pounds, decimals = ""] = text.split(".");
  const result = Number(pounds) * 100 + Number(decimals.padEnd(2,"0"));
  return Number.isSafeInteger(result) && result > 0 && result <= max ? result : null;
}
export function isoDay(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value || "")) return null;
  const date = new Date(value + "T12:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0,10) === value ? value : null;
}
export function londonDay(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {timeZone:"Europe/London",year:"numeric",month:"2-digit",day:"2-digit"}).format(now);
}
export function station(value) { return PILOT_STATIONS.find(s => s.crs === value || s.name.toLowerCase() === clean(value).toLowerCase()) || null; }
export function validateTicketInput(input, { now = new Date(), allowExpired = false } = {}) {
  const errors = [];
  const from = station(input.origin_station), to = station(input.destination_station);
  const amountPence = moneyToPence(input.ticket_cost ?? input.cost ?? input.purchase_price);
  const fromDate = isoDay(input.valid_from || input.ticket_start_date);
  const untilDate = isoDay(input.valid_until || input.ticket_end_date);
  if (operatorKey(input.operator) !== "greater_anglia") errors.push("The current submission pilot supports Greater Anglia. Other operators can join the waiting list.");
  if (!from || !to || from.crs === to.crs) errors.push("Choose the two supported pilot stations.");
  if (!TICKET_TYPES.includes(input.ticket_type)) errors.push("Choose a ticket type.");
  if (!amountPence) errors.push("Enter the ticket cost you paid, to the nearest penny.");
  if (!fromDate || !untilDate || untilDate < fromDate) errors.push("Enter valid ticket dates, with expiry on or after the start date.");
  if (!allowExpired && fromDate && fromDate > londonDay(now)) errors.push("This ticket has not started yet. Monitoring becomes ready when it is valid.");
  if (!allowExpired && untilDate && untilDate < londonDay(now)) errors.push("This ticket has expired. Add your current ticket to resume monitoring.");
  const isSeason = /season/i.test(input.ticket_type || "");
  if (isSeason && !/^[a-z0-9 -]{5,40}$/i.test(clean(input.smartcard_number))) errors.push("Enter the smartcard number for your season ticket.");
  if (input.ticket_type === "Daily ticket" && !/^[a-z0-9 -]{3,80}$/i.test(clean(input.ticket_reference))) errors.push("Enter the booking reference for your daily ticket.");
  return { valid: errors.length === 0, errors, value: {
    operator: "Greater Anglia", origin_station: from?.name || "", destination_station: to?.name || "",
    origin_crs: from?.crs || "", destination_crs: to?.crs || "", ticket_type: input.ticket_type,
    ticket_cost: amountPence ? amountPence / 100 : null, valid_from: fromDate, valid_until: untilDate,
    smartcard_number: isSeason ? clean(input.smartcard_number) : "", ticket_reference: input.ticket_type === "Daily ticket" ? clean(input.ticket_reference) : "",
  }};
}
export function hasVerifiedPayment(claim = {}) {
  return claim.compensation_payment_status === "paid" && claim.outcome === "paid" &&
    UUID.test(claim.payment_evidence_id || "") && Number.isFinite(Date.parse(claim.payment_verified_at || "")) &&
    moneyToPence(claim.compensation_amount) !== null;
}
// A presentation hint for the existing route. It does not establish eligibility
// or assign a deadline to a cancellation/refund case.
export function cancellationCaseKind(claim = {}) {
  if (claim.claim_type === 'cancellation_refund' || claim.compensation_route === 'unused_ticket_refund' || claim.submission_status === 'awaiting_retailer_refund_adapter') return 'refund';
  if (claim.claim_type === 'cancellation_compensation' || claim.compensation_route === 'season_ticket_cancelled_journey' ||
      ['awaiting_cancellation_adapter','cancellation_adapter_ready','cancellation_form_draft_ready','cancellation_executor_blocked'].includes(claim.submission_status)) return 'compensation';
  return null;
}
export function claimLifecycle(claim = {}) {
  const status = claim.submission_status || "";
  const source = claim.submission_source || "";
  const uncertain = [
    "Greater Anglia may have received this claim. Check the operator receipt before another attempt.",
    "Greater Anglia submission may have completed, but no operator reference number could be detected. Manual review is required.",
  ].includes(claim.submission_error) || claim.receipt_status === "uncertain";
  if (uncertain) return "submission_uncertain";
  if (hasVerifiedPayment(claim)) return "paid";
  if (status === "claim_deadline_expired") return "deadline_expired";
  if (claim.compensation_payment_status === "returned") return "needs_follow_up";
  if (claim.decision_status === "rejected") return "rejected";
  if (claim.decision_status === "needs_follow_up") return "needs_follow_up";
  if (claim.decision_status === "approved" || claim.compensation_payment_status === "pending") return "payment_pending";
  if (claim.outcome === "paid" || claim.compensation_amount) return "payment_unverified";
  if (claim.status === "submitted" || status === "submitted") return claim.operator_reference ? "submitted" : "submission_uncertain";
  const cancellationKind = cancellationCaseKind(claim);
  if (cancellationKind && (claim.submitted_at || claim.operator_reference)) return 'submission_uncertain';
  if (source === "greater_anglia_playwright_human_verification_required") return "operator_human_verification_required";
  if (status === "processing") return "processing";
  if (status === "approved_for_submission") return "approval_pending";
  if (cancellationKind && status !== 'awaiting_information') return cancellationKind === 'refund' ? 'retailer_refund_review' : 'cancellation_review';
  if (["awaiting_operator_integration","blocked"].includes(status)) {
    if (source === "greater_anglia_playwright_executor_safety_locked") return "review_ready";
    return source === "greater_anglia_playwright_executor_error" ? "submission_paused" : "operator_pending";
  }
  if (status === "awaiting_information") return "needs_details";
  if (claim.status === "draft") return "draft";
  if (claim.status === "prepared") return "prepared";
  return claim.status === "ready_to_submit" ? "details_saved" : "operator_pending";
}
export function verifiedMoneyTotals(claims = []) {
  return claims.filter(hasVerifiedPayment).reduce((total,claim) => {
    const amount = moneyToPence(claim.compensation_amount);
    const fee = Math.round(amount * 0.1);
    return { compensationPence: total.compensationPence + amount, feePence: total.feePence + fee, retainedPence: total.retainedPence + amount - fee };
  }, { compensationPence: 0, feePence: 0, retainedPence: 0 });
}
export function buildAccountReadiness({ profile, ticket, commute, authority, capability = {}, monitoring, payment, member, now = new Date() } = {}) {
  const missing = [];
  const fields = ["title","full_name","email","address_line_1","town_city","postcode","country"];
  const passengerReady = fields.every(k => clean(profile?.[k])) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile?.email || "");
  if (!passengerReady) missing.push({section:"profile",message:"Complete your passenger details and address."});
  const checkedTicket = validateTicketInput(ticket || {}, {now});
  if (!checkedTicket.valid) missing.push({section:"ticket",message:checkedTicket.errors[0]});
  const commuteReady = !!commute && station(commute.origin_station) && station(commute.destination_station) &&
    commute.origin_station !== commute.destination_station && Array.isArray(commute.travel_days) && commute.travel_days.length > 0 &&
    /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(commute.outbound_time || "") && /^\d{2}:\d{2}-\d{2}:\d{2}$/.test(commute.return_time || "");
  if (!commuteReady) missing.push({section:"journey",message:"Choose your journey, travel days and time windows."});
  const authorityReady = authority?.status === "active" && authority?.version === AUTHORITY_VERSION;
  if (!authorityReady) missing.push({section:"account",message:"Choose your claim permission and notification preferences."});
  const monitorAt = Date.parse(monitoring?.last_success_at || "");
  const monitorFresh = Number.isFinite(monitorAt) && now.getTime() - monitorAt >= -60000 && now.getTime() - monitorAt < 20 * 60000;
  const monitoringState = (commute?.monitoring_paused || monitoring?.status === "paused" || (commute && (!authorityReady || member?.status !== "active"))) ? "paused" : monitoring?.status === "not_scheduled" ? "not_scheduled" :
    monitoring?.status === "error" ? "unavailable" : monitorFresh ? "active" : "not_verified";
  return { version:BETA_POLICY_VERSION, setupComplete:passengerReady && checkedTicket.valid && !!commuteReady && authorityReady,
    passengerReady, ticketReady:checkedTicket.valid, commuteReady:!!commuteReady, authorityReady,
    payoutReady:payment?.payout_account?.configured === true, memberActive:member?.status === "active",
    automaticSubmissionAvailable:capability.unattendedSubmission === true && member?.status === "active" && authorityReady,
    monitoringState, lastCheckedAt:monitoring?.last_success_at || null, missing,
    title: missing.length ? "Finish setting up Delai" : capability.unattendedSubmission === true ? "Your setup is complete" : "Setup complete · submission paused",
  };
}

