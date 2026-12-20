/**
 * Mock toggle shared by every behavior.
 *
 * Real AWS / Slack calls happen only when SWAMP_MOCK is explicitly "false".
 * Anything else (unset, "true", typo) means mock — fail safe, never fail open.
 */
export const MOCK_ENV_VAR = "SWAMP_MOCK";

export function isMockMode(
  env: (key: string) => string | undefined = (k) => Deno.env.get(k),
): boolean {
  return env(MOCK_ENV_VAR)?.trim().toLowerCase() !== "false";
}
