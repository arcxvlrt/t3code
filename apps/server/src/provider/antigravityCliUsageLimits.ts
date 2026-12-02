import type {
  ProviderSetupError,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import type * as EffectAcpErrors from "effect-acp/errors";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

const USAGE_CACHE_TTL_MS = 5 * 60 * 1000;
const USAGE_COMMAND_TIMEOUT_MS = 25_000;

interface RawAgyUsageBucket {
  readonly id?: unknown;
  readonly name?: unknown;
  readonly window?: unknown;
  readonly remaining_fraction?: unknown;
  readonly reset_time?: unknown;
}

interface RawAgyUsageGroup {
  readonly name?: unknown;
  readonly buckets?: unknown;
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(0, Math.min(100, value)) * 10) / 10;
}

function validResetIso(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 86_400_000) return undefined;
  return trimmed;
}

function antigravityWindowLabel(bucketId: string, groupName: string, bucketName: string): string {
  switch (bucketId) {
    case "gemini-5h":
      return "Gemini 5h";
    case "gemini-weekly":
      return "Gemini Weekly";
    case "3p-5h":
      return "Claude & GPT 5h";
    case "3p-weekly":
      return "Claude & GPT Weekly";
    default: {
      if (groupName && bucketName) return `${groupName} · ${bucketName}`;
      return bucketName || groupName || bucketId;
    }
  }
}

export function parseAntigravityCliUsageJson(
  stdout: string,
  checkedAt: string,
): ServerProviderUsageLimits | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const command = (parsed as { readonly command?: unknown }).command;
  if (typeof command !== "object" || command === null) return undefined;
  const data = (command as { readonly data?: unknown }).data;
  if (typeof data !== "object" || data === null) return undefined;
  const rawGroups = (data as { readonly groups?: unknown }).groups;
  if (!Array.isArray(rawGroups)) return undefined;

  const windows: ServerProviderUsageWindow[] = [];
  for (const rawGroup of rawGroups as ReadonlyArray<RawAgyUsageGroup>) {
    const groupName = typeof rawGroup?.name === "string" ? rawGroup.name.trim() : "";
    if (!Array.isArray(rawGroup?.buckets)) continue;
    for (const rawBucket of rawGroup.buckets as ReadonlyArray<RawAgyUsageBucket>) {
      const id = typeof rawBucket?.id === "string" ? rawBucket.id.trim() : "";
      if (!id) continue;
      const remaining =
        typeof rawBucket.remaining_fraction === "number" ? rawBucket.remaining_fraction : undefined;
      if (remaining === undefined || !Number.isFinite(remaining)) continue;
      const windowRaw = typeof rawBucket.window === "string" ? rawBucket.window : "";
      const kind: ServerProviderUsageWindow["kind"] =
        windowRaw === "5h" ? "session" : windowRaw === "weekly" ? "weekly" : "other";
      const windowDurationMins =
        windowRaw === "5h" ? 300 : windowRaw === "weekly" ? 10_080 : undefined;
      const bucketName = typeof rawBucket.name === "string" ? rawBucket.name.trim() : "";
      const resetsAt = validResetIso(rawBucket.reset_time);
      windows.push({
        id,
        kind,
        label: antigravityWindowLabel(id, groupName, bucketName),
        usedPercent: clampPercent((1 - remaining) * 100),
        ...(resetsAt !== undefined ? { resetsAt } : {}),
        ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
      });
    }
  }

  if (windows.length === 0) return undefined;
  return {
    checkedAt,
    credentialFingerprint: "antigravity-local",
    windows,
  };
}

interface CachedProbe {
  readonly limits: ServerProviderUsageLimits;
  readonly expiresAt: number;
}

