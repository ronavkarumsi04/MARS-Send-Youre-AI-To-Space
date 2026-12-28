import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  HostCheckIdSchema,
  type HostCheckSummary,
  REQUIRED_CHECK_DEFAULT_TIMEOUT_MS,
  REQUIRED_CHECK_MAX_TIMEOUT_MS,
} from "@mars/contracts";
import {
  isInsideOrEqual,
  resolveForSafety,
} from "@mars/contracts/path-containment";
import {
  type SandboxReadonlyMount,
  workspaceExclusionMatcher,
  workspacePathKey,
  workspacePathsOverlap,
} from "@mars/workspaces";
import { z } from "zod";

const relativePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (path) =>
      !isAbsolute(path) &&
      !path.includes("\\") &&
      path
        .split("/")
        .every((part) => part !== "" && part !== "." && part !== ".."),
    { message: "Check paths are relative, normalised workspace paths" },
  );

const readonlyMountPath = relativePath.refine(
  (path) => /^[A-Za-z0-9._/-]+$/.test(path),
  { message: "Readonly mount paths must be safe container paths" },
);

/**
 * A protected check the host operator defines. Clients and the model only
 * ever see `id`, `label` and `description`; the command and the protected
 * bytes are read from host-owned `source` files outside every workspace.
 */
export const HostCheckDefinitionSchema = z
  .object({
    id: HostCheckIdSchema,
    label: z.string().min(1).max(200),
    description: z.string().max(1024).optional(),
    argv: z.array(z.string().min(1).max(4096)).min(1).max(64),
    /** Written over the candidate copy; the candidate's own bytes at these paths never run. */
    protected_files: z
      .array(
        z.object({ path: relativePath, source: z.string().min(1) }).strict(),
      )
      .max(64)
      .default([]),
    /** Host directories bind-mounted read-only under `/workspace` during check runs. */
    readonly_mounts: z
      .array(
        z
          .object({
            path: readonlyMountPath,
            source: z.string().min(1),
            sha256: z
              .string()
              .regex(/^[a-f0-9]{64}$/)
              .optional(),
          })
          .strict(),
      )
      .max(16)
      .default([]),
    /** Removed from the candidate copy (exact paths, or directory prefixes ending in `/`). */
    exclude_paths: z.array(z.string().min(1).max(1024)).max(64).default([]),
    timeout_ms: z
      .number()
      .int()
      .positive()
      .max(REQUIRED_CHECK_MAX_TIMEOUT_MS)
      .default(REQUIRED_CHECK_DEFAULT_TIMEOUT_MS),
  })
  .strict();
export type HostCheckDefinition = z.output<typeof HostCheckDefinitionSchema>;

export const HostChecksFileSchema = z
  .object({
    schema_version: z.literal(1),
    checks: z.array(HostCheckDefinitionSchema).max(64),
  })
  .strict()
  .refine(
    (file) =>
      new Set(file.checks.map((check) => check.id)).size === file.checks.length,
    { message: "Host check ids are unique" },
  );

/** A definition with its protected bytes loaded and its identity digest computed. */
export interface ResolvedHostCheck {
  definition: HostCheckDefinition;
  sha256: string;
  overlay: { path: string; data: Uint8Array }[];
  readonlyMounts: SandboxReadonlyMount[];
}

const sha256 = (data: Uint8Array | string) =>
  createHash("sha256").update(data).digest("hex");

const sourceResolvers = new WeakMap<
  HostCheckDefinition,
  (path: string) => Promise<string>
>();

