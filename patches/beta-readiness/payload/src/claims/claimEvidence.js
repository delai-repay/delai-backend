import { createHmac, timingSafeEqual } from 'node:crypto';
import { UUID, hasVerifiedPayment } from '../shared/betaPolicy.js';

export function reportedOutcomeHint(claim = {}) {
  const text = [claim.operator_response, claim.outcome_notes].filter(v => typeof v === 'string').join(' ').toLowerCase();
  if (!text) return 'no_report';
  if (/not approved|not been approved|no payment|not paid|unpaid|payment pending|pending payment|will be paid|awaiting payment/.test(text)) return 'review_required';
  if (/rejected|declined|not eligible|unsuccessful/.test(text)) return 'possible_rejection';
  if (/please provide|need(?:s)? (?:more|further)|additional information/.test(text)) return 'possible_follow_up';
  return 'review_required';
}

// A text extraction is a review hint only. It must never authorise payment.
export function verifiedOutcome(claim = {}) {
  if (hasVerifiedPayment(claim)) return 'paid';
  if (claim.decision_status === 'rejected') return 'rejected';
  if (claim.decision_status === 'needs_follow_up') return 'needs_follow_up';
  return 'still_waiting';
}

export function parseOperatorEvent(input, sourceKey, now = new Date()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('An event object is required.');
  const eventTypes = ['receipt','approved','rejected','needs_follow_up','payment_pending','paid','returned'];
  const text = (name, max, required = true) => {
    const value = input[name];
    if (typeof value !== 'string' || value.length > max || (required && !value.trim()) || /[\x00-\x1f]/.test(value)) {
      if (!required && (value === null || value === undefined)) return null;
      throw new Error('Invalid event field: ' + name);
    }
    return value.trim();
  };
  if (!UUID.test(input.claim_id || '')) throw new Error('Invalid claim ID.');
  if (!eventTypes.includes(input.event_type)) throw new Error('Invalid event type.');
  if (input.currency !== 'GBP') throw new Error('Only GBP is supported.');
  const at = Date.parse(input.occurred_at);
  if (!Number.isFinite(at) || at > now.getTime() + 300000 || at < now.getTime() - 2 * 366 * 86400000) throw new Error('Invalid event time.');
  const amount = input.amount_pence ?? null;
  if (amount !== null && (!Number.isSafeInteger(amount) || amount <= 0 || amount > 10000000)) throw new Error('Invalid compensation amount.');
  const paymentReference = text('payment_reference',128,false);
  if (input.event_type === 'paid' && (!paymentReference || amount === null)) throw new Error('A paid event requires a payment reference and amount.');
  return { source_key:sourceKey, event_id:text('event_id',128), claim_id:input.claim_id,
    operator_key:text('operator_key',64), event_type:input.event_type, operator_reference:text('operator_reference',100),
    payment_reference:paymentReference, amount_pence:amount, currency:'GBP', occurred_at:new Date(at).toISOString() };
}

export function authenticateOperatorEvent({ rawBody, signature, sourceKey, secrets, timestamp, now = Date.now() }) {
  if (!/^[a-z0-9_]{1,64}$/.test(sourceKey || '')) return false;
  const secret = secrets?.[sourceKey];
  if (typeof secret !== 'string' || secret.length < 32 || !Buffer.isBuffer(rawBody)) return false;
  const time = Number(timestamp);
  if (!Number.isInteger(time) || Math.abs(now - time * 1000) > 300000) return false;
  if (!/^[a-f0-9]{64}$/i.test(signature || '')) return false;
  const expected = createHmac('sha256',secret).update(String(time)+'.').update(rawBody).digest();
  return timingSafeEqual(expected,Buffer.from(signature,'hex'));
}

export async function requireVerifiedClaimPayment(supabase, claim) {
  if (!hasVerifiedPayment(claim)) return false;
  const { data, error } = await supabase.rpc('beta_assert_claim_payment',{p_claim_id:claim.id});
  if (error) throw new Error('Payment evidence could not be checked. Fee collection remains paused.');
  return data === true;
}
