import { createHash } from 'node:crypto';

export const MAX_AMOUNT = 1_000_000_000_000;
export const MAX_ATTEMPTS = 4;
export const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
export const retryDelay = (attempt: number): number => 1000 * 2 ** (attempt - 1);
export type Job = { paymentId: string; attempt: number };
export const isTerminal = (status: string): boolean => status === 'SUCCEEDED' || status === 'FAILED';
export function isJob(value: unknown): value is Job {
  if (!value || typeof value !== 'object') return false;
  const j = value as Job;
  return typeof j.paymentId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(j.paymentId)
    && Number.isInteger(j.attempt) && j.attempt >= 1 && j.attempt <= MAX_ATTEMPTS;
}
export function shouldSimulateFailure(id: string, reference: string, amount: bigint, attempt: number, enabled: boolean): boolean {
  if (!enabled) return false;
  if (reference.toUpperCase().includes('FAIL')) return true;
  const probability = Math.min(0.65, Math.max(0, (Number(amount) - 1000) / 100_000));
  const sample = parseInt(sha256(`${id}:${attempt}`).slice(0, 8), 16) / 2 ** 32;
  return sample < probability;
}
export class SimulatedTechnicalError extends Error {}
export function isTechnical(error: unknown): boolean {
  if (error instanceof SimulatedTechnicalError) return true;
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: string; errorCode?: string; meta?: { code?: string } };
  return ['P1001','P1002','P1008','P1017','P2024','P2028','P2034'].includes(e.code ?? e.errorCode ?? '') ||
    ['40001','40P01','55P03','57014','08006'].includes(e.meta?.code ?? '');
}
