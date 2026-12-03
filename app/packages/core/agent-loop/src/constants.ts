/** Shared agent-loop scheduler defaults.
 * @module dsh-agent-loop/constants
 */

/** Default maximum in-flight parallel-safe calls per agent step. */
export const DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10

/**
 * Same-step resamples allowed after a provider-side format failure
 * ({@link code} `MALFORMED_RESPONSE` / `EMPTY_RESPONSE`).
 *
 * Both failures surface before tool dispatch, so the step has no side effects
 * yet; resampling costs one request and no duplicated writes. One retry
 * recovers the common case (a malformed tool-argument literal) without hiding
 * a model that reproduces the same fault, which would burn requests forever.
 */
export const MAX_STREAM_RECOVERY_RETRIES = 1
