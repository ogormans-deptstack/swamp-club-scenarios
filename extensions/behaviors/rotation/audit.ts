/**
 * Audit trail entries, ported from the POC's AuditEntry/logAudit. Every entry
 * is redacted on creation and lists are only ever extended by copy.
 */
import { redactDeep } from "../_shared/redact.ts";
import type { AuditEntry } from "./types.ts";

export function auditEntry(
  action: string,
  status: AuditEntry["status"],
  details: Record<string, unknown> = {},
  knownSecrets: readonly string[] = [],
  now: () => Date = () => new Date(),
): AuditEntry {
  return {
    timestamp: now().toISOString(),
    action,
    status,
    details: redactDeep(details, knownSecrets),
    redacted: true,
  };
}

export function appendAudit(
  log: readonly AuditEntry[],
  entry: AuditEntry,
): readonly AuditEntry[] {
  return [...log, entry];
}
