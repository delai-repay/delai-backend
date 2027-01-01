import { createHash } from 'node:crypto';
import { evaluateGreaterAngliaClaimDeadline } from '../claims/claimDeadlinePolicy.js';
import { HSP_ACTUAL_ARRIVAL_SOURCE, hspClock, isHspPilotDelayEvidence, parseHspPilotJourney } from '../delays/nationalRailHspClient.js';
import { isoDay, operatorKey, station, UUID } from '../shared/betaPolicy.js';
import { isPassengerClaimHandoffMode } from './passengerClaimHandoff.js';

const DAY = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'long' });
const response = (status, evidence, candidateId) => ({
  status, candidate_created: status === 'pending_passenger_confirmation', ...(evidence ? { evidence } : {}),
  ...(candidateId ? { candidate_id: candidateId } : {}),
});

async function rows(query) {
  const { data, error } = await query;
  if (error || !Array.isArray(data)) throw new Error('Pilot state unavailable.');
  return data;
}

function directionFor(commute, journey) {
  const origin = station(commute.origin_station)?.crs;
  const destination = station(commute.destination_station)?.crs;
  if (origin === journey.from.crs && destination === journey.to.crs) return 'outbound';
  if (destination === journey.from.crs && origin === journey.to.crs) return 'return';
  return null;
}

async function loadPilotContext({ beta, db, journey }) {
  const members = await rows(db.from('beta_members').select('user_id').eq('status', 'active').limit(2));
  if (members.length !== 1 || !UUID.test(members[0].user_id || '')) return { status: 'pilot_account_not_isolated' };
  const userId = members[0].user_id;
  const eligible = await beta.eligibleMonitoringCommutes();
  const commutes = eligible.filter(commute => commute.user_id === userId);
  if (commutes.length !== 1 || !UUID.test(commutes[0].id || '')) return { status: 'pilot_commute_not_eligible' };
  const { commute, ticket, hash } = await beta.currentScope(userId);
  if (commute?.id !== commutes[0].id || commute.user_id !== userId || commute.monitoring_paused || operatorKey(commute.operator) !== 'greater_anglia') {
    return { status: 'pilot_commute_not_eligible' };
  }
  const direction = directionFor(commute, journey);
  const travelDay = DAY.format(new Date(`${journey.date}T12:00:00Z`));
  if (!direction || !Array.isArray(commute.travel_days) || !commute.travel_days.includes(travelDay)) return { status: 'outside_pilot_journey_scope' };
  const timeWindow = direction === 'outbound' ? commute.outbound_time : commute.return_time;
  const times = /^([0-2]\d:[0-5]\d)\s*-\s*([0-2]\d:[0-5]\d)$/.exec(timeWindow || '');
  const start = hspClock(times?.[1]), end = hspClock(times?.[2]);
  if (!start || !end || start >= end || journey.departure < start || journey.departure > end) return { status: 'outside_pilot_journey_scope' };
  const ticketFrom = station(ticket?.origin_station)?.crs, ticketTo = station(ticket?.destination_station)?.crs;
  const validFrom = isoDay(ticket?.valid_from), validUntil = isoDay(ticket?.valid_until);
  if (ticket?.user_id !== userId || operatorKey(ticket?.operator) !== 'greater_anglia' || ticket?.ticket_type !== 'Annual season ticket' ||
      !((ticketFrom === journey.from.crs && ticketTo === journey.to.crs) || (ticketTo === journey.from.crs && ticketFrom === journey.to.crs)) ||
      !validFrom || !validUntil || validFrom > journey.date || validUntil < journey.date) return { status: 'ticket_not_valid_for_journey' };
  return { status: 'eligible', userId, commuteId: commute.id, direction, timeWindow, hash };
}

function pilotWriteGate(env) {
  if (env.NATIONAL_RAIL_HSP_PILOT_ENABLED !== 'true') return 'hsp_pilot_write_disabled';
  if (!isPassengerClaimHandoffMode({ ...env, BETA_PASSENGER_HANDOFF_ENABLED: 'true' }, {
    claim_type: 'delay_repay', detected_delays: { operator: 'Greater Anglia', service_status: 'delayed' },
  })) return 'submission_or_fee_switch_not_off';
  return null;
}

function candidateKey(userId, journey) {
  // One candidate per owner, service day and direction, even if two Shell runs overlap.
  const id = createHash('sha256').update(['delai-hsp-pilot-v1', userId, journey.date, journey.from.crs, journey.to.crs].join('|')).digest().subarray(0, 16);
  id[6] = (id[6] & 0x0f) | 0x80;
  id[8] = (id[8] & 0x3f) | 0x80;
  const hex = id.toString('hex');
  return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
}

