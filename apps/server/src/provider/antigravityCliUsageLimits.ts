// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, and Windows needs a junction to link without elevation.
import * as NodeFSP from "node:fs/promises";

import type {
  ProviderSetupError,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as EffectAcpErrors from "effect-acp/errors";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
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
  credentialFingerprint = "antigravity-local",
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
    credentialFingerprint,
    windows,
  };
}

interface CachedProbe {
  readonly limits: ServerProviderUsageLimits;
  readonly expiresAt: number;
}

const ANTIGRAVITY_USAGE_ARGS = [
  "-p",
  "/usage",
  "--output-format",
  "json",
  "--print-timeout",
  "20s",
] as const;

export function antigravityUsageCredentialFingerprint(instanceId?: string): string {
  const trimmed = instanceId?.trim();
  return trimmed ? `antigravity:${trimmed}` : "antigravity-local";
}

const runIsolatedAntigravityUsageProbe = Effect.fn("antigravityCliUsageLimits.runIsolatedProbe")(
  function* (options: {
    readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
    readonly fileSystem?: FileSystem.FileSystem | undefined;
    readonly path?: Path.Path | undefined;
    readonly platform?: NodeJS.Platform | undefined;
    readonly command: string;
    readonly cwd?: string | undefined;
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly profileDirectory?: string | undefined;
    readonly credentialFingerprint: string;
  }) {
    let spawnCwd = options.cwd;
    let spawnEnv = options.env;

    if (options.profileDirectory && options.fileSystem && options.path) {
      const acpDirectory = options.path.join(options.profileDirectory, "antigravity-acp");
      const tokenPath = options.path.join(acpDirectory, "antigravity-oauth-token");
      const hasToken = yield* options.fileSystem
        .exists(tokenPath)
        .pipe(Effect.orElseSucceed(() => false));
      if (!hasToken) {
        return undefined;
      }
      const platform =
        options.platform ?? Option.getOrUndefined(yield* Effect.serviceOption(HostProcess.Platform));
      const isWin32 = platform === "win32";
      // `agy -p /usage` ignores `GEMINI_HOME` and reads `$HOME/.gemini/antigravity-cli`,
      // so isolate HOME per profile with a symlink to the instance's `antigravity-acp` dir.
      const tempHome = yield* options.fileSystem.makeTempDirectoryScoped({
        prefix: "t3-agy-usage-",
      });
      const geminiDir = options.path.join(tempHome, ".gemini");
      const linkPath = options.path.join(geminiDir, "antigravity-cli");
      yield* options.fileSystem.makeDirectory(geminiDir, { recursive: true, mode: 0o700 });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(acpDirectory, linkPath, isWin32 ? "junction" : "dir"),
        catch: (cause) => cause,
      });
      spawnCwd ??= tempHome;
      spawnEnv = {
        ...options.env,
        HOME: tempHome,
        ...(isWin32 ? { USERPROFILE: tempHome } : {}),
      };
    }

    const child = yield* options.spawner.spawn(
      ChildProcess.make(options.command, [...ANTIGRAVITY_USAGE_ARGS], {
        ...(spawnCwd !== undefined ? { cwd: spawnCwd } : {}),
        ...(spawnEnv !== undefined ? { env: spawnEnv } : {}),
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
    if (exitCode !== 0) {
      return undefined;
    }
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    return parseAntigravityCliUsageJson(stdout, checkedAt, options.credentialFingerprint);
  },
  Effect.scoped,
);

export const makeAntigravityCliUsageProbe = Effect.fn("makeAntigravityCliUsageProbe")(function* (
  options: {
    readonly instanceId?: string;
    readonly profileDirectory?: string;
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
  const path = yield* Path.Path;
  const cacheRef = yield* Ref.make<CachedProbe | null>(null);
  const probeSemaphore = yield* Semaphore.make(1);
  const credentialFingerprint = antigravityUsageCredentialFingerprint(options.instanceId);

  const clear = Ref.set(cacheRef, null);

  const runProbe = Effect.gen(function* () {
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-usage-cwd-" });
    const { spawn } = yield* options.prepareSpawn(cwd);
    return yield* runIsolatedAntigravityUsageProbe({
      spawner,
      fileSystem,
      path,
      command: spawn.command,
      cwd,
      env: spawn.env,
      profileDirectory: options.profileDirectory,
      credentialFingerprint,
    });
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
        credentialFingerprint,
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
  readonly fileSystem?: FileSystem.FileSystem | undefined;
  readonly path?: Path.Path | undefined;
}) {
  const cachedByInstance = new Map<string, CachedProbe>();
  const locksByInstance = new Map<string, Semaphore.Semaphore>();

  const instanceLock = (key: string) => {
    let lock = locksByInstance.get(key);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      locksByInstance.set(key, lock);
    }
    return lock;
  };

  const probe = Effect.fn("makeStandaloneAntigravityCliUsageProbe.probe")(function* (input?: {
    readonly instanceId?: string;
    readonly profileDirectory?: string;
    readonly binaryPath?: string;
  }) {
    const cacheKey = input?.instanceId?.trim() || "antigravity-local";
    const credentialFingerprint = antigravityUsageCredentialFingerprint(input?.instanceId);
    const now = yield* Clock.currentTimeMillis;
    const cached = cachedByInstance.get(cacheKey);
    if (cached !== undefined && cached.expiresAt > now) {
      return cached.limits;
    }
    const command = input?.binaryPath?.trim() || "agy";
    const fileSystem =
      options.fileSystem ?? Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
    const path = options.path ?? Option.getOrUndefined(yield* Effect.serviceOption(Path.Path));
    const runProbe = runIsolatedAntigravityUsageProbe({
      spawner: options.spawner,
      fileSystem,
      path,
      command,
      env: {
        ...options.environment,
        AGY_ACP_FORCE_FILE_STORAGE: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      },
      profileDirectory: input?.profileDirectory,
      credentialFingerprint,
    }).pipe(
      Effect.timeoutOption(USAGE_COMMAND_TIMEOUT_MS),
      Effect.map((option) => (Option.isSome(option) ? option.value : undefined)),
      Effect.orElseSucceed(() => undefined),
    );

    const limits = yield* instanceLock(cacheKey).withPermits(1)(
      Effect.gen(function* () {
        const currentNow = yield* Clock.currentTimeMillis;
        const currentCached = cachedByInstance.get(cacheKey);
        if (currentCached !== undefined && currentCached.expiresAt > currentNow) {
          return currentCached.limits;
        }
        const probed = yield* runProbe;
        if (probed !== undefined) {
          cachedByInstance.set(cacheKey, {
            limits: probed,
            expiresAt: currentNow + USAGE_CACHE_TTL_MS,
          });
        }
        return probed;
      }),
    );
    return limits;
  });

  return { probe };
}
