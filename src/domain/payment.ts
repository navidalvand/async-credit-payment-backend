import { createHash } from 'node:crypto';

// All amounts are positive integer minor units; both requests and balances have this ceiling.

export const MAX_AMOUNT = 1_000_000_000_000;
// Four total attempts (initial attempt plus at most three retries).

export const MAX_ATTEMPTS = 4;

export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
// Retry after 1, 2 and 4 seconds; the outbox persists the resulting due time.

export const retryDelay = (attempt: number): number => 1000 * 2 ** (attempt - 1);
// An attempt is a generation number, not a delivery count: redeliveries retain it.
export type Job = {
  paymentId: string;
  attempt: number;
};

export const isTerminal = (status: string): boolean => status === 'SUCCEEDED' || status === 'FAILED';

/** Treat broker payloads as untrusted input before looking up a payment. */
export function isJob(value: unknown): value is Job {
  if (!value || typeof value !== 'object')
    return false;
  const j = value as Job;
  return typeof j.paymentId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(j.paymentId)
    && Number.isInteger(j.attempt) && j.attempt >= 1 && j.attempt <= MAX_ATTEMPTS;
}

/** Opt-in test policy: deterministic per payment/attempt; larger amounts increase the probability, capped at 65%. */
export function shouldSimulateFailure(id: string, reference: string, amount: bigint, attempt: number, enabled: boolean): boolean {
  if (!enabled)
    return false;
  if (reference.toUpperCase().includes('FAIL'))
    return true;
  const probability = Math.min(0.65, Math.max(0, (Number(amount) - 1000) / 100_000));
  // Stable sampling makes redelivery of the same attempt reproducible.
  const sample = parseInt(sha256(`${id}:${attempt}`).slice(0, 8), 16) / 2 ** 32;
  return sample < probability;
}

export class SimulatedTechnicalError extends Error {
}

/** Retry only known transient database errors and explicit simulation; unknown errors fail closed. */
export function isTechnical(error: unknown): boolean {
  if (error instanceof SimulatedTechnicalError)
    return true;
  if (!error || typeof error !== 'object')
    return false;
  const e = error as {
    code?: string;
    errorCode?: string;
    meta?: {
      code?: string;
    };
  };
  return ['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034'].includes(e.code ?? e.errorCode ?? '') ||
    ['40001', '40P01', '55P03', '57014', '08006'].includes(e.meta?.code ?? '');
}
