import * as NodeOS from "node:os";

import { OrchestratorMcpFailure, type ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../../config.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import { isWithinRoot } from "../../../workspace/KnownWorkspaces.ts";

export const invalidRequest = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

export const pathDenied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

export const operationError = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

const isGitMetadataSegment = (segment: string): boolean => {
  const upper = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return upper === ".GIT" || upper === "GIT~1";
};

const tryRealPath = (fileSystem: FileSystem.FileSystem, path: Path.Path, candidate: string) =>
  fileSystem.realPath(path.resolve(candidate)).pipe(Effect.option);

export interface AllowedRoots {
  readonly writableRoots: ReadonlyArray<string>;
  readonly imageReadRoots: ReadonlyArray<string>;
}

export const resolveAllowedRoots = Effect.fn("WorkspaceMcp.resolveAllowedRoots")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const config = yield* ServerConfig.ServerConfig;

  const writableSet = new Set<string>();
  const addWritable = Effect.fnUntraced(function* (candidate: string) {
    const resolved = yield* tryRealPath(fileSystem, path, candidate);
    if (Option.isSome(resolved)) writableSet.add(resolved.value);
  });

  const snapshot = yield* projects.snapshot.pipe(
    Effect.mapError((cause) => operationError(`Failed to read projects: ${cause.message}`)),
  );
  for (const project of snapshot.projects) {
    yield* addWritable(project.workspaceRoot);
    for (const folder of project.trackedFolders ?? []) {
      yield* addWritable(folder.path);
    }
    const worktrees = yield* git
      .listWorktreePaths(project.workspaceRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const worktree of worktrees) {
      yield* addWritable(worktree);
    }
  }

  const tmpResolved = yield* tryRealPath(fileSystem, path, "/tmp");
  writableSet.add(Option.getOrElse(tmpResolved, () => "/tmp"));

  const writableRoots = [...writableSet];
  const imageReadSet = new Set<string>(writableRoots);
  for (const candidate of [
    path.join(config.baseDir, "userdata"),
    path.join(NodeOS.homedir(), ".t3", "userdata"),
  ]) {
    const resolved = yield* tryRealPath(fileSystem, path, candidate);
    if (Option.isSome(resolved)) imageReadSet.add(resolved.value);
  }

  return {
    writableRoots,
    imageReadRoots: [...imageReadSet],
  } satisfies AllowedRoots;
});

const isInsideAnyRoot = (
  path: Path.Path,
  resolvedPath: string,
  roots: ReadonlyArray<string>,
): boolean => roots.some((root) => isWithinRoot(path, resolvedPath, root));

