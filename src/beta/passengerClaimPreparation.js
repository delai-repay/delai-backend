import { isPassengerClaimHandoffMode } from './passengerClaimHandoff.js';
import { HSP_ACTUAL_ARRIVAL_SOURCE } from '../delays/nationalRailHspClient.js';
import { station } from '../shared/betaPolicy.js';

export function isPassengerPreparationOnly(env, claim, delay) {
  if (!claim?.user_id || !claim.detected_delay_id || delay?.user_id !== claim.user_id || delay.id !== claim.detected_delay_id) return false;
  // Rows from the supervised historical pilot stay preparation-only if global switches change later.
  if (delay.source === HSP_ACTUAL_ARRIVAL_SOURCE) return true;
  if ((claim.compensation_route && claim.compensation_route !== 'delay_repay') ||
      (delay.compensation_route && delay.compensation_route !== 'delay_repay')) return false;
  const from = station(delay.origin_station)?.crs;
  const to = station(delay.destination_station)?.crs;
  if (!((from === 'HAP' && to === 'LST') || (from === 'LST' && to === 'HAP'))) return false;
  // Reuse the send/fee lock checks independently of whether the review UI is visible.
  return isPassengerClaimHandoffMode({ ...env, BETA_PASSENGER_HANDOFF_ENABLED: 'true' }, {
    claim_type: claim.claim_type, detected_delays: delay,
  });
}

export function isNewPassengerDraft(claim, delay) {
  return claim.status === 'draft' && claim.submission_status === 'not_started' &&
    delay.passenger_confirmation_status === 'confirmed' &&
    !claim.submission_source && !claim.submission_attempted_at && !claim.submission_error &&
    !claim.operator_reference && !claim.submitted_at && !claim.receipt_status && !claim.outcome &&
    (!claim.decision_status || claim.decision_status === 'unknown') &&
    (!claim.compensation_payment_status || claim.compensation_payment_status === 'unverified') &&
    (!claim.payment_status || claim.payment_status === 'not_paid') &&
    !claim.payment_evidence_id && !claim.payment_verified_at && !(Number(claim.compensation_amount) > 0);
}
