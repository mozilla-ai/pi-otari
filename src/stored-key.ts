/** A stored Otari credential: the key, and the API root it was minted for. */
export interface StoredKey {
  token: string;
  /** The deployment the key authenticates against, when the host recorded one. */
  baseUrl?: string;
}

/**
 * Parse what a host stores for `otari`: a plain key, or the JSON object omp's
 * region login writes, `{"token":"…","baseUrl":"…"}`.
 *
 * A hosted key only authenticates in the region that minted it, so the stored
 * root has to drive discovery the way it already drives requests. A value this
 * does not recognize is sent as the key it looks like, which fails with the
 * gateway's own answer instead of a guess.
 */
export function parseStoredKey(
  value: string | undefined,
): StoredKey | undefined {
  const trimmed = value?.trim();
  if (!trimmed) return undefined;
  if (!trimmed.startsWith("{")) return { token: trimmed };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { token: trimmed };
  }
  if (typeof parsed !== "object" || parsed === null) return { token: trimmed };

  const { token, baseUrl } = parsed as { token?: unknown; baseUrl?: unknown };
  if (typeof token !== "string" || !token.trim()) return { token: trimmed };

  return {
    token: token.trim(),
    ...(typeof baseUrl === "string" && baseUrl.trim()
      ? { baseUrl: baseUrl.trim().replace(/\/+$/, "") }
      : {}),
  };
}
