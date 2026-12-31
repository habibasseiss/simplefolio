import type { StepOutcome, SyncReport } from "./index";

const MAX_MESSAGE_LENGTH = 300;

/** Drizzle and D1 errors quote SQL, and Drizzle the bound values too. */
function isDatabaseError(error: Error): boolean {
  return "query" in error || /^(Failed query:|D1_ERROR)/.test(error.message);
}

/**
 * An error as one line that is safe to log or show: no stack, no SQL or bound
 * parameters, no URL credentials or query strings.
 */
export function formatSyncError(error: unknown): string {
  if (!(error instanceof Error)) return "Unknown error";
  if (isDatabaseError(error)) return "Database query failed";
  const line = error.message.split("\n", 1)[0] ?? "";
  const clean = line
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#]*@/gi, "$1")
    .replace(/(https?:\/\/[^\s?]+)\?\S*/g, "$1");
  return clean.slice(0, MAX_MESSAGE_LENGTH) || error.name;
}

interface ErrorFields {
  name?: unknown;
  code?: unknown;
  status?: unknown;
  statusCode?: unknown;
  cause?: unknown;
}

const identifier = (value: unknown): string | undefined =>
  typeof value === "string" && /^\w{1,40}$/.test(value) ? value : undefined;

const httpStatusOf = (...values: unknown[]): number | undefined =>
  values.find(
    (value): value is number =>
      typeof value === "number" &&
      Number.isInteger(value) &&
      value >= 100 &&
      value <= 599,
  );

/**
 * Logs only allowlisted identifiers of a failure, never a message (its own or
 * its cause's): a message can name what the user holds.
 */
export function logSyncError(
  event: string,
  error: unknown,
  context: { step?: string; provider?: string; currency?: string } = {},
): void {
  const fields = (error ?? {}) as ErrorFields;
  const cause = (fields.cause ?? {}) as ErrorFields;
  const isDatabase =
    error instanceof Error &&
    (isDatabaseError(error) ||
      (error.cause instanceof Error && isDatabaseError(error.cause)));
  console.error(
    "[sync]",
    JSON.stringify({
      event,
      ...context,
      errorName: error instanceof Error ? error.name : typeof error,
      code: identifier(fields.code),
      httpStatus: httpStatusOf(
        fields.status,
        fields.statusCode,
        fields.code,
        cause.status,
      ),
      causeName: identifier(cause.name),
      causeCode: identifier(cause.code),
      category: isDatabase ? "database" : undefined,
    }),
  );
}

const LABELS = {
  prices: "Prices",
  dividends: "Dividends",
  ptaxSync: "PTAX",
  ptaxBackfill: "PTAX snapshots",
} as const satisfies Record<keyof SyncReport, string>;

function issuesOf<T>(outcome: StepOutcome<T>): readonly string[] {
  switch (outcome.status) {
    case "ok":
      return [];
    case "warning":
      return outcome.warnings;
    case "partial":
      return [...outcome.errors, ...outcome.warnings];
    case "error":
      return [outcome.message];
  }
}

/** Dividend issues are long explanations, so a toast names the symbols only. */
function briefDividendIssues(
  outcome: SyncReport["dividends"],
): readonly string[] {
  switch (outcome.status) {
    case "ok":
    case "error":
      return issuesOf(outcome);
    case "warning":
    case "partial": {
      const { errors, warnings = [] } = outcome.data;
      const symbols = (items: { symbol: string }[]) =>
        items.map(({ symbol }) => symbol).join(", ");
      return [
        ...(errors.length > 0 ? [`could not import ${symbols(errors)}`] : []),
        ...(warnings.length > 0
          ? [`skipped unverified historical payouts for ${symbols(warnings)}`]
          : []),
      ];
    }
  }
}

function briefIssuesOf(
  report: Partial<SyncReport>,
  step: keyof SyncReport,
): readonly string[] {
  if (step === "dividends" && report.dividends) {
    return briefDividendIssues(report.dividends);
  }
  const outcome: StepOutcome<unknown> | undefined = report[step];
  return outcome ? issuesOf(outcome) : [];
}

/** A step that threw, or that could not process some of its items. */
function isFailure<T>(outcome: StepOutcome<T>): boolean {
  switch (outcome.status) {
    case "ok":
    case "warning":
      return false;
    case "partial":
    case "error":
      return true;
  }
}

function dataOf<T>(outcome: StepOutcome<T> | undefined): T | undefined {
  switch (outcome?.status) {
    case "ok":
    case "warning":
    case "partial":
      return outcome.data;
    case "error":
    case undefined:
      return undefined;
  }
}

function countsOf(report: Partial<SyncReport>) {
  return {
    pricesSynced: dataOf(report.prices)?.synced ?? 0,
    dividendsInserted: dataOf(report.dividends)?.inserted ?? 0,
    ptaxSynced: dataOf(report.ptaxSync)?.synced ?? 0,
    snapshotsUpdated: dataOf(report.ptaxBackfill)?.updated ?? 0,
  };
}

/** `issues` has every detail, for logs; `briefIssues` fits in a toast. */
export function summarizeSyncReport(report: Partial<SyncReport>) {
  const issues: string[] = [];
  const briefIssues: string[] = [];
  let failed = false;
  for (const step of Object.keys(LABELS) as (keyof SyncReport)[]) {
    const outcome: StepOutcome<unknown> | undefined = report[step];
    if (!outcome) continue;
    const label = (issue: string) => `${LABELS[step]}: ${issue}`;
    issues.push(...issuesOf(outcome).map(label));
    briefIssues.push(...briefIssuesOf(report, step).map(label));
    failed ||= isFailure(outcome);
  }
  return {
    status: failed ? "error" : issues.length > 0 ? "warning" : "ok",
    issues,
    briefIssues,
    counts: countsOf(report),
  } as const;
}
