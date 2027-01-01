import { setTimeout as wait } from 'node:timers/promises';
import { getUkCalendarDate } from '../claims/claimDeadlinePolicy.js';
import { isoDay, station } from '../shared/betaPolicy.js';

const API = 'https://api1.raildata.org.uk/1010-historical-service-performance-_hsp_v1/api/v1/';
export const HSP_ACTUAL_ARRIVAL_SOURCE = 'national_rail_hsp_actual_arrival';
export const HSP_PILOT_DELAY_MINUTES = 15;
const RID = /^\d{15}$/;
const OPERATOR = 'LE';
const trim = value => typeof value === 'string' ? value.trim() : '';
const code = value => trim(value).toUpperCase();

export function hspClock(value) {
  let time = trim(value);
  if (Number.isInteger(value) && value >= 0 && value <= 2359) time = String(value).padStart(4, '0');
  if (/^\d{3}$/.test(time)) time = `0${time}`;
  const match = /^([01]\d|2[0-3]):?([0-5]\d)(?::00)?$/.exec(time);
  return match ? `${match[1]}:${match[2]}` : null;
}

const minutes = clock => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));
const compact = minute => String(Math.floor(minute / 60)).padStart(2, '0') + String(minute % 60).padStart(2, '0');

export function parseHspPilotJourney(input, now = new Date()) {
  const date = isoDay(input?.date);
  const from = station(code(input?.from));
  const to = station(code(input?.to));
  const departure = hspClock(input?.departure);
  const today = getUkCalendarDate(now);
  // Historical dates only; the pilot deliberately excludes overnight journeys.
  if (!date || date >= today || !from || !to || from.crs === to.crs || !departure || departure < '05:00' || departure > '22:30') return null;
  const weekday = new Date(`${date}T12:00:00Z`).getUTCDay();
  return { date, from, to, departure, days: weekday === 0 ? 'SUNDAY' : weekday === 6 ? 'SATURDAY' : 'WEEKDAY' };
}

function arrivalDifference(departure, scheduled, observed) {
  if (!departure || !scheduled || !observed) return null;
  const start = minutes(departure);
  const planned = minutes(scheduled);
  const actual = minutes(observed);
  // This pilot leg is direct. Leave midnight rollover and implausible timings for review.
  if (planned <= start || planned - start > 150 || actual <= start || actual - start > 360) return null;
  return actual - planned;
}

// Applies to the stored HSP source only. An estimated or departure time cannot stand in for the destination arrival.
export function isHspPilotDelayEvidence(row) {
  if (row?.source !== HSP_ACTUAL_ARRIVAL_SOURCE || row.service_status !== 'delayed' ||
      !/^hsp:\d{15}$/.test(row.service_identifier || '')) return false;
  const delay = arrivalDifference(hspClock(row.scheduled_departure_time), hspClock(row.scheduled_arrival_time), hspClock(row.actual_arrival_time));
  return delay !== null && delay >= HSP_PILOT_DELAY_MINUTES && row.delay_minutes === delay;
}

function chooseTrain(metrics, journey) {
  if (code(metrics?.header?.from_location) !== journey.from.crs || code(metrics?.header?.to_location) !== journey.to.crs || !Array.isArray(metrics?.Services)) {
    return { status: 'unexpected_metrics_response' };
  }
  const exact = new Map();
  for (const row of metrics.Services) {
    const attributes = row?.serviceAttributesMetrics;
    if (code(attributes?.toc_code) !== OPERATOR || hspClock(attributes?.gbtt_ptd) !== journey.departure) continue;
    const scheduledArrival = hspClock(attributes.gbtt_pta);
    const rids = attributes.rids;
    // The summary names the train endpoints, not necessarily the passenger's stops.
    // Its only role here is to identify one RID for the later stop-by-stop check.
    if (!scheduledArrival || !Array.isArray(rids) || rids.length !== 1 || !RID.test(trim(rids[0]))) return { status: 'ambiguous_departure' };
    const rid = trim(rids[0]);
    exact.set(`${rid}:${scheduledArrival}`, { rid, scheduledArrival });
  }
  if (!exact.size) return { status: 'no_matching_service' };
  if (exact.size !== 1) return { status: 'ambiguous_departure' };
  return { status: 'selected', train: exact.values().next().value };
}

