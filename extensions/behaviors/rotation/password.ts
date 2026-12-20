/**
 * Password generation and safe ALTER USER construction.
 *
 * Postgres utility statements (ALTER ROLE) cannot take bind parameters, so the
 * statement is built as text. To keep the raw password out of that text (and so
 * out of pg logs / pg_stat_statements), we send a client-side computed
 * SCRAM-SHA-256 verifier, exactly like psql's \password does.
 */

/** URL- and RDS-safe characters (RDS forbids / " @ and space). */
export const PASSWORD_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.~";
export const MIN_PASSWORD_LENGTH = 16;
export const MAX_PASSWORD_LENGTH = 256;
const SCRAM_ITERATIONS = 4096;
const SALT_BYTES = 16;

/** Unbiased random password via crypto.getRandomValues + rejection sampling. */
export function generatePassword(length: number): string {
  if (
    !Number.isInteger(length) || length < MIN_PASSWORD_LENGTH ||
    length > MAX_PASSWORD_LENGTH
  ) {
    throw new Error(
      `length must be an integer in [${MIN_PASSWORD_LENGTH}, ${MAX_PASSWORD_LENGTH}]`,
    );
  }
  const n = PASSWORD_ALPHABET.length;
  const limit = 256 - (256 % n);
  const pick = (acc: string): string => {
    if (acc.length >= length) return acc.slice(0, length);
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2));
    const chars = Array.from(bytes).filter((b) => b < limit).map((b) =>
      PASSWORD_ALPHABET[b % n]
    );
    return pick(acc + chars.join(""));
  };
  return pick("");
}

function toB64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}

type Bytes = Uint8Array<ArrayBuffer>;

async function hmacSha256(key: Bytes, message: string): Promise<Bytes> {
  const k = await crypto.subtle.importKey(
    "raw",
    key,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(
    await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(message)),
  );
}

/** RFC 5802/7677 verifier in the format Postgres stores in pg_authid. */
export async function scramSha256Verifier(
  password: string,
  salt: Bytes = crypto.getRandomValues(new Uint8Array(SALT_BYTES)),
): Promise<string> {
  const base = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const salted = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "PBKDF2", hash: "SHA-256", salt, iterations: SCRAM_ITERATIONS },
      base,
      256,
    ),
  );
  const clientKey = await hmacSha256(salted, "Client Key");
  const serverKey = await hmacSha256(salted, "Server Key");
  const storedKey = new Uint8Array(
    await crypto.subtle.digest("SHA-256", clientKey),
  );
  return `SCRAM-SHA-256$${SCRAM_ITERATIONS}:${toB64(salt)}$${
    toB64(storedKey)
  }:${toB64(serverKey)}`;
}

export function quoteIdent(name: string): string {
  if (name.length === 0 || name.length > 63 || name.includes("\0")) {
    throw new Error("invalid Postgres identifier");
  }
  return `"${name.replaceAll('"', '""')}"`;
}

export function quoteLiteral(value: string): string {
  if (value.includes("\\") || value.includes("\0")) {
    throw new Error("refusing to quote a literal containing backslash or NUL");
  }
  return `'${value.replaceAll("'", "''")}'`;
}

export async function buildAlterUserSql(
  username: string,
  newPassword: string,
): Promise<string> {
  const verifier = await scramSha256Verifier(newPassword);
  return `ALTER USER ${quoteIdent(username)} WITH PASSWORD ${
    quoteLiteral(verifier)
  }`;
}
