import { evaluateGreaterAngliaClaimDeadline } from '../claims/claimDeadlinePolicy.js';
import { UUID, station } from '../shared/betaPolicy.js';
import { isCancelledService } from '../delays/journeyDisruptionRouting.js';

export const JOURNEY_CONFIRMATION_VERSION = 'journey-confirmation-2026-11-13-v1';

function departure(value) {
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^([01]\d|2[0-3]):([0-5]\d)(?::[0-5]\d)?$/);
  return match ? `${match[1]}:${match[2]}` : null;
}

function minutes(value) {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && !/^\d+(?:\.\d+)?$/.test(value.trim())) return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 1440 ? number : null;
}

// This is a read/confirmation gate. The existing submission, authority,
// cancellation and uncertain-receipt controls still make their own decisions.
export function journeyConfirmationState(row = {}, {
  now = new Date(), requireCandidateRank = true, allowRejected = false,
} = {}) {
  const operator = String(row.operator || '').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  const serviceDate = typeof (row.service_date || row.delay_date) === 'string'
    ? (row.service_date || row.delay_date).trim() : null;
  const time = departure(row.scheduled_departure_time || row.scheduled_time);
  const delayMinutes = minutes(row.delay_minutes);
  const result = {
    version: JOURNEY_CONFIRMATION_VERSION, state: 'checking', actionable: false,
    reason: 'confirmation_details_incomplete',
    message: 'Delai is checking the service details before asking you to confirm.',
    serviceDate, departureTime: time, delayMinutes, deadlineDate: null,
    checkedAt: now.toISOString(),
  };
  const done = (state, reason, message, actionable = false) => ({ ...result, state, reason, message, actionable });
  if (!['pending', ...(allowRejected ? ['rejected'] : [])].includes(row.passenger_confirmation_status)) {
    return done('closed', 'confirmation_already_answered', 'This journey no longer needs a travel response.');
  }
  if (operator !== 'greateranglia') return result;
  const deadline = evaluateGreaterAngliaClaimDeadline({ serviceDate, now });
  result.deadlineDate = deadline.deadlineDate;
  result.serviceDate = deadline.serviceDate;
  if (!deadline.valid) return result;
  if (deadline.expired) {
    return done('closed', 'confirmation_deadline_expired', 'This journey is outside the operator’s normal claim window.');
  }
  if (deadline.serviceDate > deadline.currentDate) {
    return done('checking', 'confirmation_journey_not_due', 'This service has not taken place yet.');
  }
  const rank = row.candidate_rank;
  const validRank = rank !== null && rank !== undefined && rank !== '' &&
    Number.isInteger(Number(rank)) && Number(rank) > 0;
  const from = station(row.origin_station), to = station(row.destination_station);
  if (!UUID.test(row.id || '') || !UUID.test(row.commute_id || '') ||
      !['outbound', 'return'].includes(row.direction) || !from || !to || from.crs === to.crs ||
      !time || (requireCandidateRank && !validRank)) return result;
  if (isCancelledService(row.service_status)) {
    return {...done('cancellation', 'confirmation_cancelled_outcome', 'Confirm what happened to your whole journey after the cancellation.'), outcomeActionable: true};
  }
  if (/cancel|abandon/i.test(String(row.service_status || ''))) {
    return done('checking', 'confirmation_service_review', 'This disrupted service needs a journey review.');
  }
  if (delayMinutes === null) return result;
  if (delayMinutes < 15) {
    return done('closed', 'confirmation_below_threshold', 'The recorded delay is below the current Delay Repay threshold.');
  }
  return done('ready', 'confirmation_available', 'Confirm only if this was the service you actually travelled on.', true);
}
