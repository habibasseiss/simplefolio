/**
 * Points `active.json` back at the previous Tesouro release. Keep the publisher
 * schedule disabled, or the next run publishes over it.
 *
 * Usage: npm run rollback:tesouro -- --env <name|local> [--persist-to <dir>]
 *          --expect-active <versionId> [--apply]
 */
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import {
  DEFAULT_ROLLBACK_WINDOW_MS,
  TESOURO_ACTIVE_KEY,
  TESOURO_VERSIONS_PREFIX,
  tesouroManifestSchema,
  type TesouroManifest,
} from "../src/integrations/tesouro/manifest";
import { isMainModule, MigrationError, runCli } from "./migration/shared";
import { createIsolatedProject, withSanitizedEnv } from "./migration/wrangler";
import { isEnvironmentName } from "./ops/environment";

async function readManifest(bucket: R2Bucket, key: string) {
  const object = await bucket.get(key);
  if (!object) throw new MigrationError(`${key} is missing.`);
  const parsed = tesouroManifestSchema.safeParse(JSON.parse(await object.text()));
  if (!parsed.success) throw new MigrationError(`${key} is not a valid manifest.`);
  return { manifest: parsed.data, etag: object.etag };
}

/** Returns the restored manifest; writes it only when `apply` is true. */
export async function rollbackRelease(
  bucket: R2Bucket,
  expectedActive: string,
  { apply, now }: { apply: boolean; now: Date },
): Promise<TesouroManifest> {
  const current = await readManifest(bucket, TESOURO_ACTIVE_KEY);
  const { versionId, previousVersionId, latestBaseDate, retainedVersions } = current.manifest;
  if (versionId !== expectedActive) {
    throw new MigrationError("The active release is not the expected one.");
  }
  if (!previousVersionId) throw new MigrationError("There is no previous release.");
  const { manifest: previous } = await readManifest(
    bucket,
    `${TESOURO_VERSIONS_PREFIX}${previousVersionId}/manifest.json`,
  );
  if (previous.versionId !== previousVersionId) {
    throw new MigrationError("The previous release's manifest names another version.");
  }
  const objects: [string, number][] = [
    [previous.rawKey, previous.rawBytes],
    [previous.currentKey, previous.currentBytes],
    ...previous.bonds.map((b): [string, number] => [b.historyKey, b.bytes]),
  ];
  for (const [key, bytes] of objects) {
    if ((await bucket.head(key))?.size !== bytes) {
      throw new MigrationError("The previous release is incomplete; it was not restored.");
    }
  }
  const restored: TesouroManifest = tesouroManifestSchema.parse({
    ...previous,
    previousVersionId: versionId,
    retainedVersions: [
      ...retainedVersions.filter((v) => v.versionId !== previousVersionId && v.versionId !== versionId),
      {
        versionId,
        latestBaseDate,
        supersededAt: now.toISOString(),
        retainUntil: new Date(now.getTime() + DEFAULT_ROLLBACK_WINDOW_MS).toISOString(),
      },
    ],
  });
  if (apply) {
    const written = await bucket.put(TESOURO_ACTIVE_KEY, JSON.stringify(restored), {
      httpMetadata: { contentType: "application/json" },
      onlyIf: { etagMatches: current.etag },
    });
    if (!written) throw new MigrationError("active.json changed meanwhile; nothing was written.");
  }
  return restored;
}

export async function runTesouroRollbackCli(argv: readonly string[]): Promise<number> {
  return runCli(async () => {
    const values: Record<string, string> = {};
    let apply = false;
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === "--apply") apply = true;
      else if (["--env", "--persist-to", "--expect-active"].includes(argv[i]) && argv[i + 1]) {
        values[argv[i]] = argv[++i];
      } else throw new MigrationError("Unknown argument or missing value.", 2);
    }
    const env = values["--env"];
    const remote = isEnvironmentName(env);
    if (!remote && !(env === "local" && values["--persist-to"])) {
      throw new MigrationError("Pass --env staging or production, or --env local --persist-to <dir>.", 2);
    }
    if (!values["--expect-active"]) throw new MigrationError("Pass --expect-active <versionId>.", 2);

    const project = createIsolatedProject({
      r2_buckets: [
        {
          binding: "TESOURO_BUCKET",
          bucket_name: remote ? `simplefolio-tesouro-${env}` : "simplefolio-tesouro",
          remote,
        },
      ],
    });
    try {
      const { getPlatformProxy } = createRequire(import.meta.url)("wrangler") as typeof import("wrangler");
      const proxy = await withSanitizedEnv(project.dir, remote, () =>
        getPlatformProxy<CloudflareEnv>({
          configPath: project.configPath,
          envFiles: [],
          persist: remote ? false : { path: join(resolve(values["--persist-to"]), "v3") },
          remoteBindings: remote,
        }),
      );
      try {
        const restored = await rollbackRelease(proxy.env.TESOURO_BUCKET, values["--expect-active"], {
          apply,
          now: new Date(),
        });
        console.log(
          `${apply ? "Restored" : "Would restore (pass --apply)"} release ${restored.versionId}, latest base date ${restored.latestBaseDate}.`,
        );
      } finally {
        await proxy.dispose();
      }
    } finally {
      project.dispose();
    }
  });
}

if (isMainModule(import.meta.url)) {
  void runTesouroRollbackCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
