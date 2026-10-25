import { SwfteApiError } from '../client.js';
import type { ServerConfig } from '../config.js';

/**
 * Shared behaviour for the environments / review tool families.
 *
 * Two rules live here so every tool applies them the same way:
 *
 * 1. A backend that is switched off answers 404 (SWFTE_SANDBOX_OUTBOX_ENABLED,
 *    SWFTE_SANDBOX_ENVIRONMENTS_ENABLED, swfte.promotion.enabled, review.room.enabled).
 *    That is a capability answer, not a failure, so it becomes a typed
 *    `{ available:false, reason }` result instead of a thrown error.
 * 2. A mutation that changes Live, spends money or destroys an object is
 *    never sent unless the caller passed `confirm:true` (and, where Live or
 *    provisioned capacity is affected, the operator also set SWFTE_ALLOW_DEPLOY=1).
 *    The refusal sends NO request, and has the same shape as `swfte_deploy`.
 */

export type Feature = 'sandbox' | 'promotion' | 'proof' | 'confidence' | 'review' | 'object';

const REASONS: Record<Feature, string> = {
  sandbox: 'sandbox backend not enabled',
  promotion: 'promotion backend not enabled',
  proof: 'proof backend not enabled',
  confidence: 'confidence backend not enabled',
  review: 'review backend not enabled',
  object: 'object not found',
};

export interface Unavailable {
  available: false;
  reason: string;
  status: 404;
  /** The backend's own code (e.g. PROMOTION_DISABLED), so a genuinely missing object is distinguishable. */
  code: string;
  note: string;
}

/** Map a 404 to a typed capability answer; rethrow everything else untouched. */
export async function available<T>(feature: Feature, run: () => Promise<T>): Promise<T | Unavailable> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SwfteApiError && err.status === 404) {
      return {
        available: false,
        reason: REASONS[feature],
        status: 404,
        code: err.code,
        note:
          feature === 'object'
            ? 'The backend answered 404 for this object.'
            : 'The backend answered 404. Either the feature flag is off for this deployment or the named object does not exist; the code field says which when the backend provides one.',
      };
    }
    throw err;
  }
}

export interface Refusal {
  dryRun: true;
  refused: true;
  reason: 'CONFIRMATION_REQUIRED' | 'DEPLOY_DISABLED';
  message: string;
  /** What would have been sent. Nothing was. */
  wouldSend: Record<string, unknown>;
}

/**
 * Gate a mutation. Returns a refusal (and the caller must NOT send a request),
 * or null when the call may proceed.
 */
export function gate(
  input: { confirm?: boolean },
  config: ServerConfig,
  opts: { what: string; wouldSend: Record<string, unknown>; needsAllowDeploy: boolean },
): Refusal | null {
  if (input.confirm !== true) {
    return {
      dryRun: true,
      refused: true,
      reason: 'CONFIRMATION_REQUIRED',
      message: `${opts.what}. Nothing was sent. Re-call with confirm:true once you have reviewed wouldSend.`,
      wouldSend: opts.wouldSend,
    };
  }
  if (opts.needsAllowDeploy && !config.allowDeploy) {
    return {
      dryRun: true,
      refused: true,
      reason: 'DEPLOY_DISABLED',
      message:
        `${opts.what}. This MCP server is configured preview-only. Nothing was sent. ` +
        'Set SWFTE_ALLOW_DEPLOY=1 in the server environment to permit changes to Live, then retry.',
      wouldSend: opts.wouldSend,
    };
  }
  return null;
}

export interface Stale {
  ok: false;
  refused: true;
  reason: 'STALE_CONTENT';
  code: string;
  status: number;
  message: string;
}

/** A backend refusal because the artifact changed since the caller read it. Typed so a model re-reads instead of retrying. */
export async function staleAware<T>(run: () => Promise<T>): Promise<T | Stale> {
  try {
    return await run();
  } catch (err) {
    if (err instanceof SwfteApiError && (err.status === 409 || err.status === 412 || err.status === 422) && /STALE|HASH_MISMATCH|CONTENT_CHANGED/i.test(err.code)) {
      return {
        ok: false,
        refused: true,
        reason: 'STALE_CONTENT',
        code: err.code,
        status: err.status,
        message: 'The artifact changed after you read it. Re-read its current contentHash/version and decide again; do not retry with the old hash.',
      };
    }
    throw err;
  }
}

/** Identifiers go into URL paths; refuse anything that is not a plain id so a model cannot smuggle a path segment. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/;
