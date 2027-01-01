import { evaluateGreaterAngliaClaimDeadline } from '../claims/claimDeadlinePolicy.js';
import { DARWIN_BOARD_SOURCE } from '../delays/nationalRailDarwinClient.js';
import { HSP_ACTUAL_ARRIVAL_SOURCE, isHspPilotDelayEvidence } from '../delays/nationalRailHspClient.js';
import { clean, isoDay, moneyToPence, operatorKey, station, UUID } from '../shared/betaPolicy.js';

const lockNames = [
  'ENABLE_GREATER_ANGLIA_LIVE_SUBMISSION',
  'GREATER_ANGLIA_PLAYWRIGHT_EXECUTOR_ENABLED',
  'GREATER_ANGLIA_FINAL_SUBMIT_ENABLED',
  'GREATER_ANGLIA_CANCELLATION_PLAYWRIGHT_ENABLED',
  'GREATER_ANGLIA_CANCELLATION_FINAL_SUBMIT_ENABLED',
  'ALLOW_SIMULATED_OPERATOR_SUBMISSION',
  'PAYMENTS_FEE_COLLECTION_ENABLED',
  'PAYMENTS_LIVE_COLLECTION_ENABLED',
  'FEE_COLLECTION_AUTOMATIC_RETRY_ENABLED',
];
const preparedStatuses = new Set(['prepared', 'ready_to_submit']);
const ukClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function isPassengerClaimHandoffMode(env, claim) {
  return env.BETA_PASSENGER_HANDOFF_ENABLED === 'true' &&
    lockNames.every(name => ['', 'false'].includes(String(env[name] ?? '').trim().toLowerCase())) &&
    (!claim?.claim_type || claim.claim_type === 'delay_repay') &&
    operatorKey(claim?.detected_delays?.operator) === 'greater_anglia' &&
    claim?.detected_delays?.service_status === 'delayed';
}

function isPilotPair(origin, destination) {
  return (origin?.crs === 'LST' && destination?.crs === 'HAP') ||
    (origin?.crs === 'HAP' && destination?.crs === 'LST');
}

function exactDeparture(value) {
  const match = /^(\d{2}):(\d{2})(?::00)?$/.exec(clean(value));
  return match && Number(match[1]) < 24 && Number(match[2]) < 60
    ? `${match[1]}:${match[2]}` : null;
}

function journeyForHandoff(claim, userId, now) {
  if (!claim || !UUID.test(claim.id || '') || claim.user_id !== userId ||
      !preparedStatuses.has(claim.status) || claim.submission_status !== 'not_started' ||
      (claim.claim_type && claim.claim_type !== 'delay_repay') ||
      (claim.compensation_route && claim.compensation_route !== 'delay_repay') ||
      claim.submitted_at || claim.operator_reference || claim.submission_attempted_at ||
      claim.submission_source || claim.submission_error || claim.receipt_status ||
      claim.outcome || (claim.decision_status && claim.decision_status !== 'unknown') ||
      (claim.compensation_payment_status && claim.compensation_payment_status !== 'unverified') ||
      claim.payment_verified_at || claim.payment_evidence_id || Number(claim.compensation_amount) > 0 ||
      (claim.payment_status && claim.payment_status !== 'not_paid')) return null;

  const delay = claim.detected_delays;
  if (!delay || delay.id !== claim.detected_delay_id || delay.user_id !== userId ||
      operatorKey(delay.operator) !== 'greater_anglia' || delay.service_status !== 'delayed' ||
      (delay.journey_outcome && delay.journey_outcome !== 'travelled') ||
      (delay.compensation_route && delay.compensation_route !== 'delay_repay') ||
      delay.passenger_confirmation_status !== 'confirmed' || !clean(delay.service_identifier) ||
      !Number.isInteger(delay.delay_minutes) || delay.delay_minutes < 15) return null;

  // The previous source label covers both actuals and forecasts. Old rows cannot
  // prove which one was used, even if an arrival time is already stored.
  if (delay.source === DARWIN_BOARD_SOURCE) return null;
  if (delay.source === HSP_ACTUAL_ARRIVAL_SOURCE && !isHspPilotDelayEvidence(delay)) return null;

  const origin = station(delay.origin_station);
  const destination = station(delay.destination_station);
  const departure = exactDeparture(delay.scheduled_departure_time);
  if (!isPilotPair(origin, destination) || !departure ||
      (delay.delay_date && delay.service_date && delay.delay_date !== delay.service_date)) return null;

  const deadline = evaluateGreaterAngliaClaimDeadline({ serviceDate: delay.service_date || delay.delay_date, now });
  if (!deadline.eligible || deadline.serviceDate > deadline.currentDate ||
      (deadline.serviceDate === deadline.currentDate && departure > ukClock.format(now))) return null;
  const recordedDeadline = claim.submission_deadline_date ? isoDay(claim.submission_deadline_date) : deadline.deadlineDate;
  if (!recordedDeadline || recordedDeadline < deadline.currentDate) return null;

  return {
    from: origin.name, to: destination.name, date: deadline.serviceDate, departure,
    deadline: recordedDeadline < deadline.deadlineDate ? recordedDeadline : deadline.deadlineDate,
  };
}

function ticketForHandoff(ticket, userId, serviceDate) {
  if (!ticket || ticket.user_id !== userId || operatorKey(ticket.operator) !== 'greater_anglia' ||
      ticket.ticket_type !== 'Annual season ticket' ||
      !isPilotPair(station(ticket.origin_crs || ticket.origin_station), station(ticket.destination_crs || ticket.destination_station))) return null;
  const start = isoDay(ticket.valid_from);
  const end = isoDay(ticket.valid_until);
  const pricePence = moneyToPence(ticket.ticket_cost);
  if (!start || !end || start > serviceDate || end < serviceDate || !pricePence) return null;
  return { type: 'Annual season ticket', start, end, price_pence: pricePence };
}

export async function getPassengerClaimHandoff({ supabase, env, claim, userId, history, activeMember, now }) {
  if (!isPassengerClaimHandoffMode(env, claim) ||
      !history.every(rows => Array.isArray(rows) && rows.length === 0)) return null;
  const journey = journeyForHandoff(claim, userId, now);
  if (!journey) return null;

  try {
    await activeMember(userId);
    const related = table => supabase.from(table).select('id').eq('claim_id', claim.id).eq('user_id', userId);
    const [ticket, intents, approvals, jobs] = await Promise.all([
      supabase.from('season_tickets').select('user_id,operator,ticket_type,ticket_cost,origin_crs,destination_crs,origin_station,destination_station,valid_from,valid_until')
        .eq('user_id', userId).maybeSingle(),
      related('beta_submission_intents').limit(1),
      related('claim_submission_approvals').limit(1),
      related('automation_jobs').eq('job_type', 'claim_submit').in('status', ['queued', 'retry', 'processing']).limit(1),
    ]);
    if (ticket.error || [intents, approvals, jobs].some(result => result.error || !Array.isArray(result.data) || result.data.length)) return null;
    const ticketDetails = ticketForHandoff(ticket.data, userId, journey.date);
    if (!ticketDetails) return null;
    // Keep this payload separate from the raw preparation summary: its arrival
    // could be a forecast, and its ticket/profile text can contain identifiers.
    return { version: 1, claim_id: claim.id, operator: 'Greater Anglia', journey, ticket: ticketDetails };
  } catch {
    return null;
  }
}
