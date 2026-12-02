import type { ServerProviderUsageLimits, ServerProviderUsageWindow } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const COPILOT_USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const COPILOT_USAGE_TIMEOUT_MS = 10_000;

interface RawCopilotQuotaSnapshot {
  readonly percent_remaining?: unknown;
  readonly remaining?: unknown;
  readonly entitlement?: unknown;
  readonly unlimited?: unknown;
}

interface RawCopilotUserResponse {
  readonly login?: unknown;
  readonly copilot_plan?: unknown;
  readonly quota_reset_date_utc?: unknown;
  readonly quota_reset_date?: unknown;
  readonly quota_snapshots?: {
    readonly premium_interactions?: RawCopilotQuotaSnapshot;
    readonly chat?: RawCopilotQuotaSnapshot;
    readonly completions?: RawCopilotQuotaSnapshot;
  };
}

export interface CopilotQuotaSnapshotResult {
  readonly usageLimits: ServerProviderUsageLimits;
  readonly login?: string;
  readonly plan?: string;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function normalizeResetIso(rawUtc: unknown, rawDate: unknown): string | undefined {
  if (typeof rawUtc === "string" && Number.isFinite(Date.parse(rawUtc))) {
    return rawUtc.trim();
  }
  if (typeof rawDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())) {
    return `${rawDate.trim()}T00:00:00.000Z`;
  }
  return undefined;
}

function buildQuotaWindow(
  id: string,
  baseLabel: string,
  snapshot: RawCopilotQuotaSnapshot | undefined,
  resetsAt: string | undefined,
): ServerProviderUsageWindow | undefined {
  if (!snapshot || typeof snapshot !== "object") return undefined;
  if (snapshot.unlimited === true) return undefined;
  const percentRemaining =
    typeof snapshot.percent_remaining === "number" ? snapshot.percent_remaining : undefined;
  if (percentRemaining === undefined || !Number.isFinite(percentRemaining)) return undefined;
  const remaining = typeof snapshot.remaining === "number" ? Math.round(snapshot.remaining) : null;
  const entitlement =
    typeof snapshot.entitlement === "number" ? Math.round(snapshot.entitlement) : null;
  const label =
    remaining !== null && entitlement !== null && entitlement > 0
      ? `${baseLabel} (${remaining}/${entitlement})`
      : baseLabel;
  return {
    id,
    kind: "monthly",
    label,
    usedPercent: clampPercent(100 - percentRemaining),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
  };
}

export function parseCopilotQuotaJson(
  stdout: string,
  checkedAt: string,
): CopilotQuotaSnapshotResult | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const payload = parsed as RawCopilotUserResponse;
  const snapshots = payload.quota_snapshots;
  if (!snapshots || typeof snapshots !== "object") return undefined;

  const resetsAt = normalizeResetIso(payload.quota_reset_date_utc, payload.quota_reset_date);
  const windows: ServerProviderUsageWindow[] = [];
  const premium = buildQuotaWindow(
    "copilot-premium",
    "Premium requests",
    snapshots.premium_interactions,
    resetsAt,
  );
  if (premium) windows.push(premium);
  const chat = buildQuotaWindow("copilot-chat", "Chat", snapshots.chat, resetsAt);
  if (chat) windows.push(chat);
  const completions = buildQuotaWindow(
    "copilot-completions",
    "Completions",
    snapshots.completions,
    resetsAt,
  );
  if (completions) windows.push(completions);

  if (windows.length === 0) {
    windows.push({
      id: "copilot-plan",
      kind: "monthly",
      label: "Unlimited plan",
      usedPercent: 0,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }

  const login = typeof payload.login === "string" && payload.login.trim() ? payload.login.trim() : undefined;
  const plan =
    typeof payload.copilot_plan === "string" && payload.copilot_plan.trim()
      ? payload.copilot_plan.trim()
      : undefined;

  return {
    usageLimits: { checkedAt, windows },
    ...(login !== undefined ? { login } : {}),
    ...(plan !== undefined ? { plan } : {}),
  };
}

interface CachedCopilotQuota {
  readonly result: CopilotQuotaSnapshotResult;
  readonly expiresAt: number;
}

export function makeCopilotUsageProbe(options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly environment: NodeJS.ProcessEnv;
}) {
  const cacheRef = Ref.makeUnsafe<CachedCopilotQuota | null>(null);
  const clear = Ref.set(cacheRef, null);

  const runProbe = Effect.gen(function* () {
    const child = yield* options.spawner.spawn(
      ChildProcess.make("gh", ["api", "/copilot_internal/user"], {
        env: options.environment,
        extendEnv: false,
        shell: false,
      }),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
        Stream.runDrain(child.stderr).pipe(Effect.ignore),
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) return undefined;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return parseCopilotQuotaJson(stdout, checkedAt);
  }).pipe(Effect.scoped);

  const probe: Effect.Effect<CopilotQuotaSnapshotResult | undefined> = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const cached = yield* Ref.get(cacheRef);
    if (cached !== null && cached.expiresAt > now) {
      return cached.result;
    }
    const fetchedOption = yield* runProbe.pipe(
      Effect.timeoutOption(COPILOT_USAGE_TIMEOUT_MS),
      Effect.orElseSucceed((): Option.Option<CopilotQuotaSnapshotResult | undefined> => Option.none()),
    );
    const fetched = Option.isSome(fetchedOption) ? fetchedOption.value : undefined;
    if (fetched !== undefined) {
      yield* Ref.set(cacheRef, {
        result: fetched,
        expiresAt: now + COPILOT_USAGE_CACHE_TTL_MS,
      });
      return fetched;
    }
    return undefined;
  });

  return { probe, clear };
}
