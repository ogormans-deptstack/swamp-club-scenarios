/**
 * Alert routing helpers: dedupe window, message formatting, and the
 * PagerDuty interface. PagerDuty is MOCKED only in this scenario; a real
 * Events API v2 client would implement PagerDutyClient.
 */
import { SEVERITY_ESCALATION } from "./rules.ts";
import type { Severity } from "./types.ts";

export const MAX_MESSAGE_CHARS = 3_000;

export interface PagerDutyEvent {
  readonly routingKey?: string;
  readonly dedupKey: string;
  readonly severity: "critical" | "error" | "warning" | "info";
  readonly summary: string;
  readonly source: string;
}

export interface PagerDutyResult {
  readonly status: "success";
  readonly dedupKey: string;
  readonly mocked: boolean;
}

export interface PagerDutyClient {
  enqueue(event: PagerDutyEvent): Promise<PagerDutyResult>;
}

/** In-memory PagerDuty: records events, never touches the network. */
export function createMockPagerDuty(): PagerDutyClient & {
  readonly events: () => readonly PagerDutyEvent[];
} {
  const sent: PagerDutyEvent[] = [];
  return {
    enqueue(event) {
      sent.push({
        ...event,
        routingKey: event.routingKey ? "[REDACTED]" : undefined,
      });
      return Promise.resolve({
        status: "success",
        dedupKey: event.dedupKey,
        mocked: true,
      });
    },
    events: () => [...sent],
  };
}

export const PD_SEVERITY: Readonly<
  Record<Severity, PagerDutyEvent["severity"]>
> = {
  CRITICAL: "critical",
  HIGH: "error",
  MEDIUM: "warning",
  LOW: "info",
};

export interface PreviousAlert {
  readonly fingerprint: string;
  readonly lastSentAt: string | null;
}

export interface DedupeDecision {
  readonly suppress: boolean;
  readonly reason: string | null;
  readonly lastSentAt: string | null;
}

/** fingerprint -> ISO time it was last delivered. */
export type SentHistory = Readonly<Record<string, string>>;

/** History retention: the largest notification window of any severity. */
export const HISTORY_RETENTION_MS = Math.max(
  ...Object.values(SEVERITY_ESCALATION).map((e) => e.notification_frequency_ms),
);

/**
 * Per-fingerprint send history from the stored alert. Tolerates the old shape
 * (no `sentFingerprints`) by seeding from its single fingerprint/lastSentAt.
 */
export function historyOf(
  prev: (PreviousAlert & { readonly sentFingerprints?: SentHistory }) | null,
): SentHistory {
  if (!prev) return {};
  const legacy = prev.lastSentAt ? { [prev.fingerprint]: prev.lastSentAt } : {};
  return { ...legacy, ...(prev.sentFingerprints ?? {}) };
}

/** Drops unparseable entries and those older than HISTORY_RETENTION_MS (bounded). */
export function pruneHistory(history: SentHistory, nowMs: number): SentHistory {
  return Object.fromEntries(
    Object.entries(history).filter(([, at]) => {
      const ms = Date.parse(at);
      return Number.isFinite(ms) && nowMs - ms < HISTORY_RETENTION_MS;
    }),
  );
}

export function fingerprintOf(
  severity: Severity,
  ruleOrReason: string,
): string {
  return `${severity}:${ruleOrReason}`;
}

/**
 * Suppress when the same fingerprint was delivered within the severity's
 * notification_frequency_ms. A new fingerprint (escalation, different rule)
 * always sends.
 */
export function decideDedupe(
  prev: PreviousAlert | null,
  fingerprint: string,
  severity: Severity,
  nowMs: number,
): DedupeDecision {
  const sentMs = prev?.lastSentAt ? Date.parse(prev.lastSentAt) : NaN;
  if (!prev || prev.fingerprint !== fingerprint || !Number.isFinite(sentMs)) {
    return {
      suppress: false,
      reason: null,
      lastSentAt: prev?.lastSentAt ?? null,
    };
  }
  const windowMs = SEVERITY_ESCALATION[severity].notification_frequency_ms;
  const elapsed = nowMs - sentMs;
  if (elapsed >= 0 && elapsed < windowMs) {
    const nextAt = new Date(sentMs + windowMs).toISOString();
    return {
      suppress: true,
      reason:
        `Duplicate of ${fingerprint} sent at ${prev.lastSentAt}; next allowed after ${nextAt}`,
      lastSentAt: prev.lastSentAt,
    };
  }
  return { suppress: false, reason: null, lastSentAt: prev.lastSentAt };
}

function renderValue(v: unknown): string {
  if (Array.isArray(v)) {
    return v.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(
      ", ",
    );
  }
  return typeof v === "string" ? v : JSON.stringify(v);
}

export function formatMessage(
  severity: Severity,
  reason: string,
  ruleId: string | undefined,
  details: Readonly<Record<string, unknown>>,
): string {
  const lines = [
    `[${severity}] Swamp Club health alert`,
    `Reason: ${reason}`,
    ...(ruleId ? [`Rule: ${ruleId}`] : []),
    ...Object.entries(details)
      .filter(([, v]) =>
        v !== null && v !== undefined && !(Array.isArray(v) && v.length === 0)
      )
      .map(([k, v]) => `${k}: ${renderValue(v)}`),
  ];
  const text = lines.join("\n");
  return text.length > MAX_MESSAGE_CHARS
    ? `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…`
    : text;
}