export const resolveBaseDirectory = Effect.fn("WorkspaceMcp.resolveBaseDirectory")(function* (input: {
  readonly projectId?: ProjectId | undefined;
  readonly worktreePath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly allowedRoots: ReadonlyArray<string>;
}): Effect.fn.Return<
  {
    readonly baseDir: string | undefined;
    readonly scopedRoots: ReadonlyArray<string>;
  },
  OrchestratorMcpFailure,
  FileSystem.FileSystem | Path.Path | ProjectService.ProjectService | GitVcsDriver.GitVcsDriver
> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const git = yield* GitVcsDriver.GitVcsDriver;

  if (input.projectId !== undefined) {
    const projectOpt = yield* projects
      .getById(input.projectId)
      .pipe(Effect.mapError((cause) => operationError(`Failed to load project: ${cause.message}`)));
    if (Option.isNone(projectOpt)) {
      return yield* invalidRequest(`Project '${input.projectId}' was not found.`);
    }
    const project = projectOpt.value;
    const projectRootOpt = yield* tryRealPath(fileSystem, path, project.workspaceRoot);
    if (Option.isNone(projectRootOpt)) {
      return yield* invalidRequest(
        `Project workspace root '${project.workspaceRoot}' does not exist on disk.`,
      );
    }
    const projectRoots = new Set<string>([projectRootOpt.value]);
    for (const folder of project.trackedFolders ?? []) {
      const folderOpt = yield* tryRealPath(fileSystem, path, folder.path);
      if (Option.isSome(folderOpt)) projectRoots.add(folderOpt.value);
    }
    const worktrees = yield* git
      .listWorktreePaths(project.workspaceRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    for (const worktree of worktrees) {
      const worktreeOpt = yield* tryRealPath(fileSystem, path, worktree);
      if (Option.isSome(worktreeOpt)) projectRoots.add(worktreeOpt.value);
    }
    const projectRootList = [...projectRoots];

    const subRootInput = input.worktreePath ?? input.cwd;
    if (subRootInput === undefined) {
      return { baseDir: projectRootOpt.value, scopedRoots: projectRootList };
    }

    const candidate = path.isAbsolute(subRootInput)
      ? subRootInput
      : path.resolve(projectRootOpt.value, subRootInput);
    const resolvedSubOpt = yield* tryRealPath(fileSystem, path, candidate);
    if (Option.isNone(resolvedSubOpt)) {
      return yield* invalidRequest(`Directory does not exist: ${subRootInput}`);
    }
    if (!isInsideAnyRoot(path, resolvedSubOpt.value, projectRootList)) {
      return yield* pathDenied(
        `Path '${subRootInput}' is outside project '${input.projectId}' and its worktrees.`,
      );
    }
    return { baseDir: resolvedSubOpt.value, scopedRoots: projectRootList };
  }

  const directCwd = input.worktreePath ?? input.cwd;
  if (directCwd === undefined) return { baseDir: undefined, scopedRoots: input.allowedRoots };
  if (!path.isAbsolute(directCwd)) {
    return yield* invalidRequest(
      "Pass `projectId` when using a relative `cwd` or `worktreePath`, or pass an absolute path inside an allowed root.",
    );
  }
  const resolvedOpt = yield* tryRealPath(fileSystem, path, directCwd);
  if (Option.isNone(resolvedOpt)) {
    return yield* invalidRequest(`Directory does not exist: ${directCwd}`);
  }
  if (!isInsideAnyRoot(path, resolvedOpt.value, input.allowedRoots)) {
    return yield* pathDenied(`Directory '${directCwd}' is outside allowed workspace roots.`);
  }
  return { baseDir: resolvedOpt.value, scopedRoots: input.allowedRoots };
});

