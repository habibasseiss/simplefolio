import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { createIsolatedProject, withSanitizedEnv, type IsolatedProject } from "../../scripts/migration/wrangler";
import { rollbackRelease } from "../../scripts/rollback-tesouro";
import { queryTesouroBondsFromBucket } from "@/integrations/tesouro/storage";
import { refreshTesouro } from "../../workers/tesouro/ingest";
import { SAMPLE_TESOURO_CSV_DAY1, SAMPLE_TESOURO_CSV_DAY2 } from "../tesouro/fixtures";

let project: IsolatedProject;
let proxy: PlatformProxy<CloudflareEnv>;
let bucket: R2Bucket;

beforeAll(async () => {
  project = createIsolatedProject({
    r2_buckets: [{ binding: "TESOURO_BUCKET", bucket_name: "simplefolio-tesouro" }],
  });
  proxy = await withSanitizedEnv(project.dir, false, () =>
    getPlatformProxy<CloudflareEnv>({ configPath: project.configPath, envFiles: [], persist: false }),
  );
  bucket = proxy.env.TESOURO_BUCKET;
});

afterAll(async () => {
  await proxy?.dispose();
  project?.dispose();
});

const publish = (csv: string, at: string) =>
  refreshTesouro(
    { TESOURO_BUCKET: bucket, TESOURO_SOURCE_URL: "https://tesouro.example.test/a.csv" },
    new Date(at),
    { fetchImpl: async () => new Response(csv) },
  );

const latestDate = async (now: string) =>
  (await queryTesouroBondsFromBucket(bucket, {}, new Date(now))).data[0];

describe("Tesouro manifest rollback", () => {
  const now = new Date("2025-12-02T20:00:00.000Z");

  it("restores the previous release and refuses unsafe requests", async () => {
    const first = await publish(SAMPLE_TESOURO_CSV_DAY1, "2025-12-01T16:00:00.000Z");
    await expect(rollbackRelease(bucket, first.versionId!, { apply: true, now })).rejects.toThrow(/no previous/);
    const second = await publish(SAMPLE_TESOURO_CSV_DAY2, "2025-12-02T16:00:00.000Z");
    const read = async () => (await bucket.get("active.json"))!.text();
    const published = await read();

    await expect(rollbackRelease(bucket, first.versionId!, { apply: true, now })).rejects.toThrow(/not the expected/);
    const planned = await rollbackRelease(bucket, second.versionId!, { apply: false, now });
    expect(planned.versionId).toBe(first.versionId);
    expect(await read()).toBe(published);

    await rollbackRelease(bucket, second.versionId!, { apply: true, now });
    const active = JSON.parse(await read());
    expect(active.versionId).toBe(first.versionId);
    expect(active.previousVersionId).toBe(second.versionId);
    expect(active.latestBaseDate).toBe("2025-12-01");
    expect(await latestDate("2025-12-02T20:00:00.000Z")).toBeDefined();
  });

  it("refuses a previous release with a missing object", async () => {
    const active = JSON.parse(await (await bucket.get("active.json"))!.text());
    const previous = JSON.parse(
      await (await bucket.get(`versions/${active.previousVersionId}/manifest.json`))!.text(),
    );
    await bucket.delete(previous.currentKey);
    await expect(rollbackRelease(bucket, active.versionId, { apply: true, now })).rejects.toThrow(/incomplete/);
  });
});