/** Reads a host checks file; relative `source` paths resolve against the file's directory. */
export async function loadHostChecks(
  file: string,
  sourceRoot?: string,
): Promise<HostCheckDefinition[]> {
  const checkouts = sourceRoot
    ? [resolve(sourceRoot), await realpath(sourceRoot)]
    : [];
  const privatePath = async (path: string, allowMissing = false) => {
    if (!checkouts.length) return path;
    const outsideCheckout = (candidate: string) => {
      if (checkouts.some((checkout) => isInsideOrEqual(checkout, candidate)))
        throw new Error(
          "Host check definitions and sources must be outside the checkout",
        );
    };
    outsideCheckout(resolve(path));
    const canonical = await realpath(path).catch(
      (error: NodeJS.ErrnoException) => {
        if (allowMissing && error.code === "ENOENT")
          return resolveForSafety(path);
        throw error;
      },
    );
    outsideCheckout(canonical);
    return canonical;
  };
  const parsed = HostChecksFileSchema.parse(
    JSON.parse(await readFile(await privatePath(file), "utf8")),
  );
  return Promise.all(
    parsed.checks.map(async (check) => {
      const definition = {
        ...check,
        protected_files: await Promise.all(
          check.protected_files.map(async (entry) => {
            const source = resolve(dirname(file), entry.source);
            await privatePath(source, true);
            return { path: entry.path, source };
          }),
        ),
        readonly_mounts: await Promise.all(
          check.readonly_mounts.map(async (entry) => {
            const source = resolve(dirname(file), entry.source);
            await privatePath(source, true);
            return { ...entry, source };
          }),
        ),
      };
      sourceResolvers.set(definition, privatePath);
      return definition;
    }),
  );
}

export function summarizeHostChecks(
  checks: readonly HostCheckDefinition[],
): HostCheckSummary[] {
  return checks.map((check) => ({
    id: check.id,
    label: check.label,
    ...(check.description ? { description: check.description } : {}),
  }));
}

/**
 * Loads the protected bytes and digests the full definition (command,
 * paths, exclusions, timeout and every protected file's bytes), so a
 * verdict names exactly which check it answers.
 */
export async function resolveHostCheck(
  definition: HostCheckDefinition,
): Promise<ResolvedHostCheck> {
  const resolveSource = sourceResolvers.get(definition);
  const overlay = await Promise.all(
    definition.protected_files.map(async (entry) => ({
      path: entry.path,
      data: new Uint8Array(
        await readFile(
          resolveSource ? await resolveSource(entry.source) : entry.source,
        ),
      ),
    })),
  );
  const readonlyMounts = await Promise.all(
    definition.readonly_mounts.map(async (entry) => {
      if (
        definition.protected_files.some((file) =>
          workspacePathsOverlap(file.path, entry.path),
        )
      ) {
        throw new Error(
          `Readonly mount overlaps a protected file: ${entry.path}`,
        );
      }
      const info = await lstat(entry.source);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        throw new Error(
          `Readonly mount source is not a directory: ${entry.path}`,
        );
      }
      const source = resolveSource
        ? await resolveSource(entry.source)
        : entry.source;
      return { target: entry.path, source };
    }),
  );
  return {
    definition,
    sha256: hostCheckDigest(definition, overlay),
    overlay,
    readonlyMounts,
  };
}

export function hostCheckDigest(
  definition: HostCheckDefinition,
  overlay: ResolvedHostCheck["overlay"],
): string {
  return sha256(
    JSON.stringify({
      id: definition.id,
      argv: definition.argv,
      exclude_paths: definition.exclude_paths,
      timeout_ms: definition.timeout_ms,
      protected_files: overlay.map((file) => ({
        path: file.path,
        sha256: sha256(file.data),
      })),
      ...(definition.readonly_mounts.length > 0
        ? {
            readonly_mounts: definition.readonly_mounts.map((entry) => ({
              path: entry.path,
              ...(entry.sha256
                ? { sha256: entry.sha256 }
                : { source: entry.source }),
            })),
          }
        : {}),
    }),
  );
}

/** True when `path` is one the check owns: protected, readonly-mounted, or excluded from the copy. */
export function checkOwnsPath(
  definition: HostCheckDefinition,
  path: string,
  platform = process.platform,
): boolean {
  const key = workspacePathKey(path, platform);
  return (
    definition.protected_files.some(
      (entry) => workspacePathKey(entry.path, platform) === key,
    ) ||
    definition.readonly_mounts.some((entry) => {
      const mount = workspacePathKey(entry.path, platform);
      return mount === key || key.startsWith(`${mount}/`);
    }) ||
    workspaceExclusionMatcher(definition.exclude_paths, platform)(path)
  );
}