async function findCandidate(db, ctx, journey, id) {
  const candidates = await rows(db.from('detected_delays')
    .select('id,commute_id,direction,origin_station,destination_station')
    .eq('user_id', ctx.userId).or(`service_date.eq.${journey.date},delay_date.eq.${journey.date}`).limit(100));
  const candidate = candidates.find(row => row.id === id ||
    (row.commute_id === ctx.commuteId && row.direction === ctx.direction) ||
    (station(row.origin_station)?.crs === journey.from.crs && station(row.destination_station)?.crs === journey.to.crs));
  return candidate?.id ? { status: 'candidate_already_exists', id: candidate.id } :
    candidates.length >= 100 ? { status: 'existing_candidates_need_review' } : null;
}

// A verified arrival can create an in-app prompt only. It never records a passenger answer,
// accesses the claim table, sends an email or starts an automation job.
export async function runHspPilot({ input, queue = false, db, beta, hsp, env = process.env, now = () => new Date() }) {
  const journey = parseHspPilotJourney(input, now());
  if (!journey) return response('invalid_pilot_journey');
  let ctx, id;
  if (queue) {
    const gate = pilotWriteGate(env);
    if (gate) return response(gate);
    if (!evaluateGreaterAngliaClaimDeadline({ serviceDate: journey.date, now: now() }).eligible) return response('journey_outside_claim_window');
    if (!db || !beta) return response('pilot_database_not_available');
    ctx = await loadPilotContext({ beta, db, journey });
    if (ctx.status !== 'eligible') return response(ctx.status);
    id = candidateKey(ctx.userId, journey);
    const existing = await findCandidate(db, ctx, journey, id);
    if (existing) return response(existing.status, null, existing.id);
  }
  const verified = await hsp.getRecordedArrival(input);
  if (verified.status !== 'recorded_arrival_verified') {
    return { ...response(verified.status), ...(verified.stage ? { stage: verified.stage } : {}), ...(verified.http_status ? { http_status: verified.http_status } : {}) };
  }
  const evidence = verified.evidence;
  if (!queue) return response('recorded_arrival_verified', evidence);
  if (!evidence.threshold_met) return response('below_delay_threshold', evidence);

  // Recheck operator evidence and current permissions after the network request.
  if (evidence.source !== HSP_ACTUAL_ARRIVAL_SOURCE || evidence.operator_code !== 'LE' || evidence.service_date !== journey.date ||
      evidence.from_crs !== journey.from.crs || evidence.to_crs !== journey.to.crs || evidence.scheduled_departure !== journey.departure) {
    return response('service_details_mismatch');
  }
  const gate = pilotWriteGate(env);
  if (gate) return response(gate);
  if (!evaluateGreaterAngliaClaimDeadline({ serviceDate: journey.date, now: now() }).eligible) return response('journey_outside_claim_window');
  const current = await loadPilotContext({ beta, db, journey });
  if (current.status !== 'eligible' || ['userId','commuteId','direction','hash','timeWindow'].some(name => current[name] !== ctx[name])) {
    return response('pilot_permissions_changed');
  }
  const existing = await findCandidate(db, current, journey, id);
  if (existing) return response(existing.status, null, existing.id);

  const candidate = {
    id, user_id: current.userId, commute_id: current.commuteId, operator: 'Greater Anglia',
    origin_station: journey.from.name, destination_station: journey.to.name, direction: current.direction,
    travel_window: current.timeWindow, delay_date: journey.date, service_date: journey.date,
    service_identifier: `hsp:${evidence.rid}`, source: HSP_ACTUAL_ARRIVAL_SOURCE,
    scheduled_departure_time: journey.departure, scheduled_time: journey.departure,
    scheduled_arrival_time: evidence.scheduled_arrival, actual_arrival_time: evidence.actual_destination_arrival,
    actual_time: evidence.actual_destination_arrival, delay_minutes: evidence.delay_minutes,
    service_status: 'delayed', candidate_rank: 1, status: 'awaiting_confirmation',
    passenger_confirmation_status: 'pending', updated_at: now().toISOString(),
  };
  if (!isHspPilotDelayEvidence(candidate)) return response('invalid_recorded_arrival_evidence');
  const { data, error } = await db.from('detected_delays').insert(candidate).select('id').single();
  if (error?.code === '23505') {
    const concurrent = await findCandidate(db, current, journey, id);
    return concurrent ? response(concurrent.status, null, concurrent.id) : response('candidate_conflict');
  }
  if (error || data?.id !== id) throw new Error('Pilot candidate could not be verified.');
  return response('pending_passenger_confirmation', evidence, data.id);
}
