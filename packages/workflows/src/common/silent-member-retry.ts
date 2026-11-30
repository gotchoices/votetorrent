/**
 * silent-member-retry.ts — one more try for a control write that failed because a member of the
 * write group never answered.
 *
 * Every Authority phone stores the network, and a control write commits only when every member of
 * its write group answers. A phone whose app was suspended holds the first write after it went
 * silent until Optimystic's request-dial deadline drops it (42.5 s at cadre-core's default link,
 * measured with `vt run stalls-write`, Optimystic#72); the write then fails with a super-majority
 * shortfall. cadre-core's own retries stop after a 10 s budget, so they never re-present that write.
 * By then the write group has shrunk to the members still online, so one more try commits in under a
 * second. Only a shortfall is retried: a rejection, or any other failure, is rethrown untouched.
 */

/** True when `error` (or anything it wraps) reports a super-majority shortfall: nobody rejected, a member did not answer. */
export function isSilentMemberShortfall(error: unknown): boolean {
  const seen = new Set<unknown>()
  const visit = (e: unknown, depth: number): boolean => {
    if (e === null || typeof e !== 'object' || seen.has(e) || depth > 6) return false
    seen.add(e)
    const { name, message, cause, errors } = e as { name?: unknown, message?: unknown, cause?: unknown, errors?: unknown }
    if (name === 'PromiseShortfallError') return true
    if (typeof message === 'string' && /super-?majority/i.test(message) && !/reject/i.test(message)) return true
    if (visit(cause, depth + 1)) return true
    if (Array.isArray(errors)) return errors.some((x) => visit(x, depth + 1))
    return false
  }
  return visit(error, 0)
}

/**
 * Runs `op`; when it fails with a silent-member shortfall, runs it once more and returns or throws
 * that second outcome. `isRetriable` replaces the classifier (tests, or a caller with a better one).
 */
export async function retryOnceAfterSilentMember<T>(
  op: () => Promise<T>,
  options: { isRetriable?: (error: unknown) => boolean } = {}
): Promise<T> {
  const isRetriable = options.isRetriable ?? isSilentMemberShortfall
  try {
    return await op()
  } catch (error) {
    if (!isRetriable(error)) throw error
    return await op()
  }
}
