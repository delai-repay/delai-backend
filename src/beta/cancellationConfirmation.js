import { isCancelledService } from '../delays/journeyDisruptionRouting.js';
import { CANCELLATION_RESPONSES } from '../shared/cancellationConfirmation.js';
import { evaluateGreaterAngliaClaimDeadline } from '../claims/claimDeadlinePolicy.js';

export async function checkCancellationResponse({userId, row, response, acknowledged, activeMember, confirmationState, now = new Date()}) {
  if (!CANCELLATION_RESPONSES.includes(response)) return null;
  await activeMember(userId);
  if (response === 'abandoned' && acknowledged !== true) {
    const error = new Error('Confirm that you did not travel any part of this journey before saving abandonment.'); error.status = 400; throw error;
  }
  const refuse = (message, code = 'cancellation_response_unavailable') => {
    const error = new Error(message); error.status = 409; error.code = code; throw error;
  };
  if (!isCancelledService(row.service_status)) refuse('This service is no longer recorded as cancelled. Refresh Home before answering.');
  const expected = response === 'abandoned' ? 'abandoned' : response === 'other_service' ? 'travelled' : 'not_travelled';
  const answered = row.passenger_confirmation_status === (response === 'abandoned' ? 'confirmed' : 'rejected');
  if (answered && row.journey_outcome === expected) return {outcome: expected, repeated: true,
    repairAllowed: evaluateGreaterAngliaClaimDeadline({serviceDate:row.service_date || row.delay_date,now}).eligible};
  if (row.passenger_confirmation_status !== 'pending') refuse('This journey already has a response. Refresh Home before making a correction.');
  const decision = confirmationState(row, {requireCandidateRank: false});
  if (decision.state !== 'cancellation' || decision.outcomeActionable !== true) {
    refuse(decision.message, decision.reason);
  }
  return {outcome: expected, repeated: false};
}
