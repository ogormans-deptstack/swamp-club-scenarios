/**
 * AWS helpers shared by the audit fetch behaviors: error wrapping and
 * pagination guards. Helper module: no `behavior` export.
 *
 * Credentials always come from the SDK default provider chain
 * (AWS_PROFILE, SSO, instance/assumed role). No behavior accepts keys as input.
 */
import { redactText } from "../_shared/redact.ts";

/** Upper bound on pages per paginated call, so a bad token can never loop forever. */
export const MAX_PAGES = 500;

const AUTH_ERROR =
  /(Credential|ExpiredToken|UnrecognizedClient|AccessDenied|Unauthorized|InvalidClientTokenId|SignatureDoesNotMatch|AuthFailure)/i;

const CREDENTIALS_HINT =
  " Hint: credentials come from the AWS SDK default chain. Set AWS_PROFILE (e.g. swamp-audit-ro; run `aws login --profile swamp-admin` if the session expired) " +
  "or run under a role that allows the read-only permission named above.";

/** Builds a fail-fast error naming the operation and scope, with secrets redacted. */
export function awsError(
  operation: string,
  scope: string,
  err: unknown,
): Error {
  const e = err as { name?: string; message?: string };
  const name = e?.name ?? "Error";
  const message = e?.message ?? String(err);
  const hint = AUTH_ERROR.test(`${name} ${message}`) ? CREDENTIALS_HINT : "";
  return new Error(
    redactText(`${operation} failed in ${scope}: ${name}: ${message}.${hint}`),
  );
}

/** Throws if pagination repeats a token or runs past MAX_PAGES. */
export function assertNextPage(
  operation: string,
  scope: string,
  seen: ReadonlySet<string>,
  token: string,
): void {
  if (seen.has(token) || seen.size >= MAX_PAGES) {
    throw new Error(
      `${operation} pagination did not terminate in ${scope} (token repeated or > ${MAX_PAGES} pages)`,
    );
  }
}