export const makeAntigravityCliUsageProbe = Effect.fn("makeAntigravityCliUsageProbe")(function* (
  options: {
    readonly prepareSpawn: (
      cwd: string,
    ) => Effect.Effect<
      { readonly spawn: AcpSessionRuntime.AcpSpawnInput },
      EffectAcpErrors.AcpError | ProviderSetupError,
      Scope.Scope
    >;
  },
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const cacheRef = yield* Ref.make<CachedProbe | null>(null);
  const probeSemaphore = yield* Semaphore.make(1);

  const clear = Ref.set(cacheRef, null);

  const runProbe = Effect.gen(function* () {
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-usage-" });
    const { spawn } = yield* options.prepareSpawn(cwd);
    const child = yield* spawner.spawn(
      ChildProcess.make(
        spawn.command,
        ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"],
        {
          cwd,
          ...(spawn.env !== undefined ? { env: spawn.env } : {}),
          extendEnv: false,
          shell: false,
        },
      ),
    );
    const [stdout, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
        Stream.runDrain(child.stderr).pipe(Effect.ignore),
      ],
      { concurrency: "unbounded" },
    );
    if (exitCode !== 0) {
      return undefined;
    }
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return parseAntigravityCliUsageJson(stdout, checkedAt);
  }).pipe(Effect.scoped);

  const probe: Effect.Effect<ServerProviderUsageLimits | undefined> = probeSemaphore.withPermits(1)(
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const cached = yield* Ref.get(cacheRef);
      if (cached !== null && cached.expiresAt > now) {
        return cached.limits;
      }
      const resultOption = yield* runProbe.pipe(
        Effect.tapError((error) =>
          Effect.logWarning("Antigravity CLI /usage probe failed", {
            reason: error instanceof Error ? error.message : String(error),
          }),
        ),
        Effect.timeoutOption(USAGE_COMMAND_TIMEOUT_MS),
        Effect.orElseSucceed((): Option.Option<ServerProviderUsageLimits | undefined> => Option.none()),
      );
      const limits = Option.isSome(resultOption) ? resultOption.value : undefined;
      if (limits !== undefined) {
        yield* Ref.set(cacheRef, {
          limits,
          expiresAt: now + USAGE_CACHE_TTL_MS,
        });
        return limits;
      }
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      return {
        checkedAt,
        windows: [],
        unavailable: {
          reason: "probeFailed",
          message: "Could not read Antigravity usage from agy CLI.",
        },
      } satisfies ServerProviderUsageLimits;
    }),
  );

  return { probe, clear };
});

/**
 * Standalone Antigravity CLI `/usage` probe for background `UsageLimitSources` polling so
 * Antigravity quotas appear automatically at startup alongside Claude and Copilot.
 */
export function makeStandaloneAntigravityCliUsageProbe(options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly environment: NodeJS.ProcessEnv;
}) {
  let cached: CachedProbe | null = null;
  const lock = Semaphore.makeUnsafe(1);

  const probe = Effect.fn("makeStandaloneAntigravityCliUsageProbe.probe")(function* (
    binaryPath?: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (cached !== null && cached.expiresAt > now) {
      return cached.limits;
    }
    const command = binaryPath?.trim() || "agy";
    const runProbe = Effect.gen(function* () {
      const child = yield* options.spawner.spawn(
        ChildProcess.make(
          command,
          ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"],
          {
            env: options.environment,
            extendEnv: false,
            shell: false,
          },
        ),
      );
      const [stdout, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.mkString),
          child.exitCode,
          Stream.runDrain(child.stderr).pipe(Effect.ignore),
        ],
        { concurrency: "unbounded" },
      );
      if (exitCode !== 0) {
        return undefined;
      }
      const checkedAt = DateTime.formatIso(yield* DateTime.now);
      return parseAntigravityCliUsageJson(stdout, checkedAt);
    }).pipe(
      Effect.scoped,
      Effect.timeoutOption(USAGE_COMMAND_TIMEOUT_MS),
      Effect.map((option) => (Option.isSome(option) ? option.value : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

    const limits = yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const currentNow = yield* Clock.currentTimeMillis;
        if (cached !== null && cached.expiresAt > currentNow) {
          return cached.limits;
        }
        const probed = yield* runProbe;
        if (probed !== undefined) {
          cached = {
            limits: probed,
            expiresAt: currentNow + USAGE_CACHE_TTL_MS,
          };
        }
        return probed;
      }),
    );
    return limits;
  });

  return { probe };
}