export const resolveExistingPath = Effect.fn("WorkspaceMcp.resolveExistingPath")(function* (input: {
  readonly targetPath?: string | undefined;
  readonly baseDir?: string | undefined;
  readonly allowedRoots: ReadonlyArray<string>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  let candidate: string;
  if (input.targetPath === undefined || input.targetPath.trim() === "") {
    if (input.baseDir === undefined) {
      return yield* invalidRequest(
        "Pass `projectId`, `worktreePath`, or an absolute `path` inside an allowed root.",
      );
    }
    candidate = input.baseDir;
  } else if (path.isAbsolute(input.targetPath)) {
    candidate = path.resolve(input.targetPath);
  } else {
    if (input.baseDir === undefined) {
      return yield* invalidRequest(
        `Relative path '${input.targetPath}' requires \`projectId\` or \`worktreePath\`, or pass an absolute path.`,
      );
    }
    candidate = path.resolve(input.baseDir, input.targetPath);
  }

  const resolvedOpt = yield* tryRealPath(fileSystem, path, candidate);
  if (Option.isNone(resolvedOpt)) {
    return yield* invalidRequest(`Path does not exist: ${candidate}`);
  }
  if (!isInsideAnyRoot(path, resolvedOpt.value, input.allowedRoots)) {
    return yield* pathDenied(`Path '${resolvedOpt.value}' is outside allowed roots.`);
  }
  return resolvedOpt.value;
});

export const resolveWritableFilePath = Effect.fn("WorkspaceMcp.resolveWritableFilePath")(
  function* (input: {
    readonly targetPath: string;
    readonly baseDir?: string | undefined;
    readonly writableRoots: ReadonlyArray<string>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const candidate = path.isAbsolute(input.targetPath)
      ? path.resolve(input.targetPath)
      : input.baseDir !== undefined
        ? path.resolve(input.baseDir, input.targetPath)
        : undefined;
    if (candidate === undefined) {
      return yield* invalidRequest(
        `Relative path '${input.targetPath}' requires \`projectId\` or \`worktreePath\`, or pass an absolute path.`,
      );
    }

    const segments = candidate.split(path.sep).filter(Boolean);
    if (segments.some(isGitMetadataSegment)) {
      return yield* pathDenied(
        "Writing inside `.git` metadata is blocked; use git_* tools instead.",
      );
    }

    // If the file already exists (possibly as a symlink), verify its resolved target directly.
    const existingOpt = yield* tryRealPath(fileSystem, path, candidate);
    if (Option.isSome(existingOpt)) {
      if (!isInsideAnyRoot(path, existingOpt.value, input.writableRoots)) {
        return yield* pathDenied(`Path '${existingOpt.value}' is outside allowed writable roots.`);
      }
      return existingOpt.value;
    }

    // Otherwise resolve the nearest existing ancestor directory and reconstruct the target path.
    let probe = path.dirname(candidate);
    const trailing: string[] = [path.basename(candidate)];
    let resolvedAncestor: string | undefined;
    while (true) {
      const resolvedOpt = yield* tryRealPath(fileSystem, path, probe);
      if (Option.isSome(resolvedOpt)) {
        resolvedAncestor = resolvedOpt.value;
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      trailing.unshift(path.basename(probe));
      probe = parent;
    }
    if (resolvedAncestor === undefined) {
      return yield* invalidRequest(`Could not resolve parent directory for '${candidate}'.`);
    }
    const resolvedTarget = path.resolve(resolvedAncestor, ...trailing);
    if (!isInsideAnyRoot(path, resolvedTarget, input.writableRoots)) {
      return yield* pathDenied(`Path '${resolvedTarget}' is outside allowed writable roots.`);
    }
    return resolvedTarget;
  },
);

export type SupportedImageMimeType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ParsedImageInfo {
  readonly mimeType: SupportedImageMimeType;
  readonly width: number;
  readonly height: number;
}

const readUint24LE = (bytes: Uint8Array, offset: number): number =>
  (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);

const parseJpegDimensions = (bytes: Uint8Array): { width: number; height: number } => {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const segmentLength = view.getUint16(offset + 2, false);
    if (segmentLength < 2 || offset + 2 + segmentLength > bytes.length) break;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 9 <= bytes.length) {
      return {
        height: view.getUint16(offset + 5, false),
        width: view.getUint16(offset + 7, false),
      };
    }
    offset += 2 + segmentLength;
  }
  return { width: 0, height: 0 };
};

const parseWebpDimensions = (bytes: Uint8Array): { width: number; height: number } => {
  if (bytes.length < 30) return { width: 0, height: 0 };
  const chunk = String.fromCharCode(bytes[12] ?? 0, bytes[13] ?? 0, bytes[14] ?? 0, bytes[15] ?? 0);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (chunk === "VP8X" && bytes.length >= 30) {
    return {
      width: readUint24LE(bytes, 24) + 1,
      height: readUint24LE(bytes, 27) + 1,
    };
  }
  if (chunk === "VP8 " && bytes.length >= 30) {
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
    };
  }
  if (chunk === "VP8L" && bytes.length >= 25) {
    const b0 = bytes[21] ?? 0;
    const b1 = bytes[22] ?? 0;
    const b2 = bytes[23] ?? 0;
    const b3 = bytes[24] ?? 0;
    const bits = b0 | (b1 << 8) | (b2 << 16) | (b3 << 24);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
    };
  }
  return { width: 0, height: 0 };
};

export const parseImageInfo = (bytes: Uint8Array): ParsedImageInfo | undefined => {
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      mimeType: "image/png",
      width: view.getUint32(16, false),
      height: view.getUint32(20, false),
    };
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return {
      mimeType: "image/jpeg",
      ...parseJpegDimensions(bytes),
    };
  }
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return {
      mimeType: "image/webp",
      ...parseWebpDimensions(bytes),
    };
  }
  if (
    bytes.length >= 10 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return {
      mimeType: "image/gif",
      width: view.getUint16(6, true),
      height: view.getUint16(8, true),
    };
  }
  return undefined;
};
