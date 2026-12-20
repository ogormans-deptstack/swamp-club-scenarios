/**
 * Secret-safety helpers. Behaviors must never return, log or persist a raw
 * secret; they hash it and redact anything that looks sensitive.
 */

const SENSITIVE_KEY =
  /(secret|password|passwd|token|api[-_]?key|credential|private[-_]?key|session[-_]?token|access[-_]?key)/i;
const SENSITIVE_VALUE_PATTERNS: readonly RegExp[] = [
  /AKIA[0-9A-Z]{16}/g, // AWS access key id
  /ASIA[0-9A-Z]{16}/g, // AWS temporary access key id
  /xox[abprs]-[0-9A-Za-z-]{10,}/g, // Slack tokens
  /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@/g, // connection strings with passwords
];

export const REDACTED = "[REDACTED]";

/** Hex SHA-256 of a string. Safe to log; used to prove a secret changed. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(
    new Uint8Array(digest),
    (b) => b.toString(16).padStart(2, "0"),
  )
    .join("");
}

/** Replaces known secret shapes inside free text. Returns a new string. */
export function redactText(
  text: string,
  knownSecrets: readonly string[] = [],
): string {
  const withKnown = knownSecrets
    .filter((s) => s.length >= 4)
    .reduce((acc, s) => acc.split(s).join(REDACTED), text);
  return SENSITIVE_VALUE_PATTERNS.reduce(
    (acc, re) => acc.replace(re, REDACTED),
    withKnown,
  );
}

/**
 * Deep-copies a value, replacing values under sensitive keys and scrubbing
 * secret shapes from strings. Never mutates the input.
 */
export function redactDeep<T>(
  value: T,
  knownSecrets: readonly string[] = [],
): T {
  if (typeof value === "string") {
    return redactText(value, knownSecrets) as T;
  }
  if (Array.isArray(value)) {
    return value.map((v) => redactDeep(v, knownSecrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [
        k,
        SENSITIVE_KEY.test(k) && typeof v === "string"
          ? REDACTED
          : redactDeep(v, knownSecrets),
      ]),
    ) as T;
  }
  return value;
}