function cancelled(row) {
  return [row?.cancelled, row?.is_cancelled, row?.isCancelled].some(value => value === true || code(value) === 'TRUE');
}

function verifyTrain(details, journey, train) {
  const d = details?.serviceAttributesDetails;
  if (d?.rid !== train.rid || d.date_of_service !== journey.date || code(d.toc_code) !== OPERATOR || !Array.isArray(d.locations)) {
    return { status: 'service_details_mismatch' };
  }
  const boarding = d.locations.flatMap((stop, index) => code(stop?.location) === journey.from.crs ? [index] : []);
  const destination = d.locations.flatMap((stop, index) => code(stop?.location) === journey.to.crs ? [index] : []);
  if (boarding.length !== 1 || destination.length !== 1 || boarding[0] >= destination[0]) return { status: 'service_stops_mismatch' };
  const from = d.locations[boarding[0]], to = d.locations[destination[0]];
  if (hspClock(from.gbtt_ptd) !== journey.departure || hspClock(to.gbtt_pta) !== train.scheduledArrival) return { status: 'service_stops_mismatch' };
  if (cancelled(d) || cancelled(from) || cancelled(to)) return { status: 'cancelled_service_not_supported' };
  const recordedArrival = hspClock(to.actual_ta);
  if (!recordedArrival) return { status: 'no_recorded_arrival' };
  const delayMinutes = arrivalDifference(journey.departure, train.scheduledArrival, recordedArrival);
  if (delayMinutes === null) return { status: 'arrival_times_need_review' };
  return { status: 'recorded_arrival_verified', evidence: {
    source: HSP_ACTUAL_ARRIVAL_SOURCE, operator_code: OPERATOR, rid: train.rid,
    service_date: journey.date, from_crs: journey.from.crs, to_crs: journey.to.crs,
    scheduled_departure: journey.departure, scheduled_arrival: train.scheduledArrival,
    actual_destination_arrival: recordedArrival, delay_minutes: delayMinutes,
    threshold_met: delayMinutes >= HSP_PILOT_DELAY_MINUTES,
  } };
}

export function createNationalRailHspClient({ env = process.env, fetchImpl = fetch, pause = wait, now = () => new Date() } = {}) {
  async function request(operation, payload) {
    const key = trim(env.NATIONAL_RAIL_HSP_API_KEY);
    if (!key) return { status: 'hsp_key_missing' };
    if (!/^[\x21-\x7e]{1,512}$/.test(key)) return { status: 'hsp_key_invalid_format' };
    try {
      const response = await fetchImpl(API + operation, {
        method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20000),
        headers: { 'x-apikey': key, Accept: 'application/json', 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok) {
        const status = [401, 403].includes(response.status) ? 'hsp_access_denied' : response.status === 429 ? 'hsp_rate_limited' :
          response.status >= 300 && response.status < 400 ? 'hsp_redirect_rejected' : 'hsp_http_error';
        return { status, http_status: response.status };
      }
      try { return { status: 'ok', document: await response.json() }; }
      catch { return { status: 'hsp_unreadable_response' }; }
    } catch (error) {
      return { status: error?.name === 'TimeoutError' || error?.name === 'AbortError' ? 'hsp_timeout' : 'hsp_unavailable' };
    }
  }

  async function getRecordedArrival(input) {
    const journey = parseHspPilotJourney(input, now());
    if (!journey) return { status: 'invalid_pilot_journey' };
    const start = minutes(journey.departure);
    const metrics = await request('serviceMetrics', {
      from_loc: journey.from.crs, to_loc: journey.to.crs, from_time: compact(start - 5), to_time: compact(start + 6),
      from_date: journey.date, to_date: journey.date, days: journey.days,
    });
    if (metrics.status !== 'ok') return { ...metrics, stage: 'metrics' };
    const selected = chooseTrain(metrics.document, journey);
    if (selected.status !== 'selected') return { status: selected.status, stage: 'metrics' };
    await pause(1200);
    const details = await request('serviceDetails', { rid: selected.train.rid });
    if (details.status !== 'ok') return { ...details, stage: 'details' };
    return verifyTrain(details.document, journey, selected.train);
  }
  return { getRecordedArrival };
}
