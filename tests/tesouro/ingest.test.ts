import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { getPlatformProxy, type PlatformProxy } from "wrangler";
import { fetchTesouroBonds } from "@/integrations/tesouro/client";
import { tesouroPrices } from "@/integrations/tesouro/provider";
import {
  getTesouroStatusFromBucket,
  queryTesouroBondsFromBucket,
  setTestTesouroBucketResolver,
  setTestTesouroNow,
  TesouroStorageUnavailableError,
} from "@/integrations/tesouro/storage";
import tesouroWorker from "../../workers/tesouro/index";
import {
  refreshTesouro,
  type Env as TesouroIngestEnv,
} from "../../workers/tesouro/ingest";
import {
  EXPECTED_SIBLING_HISTORY_IPCA_PLUS_DAY2,
  EXPECTED_SIBLING_QUOTES_COMPRA_DAY2,
  EXPECTED_SIBLING_QUOTES_VENDA_IGPM_DAY2,
  SAMPLE_TESOURO_CSV_DAY1,
  SAMPLE_TESOURO_CSV_DAY2,
  SAMPLE_TESOURO_CSV_DAY3,
  TESOURO_CSV_HEADER,
} from "./fixtures";

const WRANGLER_CONFIG_PATH = resolve(__dirname, "../../wrangler.jsonc");
const SOURCE_URL = "https://tesouro.example.test/PrecoTaxaTesouroDireto.csv";

function makeCsvFetch(
  csv: string | Uint8Array,
  options?: { chunkSize?: number; status?: number },
): typeof fetch {
  const bytes =
    typeof csv === "string" ? new TextEncoder().encode(csv) : csv;
  const chunkSize = options?.chunkSize ?? 64;
  const status = options?.status ?? 200;

  return async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let offset = 0; offset < bytes.byteLength; offset += chunkSize) {
          controller.enqueue(bytes.subarray(offset, offset + chunkSize));
        }
        controller.close();
      },
    });
    return new Response(stream, {
      status,
      headers: { "Content-Type": "text/csv; charset=utf-8" },
    });
  };
}

async function clearBucket(bucket: R2Bucket): Promise<void> {
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ cursor, limit: 500 });
    if (listed.objects.length > 0) {
      await bucket.delete(listed.objects.map((o) => o.key));
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
}

async function listAllKeys(bucket: R2Bucket, prefix?: string): Promise<string[]> {
  const keys: string[] = [];
  let cursor: string | undefined;
  do {
    const listed = await bucket.list({ prefix, cursor, limit: 500 });
    for (const obj of listed.objects) {
      keys.push(obj.key);
    }
    cursor = listed.truncated ? listed.cursor : undefined;
  } while (cursor);
  return keys.sort();
}

function makeEnv(
  bucket: R2Bucket,
  overrides: Partial<TesouroIngestEnv> = {},
): TesouroIngestEnv {
  return {
    TESOURO_BUCKET: bucket,
    TESOURO_SOURCE_URL: SOURCE_URL,
    ...overrides,
  };
}

describe("Tesouro R2 ingestion and reader (isolated Miniflare R2)", () => {
  let proxy: PlatformProxy<CloudflareEnv>;
  let bucket: R2Bucket;
  let isolatedXdgDir: string;

  beforeAll(async () => {
    const prevDotEnv = process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    isolatedXdgDir = await mkdtemp(join(tmpdir(), "simplefolio-r2-xdg-"));
    process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = "false";
    process.env.XDG_CONFIG_HOME = isolatedXdgDir;
    try {
      proxy = await getPlatformProxy<CloudflareEnv>({
        configPath: WRANGLER_CONFIG_PATH,
        envFiles: [],
        persist: false,
      });
    } finally {
      if (prevDotEnv === undefined) {
        delete process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV;
      } else {
        process.env.CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV = prevDotEnv;
      }
      if (prevXdg === undefined) {
        delete process.env.XDG_CONFIG_HOME;
      } else {
        process.env.XDG_CONFIG_HOME = prevXdg;
      }
    }

    if (!proxy.env.TESOURO_BUCKET) {
      throw new Error(
        'Wrangler config is missing the "TESOURO_BUCKET" R2 binding.',
      );
    }
    bucket = proxy.env.TESOURO_BUCKET;
  }, 30_000);

  afterEach(async () => {
    setTestTesouroBucketResolver(null);
    setTestTesouroNow(null);
    await clearBucket(bucket);
  });

  afterAll(async () => {
    setTestTesouroBucketResolver(null);
    setTestTesouroNow(null);
    if (proxy) {
      await proxy.dispose();
    }
    if (isolatedXdgDir) {
      await rm(isolatedXdgDir, { recursive: true, force: true });
    }
  });

  it("matches sibling /quotes and /quotes/history fixtures across title, compra/venda, maturity, date/fromDate, sort, pagination, accents, decimal commas and '+' symbols", async () => {
    // 2025-12-02 15:00 UTC = 12:00 BRT (publication day)
    const now = new Date("2025-12-02T15:00:00.000Z");
    const report = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2, { chunkSize: 48 }),
      sleep: async () => {},
      // Force bounded-memory spilling on this small fixture so spill + merge path is exercised
      maxBufferedRows: 4,
      spillBuckets: 3,
    });

    expect(report.status).toBe("published");
    expect(report.latestBaseDate).toBe("2025-12-02");
    expect(report.rowCount).toBe(21);
    expect(report.bondCount).toBe(7);
    expect(report.currentCount).toBe(7);
    expect(report.spillFlushes).toBeGreaterThan(0);

    // Ensure no leftover spill artifacts remain after promotion
    const keys = await listAllKeys(bucket);
    expect(keys.some((k) => k.includes("/spill/"))).toBe(false);
    expect(keys).toContain("active.json");
    expect(keys).toContain(`versions/${report.versionId}/raw.csv`);
    expect(keys).toContain(`versions/${report.versionId}/current.json`);
    expect(keys).toContain(`versions/${report.versionId}/manifest.json`);

    // 1. /quotes?type=compra (exact sibling match, excluding venda-only IGPM+)
    const compra = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra", limit: 50, page: 1 },
      now,
    );
    expect(compra.data).toEqual(EXPECTED_SIBLING_QUOTES_COMPRA_DAY2.data);
    expect(compra.meta).toMatchObject({
      ...EXPECTED_SIBLING_QUOTES_COMPRA_DAY2.meta,
      status: "current",
      stale: false,
    });
    expect("puVenda" in compra.data[0]!).toBe(false);
    expect("taxaVenda" in compra.data[0]!).toBe(false);

    // 2. /quotes?type=venda&title=IGPM+ (symbols with '+', venda-only bond, omits compra fields)
    const vendaIgpm = await queryTesouroBondsFromBucket(
      bucket,
      { type: "venda", title: "IGPM+", limit: 50, page: 1 },
      now,
    );
    expect(vendaIgpm.data).toEqual(EXPECTED_SIBLING_QUOTES_VENDA_IGPM_DAY2.data);
    expect(vendaIgpm.meta).toMatchObject(
      EXPECTED_SIBLING_QUOTES_VENDA_IGPM_DAY2.meta,
    );
    expect("puCompra" in vendaIgpm.data[0]!).toBe(false);
    expect("taxaCompra" in vendaIgpm.data[0]!).toBe(false);

    // 3. Accented title search (case-insensitive)
    const accented = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra", title: "pré-fixado" },
      now,
    );
    expect(accented.data).toHaveLength(1);
    expect(accented.data[0]!.type).toBe("Tesouro Pré-fixado 2029");
    expect(accented.data[0]!.maturityDate).toBe("2029-01-01");
    expect(accented.data[0]!.puCompra).toBe(694.85);

    // 4. Sorting + pagination on /quotes
    const sortedPage1 = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra", sort: "taxaCompra:desc", limit: 2, page: 1 },
      now,
    );
    expect(sortedPage1.meta).toMatchObject({
      page: 1,
      limit: 2,
      total: 6,
      totalPages: 3,
    });
    expect(sortedPage1.data.map((b) => b.type)).toEqual([
      "Tesouro Pré-fixado 2029",
      "Tesouro RendA+ Aposentadoria Extra 2064",
    ]);

    const sortedPage2 = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra", sort: "taxaCompra:desc", limit: 2, page: 2 },
      now,
    );
    expect(sortedPage2.data.map((b) => b.type)).toEqual([
      "Tesouro IPCA+ com Juros Semestrais 2045",
      "Tesouro Educa+ 2030",
    ]);

    // 5. /quotes/history with '+' symbol, fromDate, default baseDate:asc ordering
    const historyIpca = await queryTesouroBondsFromBucket(
      bucket,
      {
        title: "Tesouro IPCA+ 2035",
        type: "compra",
        history: true,
        fromDate: "2025-12-01",
        limit: 100,
        page: 1,
      },
      now,
    );
    expect(historyIpca.data).toEqual(
      EXPECTED_SIBLING_HISTORY_IPCA_PLUS_DAY2.data,
    );
    expect(historyIpca.meta).toMatchObject(
      EXPECTED_SIBLING_HISTORY_IPCA_PLUS_DAY2.meta,
    );

    // 6. Specific historical `date` filter
    const onDate = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro Selic 2029", type: "compra", date: "2025-11-27" },
      now,
    );
    expect(onDate.data).toHaveLength(1);
    expect(onDate.data[0]!.baseDate).toBe("2025-11-27");
    expect(onDate.data[0]!.puCompra).toBe(15000.5);

    // 7. Genuine empty search result returns empty array (not error)
    const emptySearch = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro Inexistente 2099", type: "compra" },
      now,
    );
    expect(emptySearch.data).toEqual([]);
    expect(emptySearch.meta).toMatchObject({
      total: 0,
      totalPages: 0,
      status: "current",
      stale: false,
    });
  });

  it("works through fetchTesouroBonds with NAS API completely offline (TESOURO_DIRETO_API_URL unset)", async () => {
    const prevApiUrl = process.env.TESOURO_DIRETO_API_URL;
    delete process.env.TESOURO_DIRETO_API_URL;
    try {
      const now = new Date("2025-12-02T16:00:00.000Z");
      await refreshTesouro(makeEnv(bucket), now, {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
        sleep: async () => {},
      });

      setTestTesouroBucketResolver(() => bucket);
      setTestTesouroNow(() => now);

      const res = await fetchTesouroBonds({
        title: "Tesouro IPCA+ 2035",
        type: "compra",
        history: true,
        fromDate: "2025-12-01",
      });
      expect(res.data).toEqual(EXPECTED_SIBLING_HISTORY_IPCA_PLUS_DAY2.data);
      expect(res.meta.stale).toBe(false);
    } finally {
      if (prevApiUrl !== undefined) {
        process.env.TESOURO_DIRETO_API_URL = prevApiUrl;
      }
    }
  });

  it("reads active.json only once per lookup", async () => {
    const now = new Date("2025-12-02T16:00:00.000Z");
    await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
      sleep: async () => {},
    });

    let activeReads = 0;
    const countingBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "get") {
          return async (key: string, ...args: unknown[]) => {
            if (key === "active.json") activeReads++;
            return (target.get as (...a: unknown[]) => Promise<unknown>)(
              key,
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await queryTesouroBondsFromBucket(
      countingBucket,
      { title: "Tesouro IPCA+ 2035", type: "compra", history: true },
      now,
    );
    expect(activeReads).toBe(1);

    activeReads = 0;
    await queryTesouroBondsFromBucket(
      countingBucket,
      { title: "Selic", type: "compra" },
      now,
    );
    expect(activeReads).toBe(1);
  });

  it("rejects broken CSVs without overwriting existing active release", async () => {
    const day1Now = new Date("2025-12-01T16:00:00.000Z");
    const first = await refreshTesouro(makeEnv(bucket), day1Now, {
      fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
      sleep: async () => {},
    });
    expect(first.status).toBe("published");

    const brokenCases = [
      // Wrong header
      "ColA;ColB\n1;2",
      // Truncated columns
      `${TESOURO_CSV_HEADER}\nTesouro Selic;01/03/2029;02/12/2025;0,12`,
      // Invalid calendar date
      `${TESOURO_CSV_HEADER}\nTesouro Selic;31/02/2029;02/12/2025;0,12;0,14;17.847,41;17.820,33;17.823,12`,
      // Non-numeric garbage in PU
      `${TESOURO_CSV_HEADER}\nTesouro Selic;01/03/2029;02/12/2025;0,12;0,14;CORRUPT;17.820,33;17.823,12`,
      // Unclosed quote at EOF
      `${TESOURO_CSV_HEADER}\n"Tesouro Selic;01/03/2029;02/12/2025;0,12;0,14;17.847,41;17.820,33;17.823,12`,
      // Empty data (header only)
      `${TESOURO_CSV_HEADER}\n`,
    ];

    for (const brokenCsv of brokenCases) {
      await expect(
        refreshTesouro(makeEnv(bucket), new Date("2025-12-02T16:00:00.000Z"), {
          fetchImpl: makeCsvFetch(brokenCsv),
          sleep: async () => {},
        }),
      ).rejects.toThrow();
    }

    // Prior valid release remains active and untouched
    const status = await getTesouroStatusFromBucket(bucket, day1Now);
    expect(status.versionId).toBe(first.versionId);
    expect(status.latestBaseDate).toBe("2025-12-01");
  });

  it("aborts cleanly on failed R2 upload and leaves prior active release intact", async () => {
    const day1Now = new Date("2025-12-01T16:00:00.000Z");
    const first = await refreshTesouro(makeEnv(bucket), day1Now, {
      fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
      sleep: async () => {},
    });
    expect(first.status).toBe("published");

    // Simulate R2 failure during derived bond object upload
    const flakyBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            if (key.includes("/bonds/")) {
              throw new Error("Simulated R2 write outage");
            }
            return (target.put as (...a: unknown[]) => Promise<unknown>)(
              key,
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(
      refreshTesouro(
        makeEnv(flakyBucket),
        new Date("2025-12-02T16:00:00.000Z"),
        {
          fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
          sleep: async () => {},
        },
      ),
    ).rejects.toThrow("Simulated R2 write outage");

    // Active manifest still points to day1, and failed candidate objects were cleaned up
    const keys = await listAllKeys(bucket);
    const versionDirs = new Set(
      keys
        .filter((k) => k.startsWith("versions/"))
        .map((k) => k.split("/")[1]),
    );
    expect([...versionDirs]).toEqual([first.versionId]);
  });

  it("prevents older sequential and concurrent releases from overwriting newer data", async () => {
    const day2Now = new Date("2025-12-02T16:00:00.000Z");
    const publishedDay2 = await refreshTesouro(makeEnv(bucket), day2Now, {
      fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
      sleep: async () => {},
    });
    expect(publishedDay2.status).toBe("published");

    // Sequential older release attempt (Day 1 CSV forced after Day 2 is active)
    const olderSequential = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T17:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
        sleep: async () => {},
        force: true,
      },
    );
    expect(olderSequential.status).toBe("rejected_older");

    // Concurrent race: Day 1 starts first (no active.json yet), Day 2 finishes & promotes
    // right before Day 1 tries conditional active.json put!
    await clearBucket(bucket);
    const raceOlderReport = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
        sleep: async () => {},
        beforePromote: async () => {
          const raceNewer = await refreshTesouro(
            makeEnv(bucket),
            new Date("2025-12-02T16:00:00.000Z"),
            {
              fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
              sleep: async () => {},
            },
          );
          expect(raceNewer.status).toBe("published");
        },
      },
    );
    expect(raceOlderReport.status).toBe("rejected_older");

    const status = await getTesouroStatusFromBucket(bucket, day2Now);
    expect(status.latestBaseDate).toBe("2025-12-02");
  });

  it("handles Brazilian holidays, weekends and stale releases accurately without erasing prior history", async () => {
    // Publish quotes dated 2025-04-30 (Wednesday before Dia do Trabalho 2025-05-01 holiday)
    const preHolidayCsv = [
      TESOURO_CSV_HEADER,
      "Tesouro Selic;01/03/2029;30/04/2025;0,10;0,12;16.000,00;15.950,00;15.975,00",
      "",
    ].join("\n");

    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-04-30T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(preHolidayCsv),
        sleep: async () => {},
      },
    );

    // On 2025-05-01 (Dia do Trabalho — Brazilian national holiday), 2025-04-30 is CURRENT
    const onHoliday = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      new Date("2025-05-01T18:00:00.000Z"),
    );
    expect(onHoliday.meta.stale).toBe(false);
    expect(onHoliday.meta.status).toBe("current");

    // On 2025-05-02 13:00 UTC (10:00 BRT, before 12:00 BRT cutoff), 2025-04-30 is STILL CURRENT
    const beforeCutoff = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      new Date("2025-05-02T13:00:00.000Z"),
    );
    expect(beforeCutoff.meta.stale).toBe(false);

    // On 2025-05-02 16:00 UTC (13:00 BRT, after 12:00 BRT cutoff), 2025-04-30 is STALE
    // — data is still served (prior history preserved), with explicit stale status
    const afterCutoff = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      new Date("2025-05-02T16:00:00.000Z"),
    );
    expect(afterCutoff.meta.stale).toBe(true);
    expect(afterCutoff.meta.status).toBe("stale");
    expect(afterCutoff.meta.staleReason).toContain("2025-04-30");
    expect(afterCutoff.data).toHaveLength(1);
    expect(afterCutoff.data[0]!.puCompra).toBe(16000);

    // Weekend check: Friday 2025-05-02 quotes are CURRENT on Saturday 2025-05-03 & Sunday 2025-05-04
    const fridayCsv = `${preHolidayCsv}Tesouro Selic;01/03/2029;02/05/2025;0,10;0,12;16.010,00;15.960,00;15.985,00\n`;
    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-05-02T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(fridayCsv),
        sleep: async () => {},
      },
    );
    const onSunday = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      new Date("2025-05-04T18:00:00.000Z"),
    );
    expect(onSunday.meta.stale).toBe(false);
    expect(onSunday.meta.status).toBe("current");
  });

  it("throws unavailable errors when active manifest or referenced objects are missing", async () => {
    const now = new Date("2025-12-02T16:00:00.000Z");

    // 1. Empty bucket -> missing active.json throws
    await expect(
      queryTesouroBondsFromBucket(bucket, { type: "compra" }, now),
    ).rejects.toThrow(TesouroStorageUnavailableError);

    // 2. Publish valid version, then delete current.json -> /quotes throws
    const report = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
      sleep: async () => {},
    });
    await bucket.delete(`versions/${report.versionId}/current.json`);
    await expect(
      queryTesouroBondsFromBucket(bucket, { type: "compra" }, now),
    ).rejects.toThrow(TesouroStorageUnavailableError);

    // 3. Delete one bond history object -> /quotes/history for that bond throws
    const activeObj = await bucket.get("active.json");
    const manifest = JSON.parse(await activeObj!.text()) as {
      bonds: Array<{ type: string; historyKey: string }>;
    };
    const selic = manifest.bonds.find((b) => b.type === "Tesouro Selic 2029")!;
    await bucket.delete(selic.historyKey);
    await expect(
      queryTesouroBondsFromBucket(
        bucket,
        { title: "Tesouro Selic 2029", type: "compra", history: true },
        now,
      ),
    ).rejects.toThrow(TesouroStorageUnavailableError);
  });

  it("retains previous valid version during rollback window and cleans up older versions only after expiry", async () => {
    const rollbackWindowMs = 24 * 60 * 60 * 1000; // 24 hours

    const v1 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
        sleep: async () => {},
        rollbackWindowMs,
        versionId: "v1-day1",
      },
    );
    expect(v1.status).toBe("published");

    // Promote v2 on Dec 2 -> v1 retained until Dec 3 16:00Z
    const v2 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
        sleep: async () => {},
        rollbackWindowMs,
        versionId: "v2-day2",
      },
    );
    expect(v2.status).toBe("published");
    expect(v2.previousVersionId).toBe("v1-day1");
    expect(v2.cleanedVersions).toEqual([]);
    expect((await listAllKeys(bucket, "versions/v1-day1/")).length).toBeGreaterThan(0);

    // Promote v3 on Dec 3 15:00Z (still inside v1's 24h rollback window ending 16:00Z)
    const v3 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-03T15:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY3),
        sleep: async () => {},
        rollbackWindowMs,
        versionId: "v3-day3",
      },
    );
    expect(v3.status).toBe("published");
    expect(v3.previousVersionId).toBe("v2-day2");
    expect(v3.cleanedVersions).toEqual([]);
    expect((await listAllKeys(bucket, "versions/v1-day1/")).length).toBeGreaterThan(0);
    expect((await listAllKeys(bucket, "versions/v2-day2/")).length).toBeGreaterThan(0);

    // Next check on Dec 3 17:00Z (past v1's retainUntil 16:00Z):
    // v1 is expired and not previousVersionId -> cleaned up; v2 (previous) & v3 (active) retained!
    const cleanupRun = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-03T17:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY3),
        sleep: async () => {},
        rollbackWindowMs,
      },
    );
    expect(cleanupRun.status).toBe("skipped_fresh");
    expect(cleanupRun.cleanedVersions).toEqual(["v1-day1"]);
    expect(await listAllKeys(bucket, "versions/v1-day1/")).toEqual([]);
    expect((await listAllKeys(bucket, "versions/v2-day2/")).length).toBeGreaterThan(0);
    expect((await listAllKeys(bucket, "versions/v3-day3/")).length).toBeGreaterThan(0);
  });

  it("decodes UTF-8 with BOM and Windows-1252/Latin-1 accented CSV streams", async () => {
    const now = new Date("2025-12-02T16:00:00.000Z");

    // UTF-8 with BOM
    const withBom = new Uint8Array([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode(SAMPLE_TESOURO_CSV_DAY2),
    ]);
    const bomReport = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: makeCsvFetch(withBom, { chunkSize: 19 }),
      sleep: async () => {},
    });
    expect(bomReport.status).toBe("published");
    const bomRes = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra", title: "Pré-fixado" },
      now,
    );
    expect(bomRes.data[0]!.type).toBe("Tesouro Pré-fixado 2029");

    // Windows-1252 (Latin-1 byte 0xe9 = 'é', 0xe3 = 'ã')
    await clearBucket(bucket);
    const latin1Header =
      "Tipo T\u00edtulo;Data Vencimento;Data Base;Taxa Compra Manh\u00e3;Taxa Venda Manh\u00e3;PU Compra Manh\u00e3;PU Venda Manh\u00e3;PU Base Manh\u00e3\r\n";
    const latin1Row =
      "Tesouro Pr\u00e9-fixado;01/01/2029;02/12/2025;13,15;13,27;694,85;690,10;692,45\r\n";
    const latin1Str = latin1Header + latin1Row;
    const latin1Bytes = Uint8Array.from(
      [...latin1Str].map((ch) => ch.charCodeAt(0) & 0xff),
    );

    const latinReport = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: makeCsvFetch(latin1Bytes, { chunkSize: 17 }),
      sleep: async () => {},
    });
    expect(latinReport.status).toBe("published");
    const latinRes = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra", title: "Pré-fixado" },
      now,
    );
    expect(latinRes.data).toHaveLength(1);
    expect(latinRes.data[0]!.type).toBe("Tesouro Pré-fixado 2029");
  });

  it("handles concurrent etagMatches contention when active.json already exists (older blocked, newer retries and preserves previousVersionId)", async () => {
    // Seed v1 (Day 1)
    const v1 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
        sleep: async () => {},
        versionId: "v1-base",
      },
    );
    expect(v1.status).toBe("published");

    // Case A: Day 2 starts while v1 is active; Day 3 promotes right before Day 2's conditional put
    const olderLoses = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
        sleep: async () => {},
        versionId: "v2-late",
        beforePromote: async () => {
          const v3 = await refreshTesouro(
            makeEnv(bucket),
            new Date("2025-12-03T16:00:00.000Z"),
            {
              fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY3),
              sleep: async () => {},
              versionId: "v3-winner",
            },
          );
          expect(v3.status).toBe("published");
        },
      },
    );
    expect(olderLoses.status).toBe("rejected_older");
    expect(await listAllKeys(bucket, "versions/v2-late/")).toEqual([]);
    expect(
      (await getTesouroStatusFromBucket(bucket, new Date("2025-12-03T16:00:00.000Z")))
        .versionId,
    ).toBe("v3-winner");

    // Case B: Reset to v1; Day 3 starts while v1 is active; Day 2 promotes right before Day 3's put.
    // Day 3's first conditional put loses etagMatches, retries against v2, and succeeds retaining v2!
    await clearBucket(bucket);
    await refreshTesouro(makeEnv(bucket), new Date("2025-12-01T16:00:00.000Z"), {
      fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
      sleep: async () => {},
      versionId: "v1-retry",
    });

    const newerRetries = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-03T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY3),
        sleep: async () => {},
        versionId: "v3-retry-win",
        beforePromote: async () => {
          const v2 = await refreshTesouro(
            makeEnv(bucket),
            new Date("2025-12-02T16:00:00.000Z"),
            {
              fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
              sleep: async () => {},
              versionId: "v2-interleaved",
            },
          );
          expect(v2.status).toBe("published");
        },
      },
    );
    expect(newerRetries.status).toBe("published");
    expect(newerRetries.previousVersionId).toBe("v2-interleaved");
    expect(newerRetries.latestBaseDate).toBe("2025-12-03");
  });

  it("rejects truncated CSV coverage regression even when latestBaseDate is newer", async () => {
    const day1 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
        sleep: async () => {},
        versionId: "v1-full",
      },
    );
    expect(day1.rowCount).toBe(14);

    // Truncated Day 2 file with only 2 rows (< 90% of 14 rows)
    const truncatedDay2 = [
      TESOURO_CSV_HEADER,
      "Tesouro Selic;01/03/2029;02/12/2025;0,12;0,14;17.847,41;17.820,33;17.823,12",
      "Tesouro IPCA+;15/05/2035;02/12/2025;6,40;6,52;2.425,90;2.400,50;2.413,20",
      "",
    ].join("\n");

    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-02T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(truncatedDay2),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/coverage regression/i);

    const status = await getTesouroStatusFromBucket(
      bucket,
      new Date("2025-12-01T16:00:00.000Z"),
    );
    expect(status.versionId).toBe("v1-full");
  });

  it("retries transient upstream download failures and preserves provider weekly sync & history pagination", async () => {
    let attempts = 0;
    const flakyFetch: typeof fetch = async (...args) => {
      attempts++;
      if (attempts === 1) {
        return new Response("upstream busy", { status: 503 });
      }
      return makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2)(...args);
    };

    const now = new Date("2025-12-02T16:00:00.000Z");
    const report = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: flakyFetch,
      sleep: async () => {},
    });
    expect(report.status).toBe("published");
    expect(attempts).toBe(2);

    // Unfiltered `type` returns source: "both" with all 7 bonds (including venda-only IGPM+)
    const both = await queryTesouroBondsFromBucket(bucket, {}, now);
    expect(both.meta.source).toBe("both");
    expect(both.meta.total).toBe(7);
    expect(both.data[0]!.puVenda).toBeDefined();

    // History pagination across multiple pages
    const histPage1 = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro IPCA+ 2035", type: "compra", history: true, limit: 2, page: 1 },
      now,
    );
    expect(histPage1.meta).toMatchObject({
      page: 1,
      limit: 2,
      total: 3,
      totalPages: 2,
    });
    expect(histPage1.data.map((b) => b.baseDate)).toEqual([
      "2025-11-27",
      "2025-12-01",
    ]);

    const histPage2 = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro IPCA+ 2035", type: "compra", history: true, limit: 2, page: 2 },
      now,
    );
    expect(histPage2.data.map((b) => b.baseDate)).toEqual(["2025-12-02"]);

    // End-to-end provider `tesouroPrices.fetchPrices` against R2 (weekly Monday prices in BRL)
    setTestTesouroBucketResolver(() => bucket);
    setTestTesouroNow(() => now);
    const weekly = await tesouroPrices.fetchPrices(
      "TESOURO_IPCA+_2035",
      new Date("2025-11-27T00:00:00.000Z"),
    );
    expect(
      weekly.map((p) => ({
        date: p.date.toISOString().slice(0, 10),
        close: p.close,
        currency: p.currency,
      })),
    ).toEqual([
      { date: "2025-11-24", close: 2410.35, currency: "BRL" },
      { date: "2025-12-01", close: 2405.1, currency: "BRL" },
    ]);
  });

  it("handles multi-day Brazilian Easter + Tiradentes holiday bridge without false staleness", async () => {
    // 2025-04-17 (Thursday) -> Fri Apr 18 Good Friday, Sat 19, Sun 20, Mon Apr 21 Tiradentes
    const preEasterCsv = [
      TESOURO_CSV_HEADER,
      "Tesouro Selic;01/03/2029;17/04/2025;0,10;0,12;16.000,00;15.950,00;15.975,00",
      "",
    ].join("\n");

    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-04-17T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(preEasterCsv),
        sleep: async () => {},
      },
    );

    // Mon 2025-04-21 (Tiradentes) -> still current; ingestion skips unnecessary download
    const holidayRun = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-04-21T16:00:00.000Z"),
      {
        fetchImpl: async () => {
          throw new Error("Should not download on holiday when previous business day is already active");
        },
        sleep: async () => {},
      },
    );
    expect(holidayRun.status).toBe("skipped_fresh");

    // Tue 2025-04-22 13:00Z (10:00 BRT, before cutoff) -> still current
    const tueMorning = await getTesouroStatusFromBucket(
      bucket,
      new Date("2025-04-22T13:00:00.000Z"),
    );
    expect(tueMorning.stale).toBe(false);

    // Tue 2025-04-22 16:00Z (13:00 BRT, after cutoff) -> stale
    const tueAfternoon = await getTesouroStatusFromBucket(
      bucket,
      new Date("2025-04-22T16:00:00.000Z"),
    );
    expect(tueAfternoon.stale).toBe(true);
    expect(tueAfternoon.expectedBaseDate).toBe("2025-04-22");
  });

  it("streams >5 MiB CSV via R2 multipart upload with bounded-memory spill partitioning", async () => {
    // Generate ~5.4 MiB synthetic CSV (~72,000 rows across 12 bonds) to exercise
    // real Miniflare R2 multipart upload (>= 5 MiB part size) + multi-flush spilling.
    const bondSpecs = Array.from({ length: 12 }, (_, idx) => ({
      name: idx % 2 === 0 ? "Tesouro IPCA+" : "Tesouro Selic",
      maturity: `15/05/${2030 + idx}`,
    }));
    const rowCountTarget = 72_000;
    const rowsPerBond = rowCountTarget / bondSpecs.length;
    const encoder = new TextEncoder();

    const csvStreamFetch: typeof fetch = async () => {
      let bondIdx = 0;
      let dayOffset = 0;
      let headerSent = false;

      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          const lines: string[] = [];
          if (!headerSent) {
            lines.push(TESOURO_CSV_HEADER);
            headerSent = true;
          }
          // Emit ~1,000 rows per chunk (~75 KB) to keep test producer streamed too
          let emitted = 0;
          while (emitted < 1000 && bondIdx < bondSpecs.length) {
            const spec = bondSpecs[bondIdx]!;
            const date = new Date(Date.UTC(2005, 0, 1 + dayOffset));
            const dd = String(date.getUTCDate()).padStart(2, "0");
            const mm = String(date.getUTCMonth() + 1).padStart(2, "0");
            const yyyy = date.getUTCFullYear();
            lines.push(
              `${spec.name};${spec.maturity};${dd}/${mm}/${yyyy};6,45;6,57;2.410,35;2.385,20;2.398,10`,
            );
            dayOffset++;
            emitted++;
            if (dayOffset >= rowsPerBond) {
              dayOffset = 0;
              bondIdx++;
            }
          }
          if (lines.length === 0) {
            controller.close();
            return;
          }
          controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "Content-Type": "text/csv; charset=utf-8" },
      });
    };

    const now = new Date("2025-12-02T16:00:00.000Z");
    const report = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: csvStreamFetch,
      sleep: async () => {},
      maxBufferedRows: 10_000,
      spillBuckets: 4,
    });

    expect(report.status).toBe("published");
    expect(report.rawBytes).toBeGreaterThan(5 * 1024 * 1024);
    expect(report.rowCount).toBe(rowCountTarget);
    expect(report.bondCount).toBe(12);
    expect(report.spillFlushes).toBeGreaterThanOrEqual(7);
    expect(
      (await listAllKeys(bucket)).some((k) => k.includes("/spill/")),
    ).toBe(false);

    // Spot-check single-bond history lookup on the large release
    const history = await queryTesouroBondsFromBucket(
      bucket,
      {
        title: "Tesouro IPCA+ 2030",
        type: "compra",
        history: true,
        limit: 500,
        page: 1,
      },
      now,
    );
    expect(history.meta.total).toBe(rowsPerBond);
    expect(history.data).toHaveLength(500);
  }, 60_000);

  // -------------------------------------------------------------------------
  // Round 1 review regression tests (P1-1 through P2-4)
  // -------------------------------------------------------------------------

  it("P1-1: preserves active release when active.json put commits then throws or returns null, and fails safe on ambiguous reads", async () => {
    const now = new Date("2025-12-01T16:00:00.000Z");
    const singleRowCsv = `${TESOURO_CSV_HEADER}\nTesouro Selic;01/03/2029;01/12/2025;0,11;0,13;15.025,75;14.925,10;14.975,40\n`;

    // Case A: active.json put commits in R2, then throws ("lost response")
    const commitThenThrowBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            const res = await (
              target.put as (...a: unknown[]) => Promise<unknown>
            )(key, ...args);
            if (key === "active.json") {
              throw new Error("Simulated lost response after commit");
            }
            return res;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const throwReport = await refreshTesouro(
      makeEnv(commitThenThrowBucket),
      now,
      {
        fetchImpl: makeCsvFetch(singleRowCsv),
        sleep: async () => {},
        versionId: "v-commit-throw",
      },
    );
    expect(throwReport.status).toBe("published");
    expect(throwReport.versionId).toBe("v-commit-throw");
    const afterThrow = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      now,
    );
    expect(afterThrow.data).toHaveLength(1);
    expect(afterThrow.data[0]!.puCompra).toBe(15025.75);

    // Case B: active.json put commits, then returns null (precondition retry saw own write)
    await clearBucket(bucket);
    const commitThenNullBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            const res = await (
              target.put as (...a: unknown[]) => Promise<unknown>
            )(key, ...args);
            if (key === "active.json") return null;
            return res;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const nullReport = await refreshTesouro(
      makeEnv(commitThenNullBucket),
      now,
      {
        fetchImpl: makeCsvFetch(singleRowCsv),
        sleep: async () => {},
        versionId: "v-commit-null",
      },
    );
    expect(nullReport.status).toBe("published");
    expect(nullReport.versionId).toBe("v-commit-null");
    const afterNull = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      now,
    );
    expect(afterNull.data).toHaveLength(1);
    expect(afterNull.data[0]!.puCompra).toBe(15025.75);

    // Case C: active.json put commits then throws AND subsequent active.json re-read also throws (ambiguous read)
    await clearBucket(bucket);
    let activeWritten = false;
    const ambiguousReadBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            const res = await (
              target.put as (...a: unknown[]) => Promise<unknown>
            )(key, ...args);
            if (key === "active.json") {
              activeWritten = true;
              throw new Error("Simulated lost response after commit");
            }
            return res;
          };
        }
        if (prop === "get") {
          return async (key: string, ...args: unknown[]) => {
            if (key === "active.json" && activeWritten) {
              throw new Error("Simulated R2 read outage during verification");
            }
            return (target.get as (...a: unknown[]) => Promise<unknown>)(
              key,
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(
      refreshTesouro(makeEnv(ambiguousReadBucket), now, {
        fetchImpl: makeCsvFetch(singleRowCsv),
        sleep: async () => {},
        versionId: "v-ambiguous",
      }),
    ).rejects.toThrow("Simulated lost response after commit");

    // Must fail safe: objects were NOT deleted, and quotes are readable once R2 recovers
    expect(
      (await listAllKeys(bucket, "versions/v-ambiguous/")).length,
    ).toBeGreaterThan(0);
    const afterAmbiguous = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      now,
    );
    expect(afterAmbiguous.data).toHaveLength(1);
    expect(afterAmbiguous.data[0]!.puCompra).toBe(15025.75);

    // Case D: commit-then-null where a newer release immediately supersedes and retains this version
    await clearBucket(bucket);
    let injectedNewer = false;
    const supersededCommitBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            const res = await (
              target.put as (...a: unknown[]) => Promise<unknown>
            )(key, ...args);
            if (key === "active.json" && !injectedNewer) {
              injectedNewer = true;
              const v2Csv = `${singleRowCsv}Tesouro Selic;01/03/2029;02/12/2025;0,12;0,14;15.050,00;14.950,00;15.000,00\n`;
              const v2 = await refreshTesouro(
                makeEnv(bucket),
                new Date("2025-12-02T16:00:00.000Z"),
                {
                  fetchImpl: makeCsvFetch(v2Csv),
                  sleep: async () => {},
                  versionId: "v2-superseder",
                },
              );
              expect(v2.status).toBe("published");
              expect(v2.previousVersionId).toBe("v1-superseded");
              return null;
            }
            return res;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await refreshTesouro(makeEnv(supersededCommitBucket), now, {
      fetchImpl: makeCsvFetch(singleRowCsv),
      sleep: async () => {},
      versionId: "v1-superseded",
    });

    // Retained v1 objects must NOT be deleted when v2 references v1 as previousVersionId
    expect(
      (await listAllKeys(bucket, "versions/v1-superseded/")).length,
    ).toBeGreaterThan(0);
    expect(
      (await listAllKeys(bucket, "versions/v2-superseder/")).length,
    ).toBeGreaterThan(0);
    const activeAfterSupersede = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      new Date("2025-12-02T16:00:00.000Z"),
    );
    expect(activeAfterSupersede.meta.versionId).toBe("v2-superseder");
  });

  it("P1-2: rejects missing bonds, per-bond history loss, and incomplete latest quotes without blocking same-day repair", async () => {
    const bonds = Array.from({ length: 20 }, (_, i) => `Tesouro B${String.fromCharCode(65 + i)}`);
    const makeRow = (name: string, date: string, pu = "1.000,00") =>
      `${name};01/03/2029;${date};1,00;1,10;${pu};990,00;995,00`;
    const makeDay = (date: string, names = bonds, pu = "1.000,00") =>
      names.map((n) => makeRow(n, date, pu));
    const historyDays = Array.from(
      { length: 20 },
      (_, i) => `${String(i + 1).padStart(2, "0")}/11/2025`,
    );
    const day1Rows = [...historyDays.flatMap((d) => makeDay(d)), ...makeDay("01/12/2025")];
    const day1Csv = `${[TESOURO_CSV_HEADER, ...day1Rows].join("\n")}\n`;

    const day1Now = new Date("2025-12-01T16:00:00.000Z");
    const first = await refreshTesouro(makeEnv(bucket), day1Now, {
      fetchImpl: makeCsvFetch(day1Csv),
      sleep: async () => {},
      versionId: "v1-complete",
    });
    expect(first.status).toBe("published");
    expect(first.rowCount).toBe(420);
    expect(first.bondCount).toBe(20);

    const day2Noon = new Date("2025-12-02T16:00:00.000Z");

    // 1. Missing bond (even though total rows 409/420 > 90%!) must be rejected
    const missingBondRows = [
      ...day1Rows.filter((r) => !r.startsWith("Tesouro BA;")),
      ...makeDay("02/12/2025", bonds.slice(1)),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), day2Noon, {
        fetchImpl: makeCsvFetch(`${[TESOURO_CSV_HEADER, ...missingBondRows].join("\n")}\n`),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/missing|regression/i);

    // 2. Shortened per-bond history (dropping 2 historical rows from Tesouro BA) must be rejected
    const shortenedHistoryRows = [
      ...day1Rows.filter(
        (r) =>
          !(
            r.startsWith("Tesouro BA;01/03/2029;01/11/2025;") ||
            r.startsWith("Tesouro BA;01/03/2029;02/11/2025;")
          ),
      ),
      ...makeDay("02/12/2025"),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), day2Noon, {
        fetchImpl: makeCsvFetch(
          `${[TESOURO_CSV_HEADER, ...shortenedHistoryRows].join("\n")}\n`,
        ),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/history|minBaseDate|regression/i);

    // 3. Same rowCount for Tesouro BA, but minBaseDate regressed (lost 01/11/2025, gained 02/12/2025)
    const laterMinDateRows = [
      ...day1Rows.filter(
        (r) => !r.startsWith("Tesouro BA;01/03/2029;01/11/2025;"),
      ),
      ...makeDay("02/12/2025"),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), day2Noon, {
        fetchImpl: makeCsvFetch(`${[TESOURO_CSV_HEADER, ...laterMinDateRows].join("\n")}\n`),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/minBaseDate|history|regression/i);

    // 4. Incomplete latest quotes (all 20 bonds' Day 1 history present, but only half of Day 2 quotes)
    const halfCurrentRows = [
      ...day1Rows,
      ...makeDay("02/12/2025", bonds.slice(10)),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), day2Noon, {
        fetchImpl: makeCsvFetch(`${[TESOURO_CSV_HEADER, ...halfCurrentRows].join("\n")}\n`),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/current quotes|coverage regression/i);

    // Prior active release must still be v1-complete with full history for Tesouro BA
    const baHistory = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro BA 2029", history: true },
      day2Noon,
    );
    expect(baHistory.meta.versionId).toBe("v1-complete");
    expect(baHistory.meta.total).toBe(21);

    // 5. Same-day repair: complete Day 2 file arrives 2 hours later -> MUST publish (not skipped_fresh!)
    const day2CompleteCsv = `${[TESOURO_CSV_HEADER, ...day1Rows, ...makeDay("02/12/2025")].join("\n")}\n`;
    const repaired = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T18:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(day2CompleteCsv),
        sleep: async () => {},
        versionId: "v2-repaired",
      },
    );
    expect(repaired.status).toBe("published");
    expect(repaired.bondCount).toBe(20);
    expect(repaired.currentCount).toBe(20);

    // 6. Same-day revision with force:true publishes updated quote for same baseDate
    const day2RevisedCsv = `${[TESOURO_CSV_HEADER, ...day1Rows, ...makeDay("02/12/2025", bonds, "1.012,50")].join("\n")}\n`;
    const revised = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T19:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(day2RevisedCsv),
        sleep: async () => {},
        force: true,
        versionId: "v2-revised",
      },
    );
    expect(revised.status).toBe("published");
    const revisedQuotes = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro BA 2029", type: "compra" },
      new Date("2025-12-02T19:00:00.000Z"),
    );
    expect(revisedQuotes.data[0]!.puCompra).toBe(1012.5);

    // 7. Scoped one-time operator override permits a genuine upstream correction (and auto-consumes)
    const correctedMissingBondCsv = `${[TESOURO_CSV_HEADER, ...missingBondRows].join("\n")}\n`;
    await bucket.put(
      "overrides/history-correction.json",
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v2-revised",
        expectedRawSha256: createHash("sha256")
          .update(correctedMissingBondCsv, "utf8")
          .digest("hex"),
        expectedLatestBaseDate: "2025-12-02",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-03T20:00:00.000Z",
        operator: "ops@example.test",
        reason: "Verified upstream correction retiring Tesouro BA history",
      }),
    );
    const corrected = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T20:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(correctedMissingBondCsv),
        sleep: async () => {},
        versionId: "v2-corrected",
      },
    );
    expect(corrected.status).toBe("published");
    expect(corrected.bondCount).toBe(19);
    expect(corrected.overrideApplied?.operator).toBe("ops@example.test");
    expect(await bucket.get("overrides/history-correction.json")).toBeNull();
  });

  it("P1-2: rejects cut-off final values / unterminated records and verifies Content-Length on unencoded responses", async () => {
    const now = new Date("2025-12-01T16:00:00.000Z");
    const full = [
      TESOURO_CSV_HEADER,
      "Tesouro Selic;01/03/2029;30/11/2025;1,00;1,10;1.000,00;990,00;995,00",
      "Tesouro Selic;01/03/2029;01/12/2025;1,00;1,10;17.847,41;990,00;995,00",
    ].join("\n");
    // Cut inside the last field -> ends with ";9" (no trailing newline)
    const cutFinalField = full.slice(0, -";995,00".length + 2);

    await expect(
      refreshTesouro(makeEnv(bucket), now, {
        fetchImpl: makeCsvFetch(cutFinalField),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/unterminated|truncated|newline/i);

    // Unencoded response with Content-Length larger than delivered bytes -> rejected even with trailing newline
    const completeCsv = `${full}\n`;
    const actualBytes = new TextEncoder().encode(completeCsv).byteLength;
    await expect(
      refreshTesouro(makeEnv(bucket), now, {
        fetchImpl: async () =>
          new Response(completeCsv, {
            status: 200,
            headers: {
              "Content-Type": "text/csv; charset=utf-8",
              "Content-Length": String(actualBytes + 50),
            },
          }),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/Content-Length|length mismatch|truncated/i);

    // Content-encoded response (e.g. gzip) where Content-Length is smaller than decoded stream -> accepted
    const encodedReport = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: async () =>
        new Response(completeCsv, {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Encoding": "gzip",
            "Content-Length": String(Math.floor(actualBytes / 2)),
          },
        }),
      sleep: async () => {},
    });
    expect(encodedReport.status).toBe("published");
  });

  it("P1-3: rejects future America/Sao_Paulo Data Base at ingest and in readers without blocking recovery", async () => {
    const now = new Date("2025-12-01T16:00:00.000Z");
    const futureCsv = [
      TESOURO_CSV_HEADER,
      "Tesouro Selic;01/03/2029;01/12/2025;1,00;1,10;1.000,00;990,00;995,00",
      "Tesouro IPCA+;15/05/2035;01/12/2099;6,40;6,52;2.425,90;2.400,50;2.413,20",
      "",
    ].join("\n");

    await expect(
      refreshTesouro(makeEnv(bucket), now, {
        fetchImpl: makeCsvFetch(futureCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/future|America\/Sao_Paulo/i);

    // Bucket must remain unpoisoned; valid release next day publishes cleanly
    const validDay2 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
        sleep: async () => {},
      },
    );
    expect(validDay2.status).toBe("published");

    // Readers must also treat an already-stored future latestBaseDate as invalid/unavailable
    const activeObj = await bucket.get("active.json");
    const poisonedManifest = JSON.parse(await activeObj!.text()) as Record<
      string,
      unknown
    >;
    poisonedManifest.latestBaseDate = "2099-12-01";
    const poisonedBonds = poisonedManifest.bonds as Array<
      Record<string, unknown>
    >;
    poisonedBonds[0]!.maxBaseDate = "2099-12-01";
    await bucket.put("active.json", JSON.stringify(poisonedManifest));

    const readerNow = new Date("2025-12-02T16:00:00.000Z");
    await expect(
      queryTesouroBondsFromBucket(bucket, { type: "compra" }, readerNow),
    ).rejects.toThrow(TesouroStorageUnavailableError);

    const status = await getTesouroStatusFromBucket(bucket, readerNow);
    expect(status.status).toBe("unavailable");
    expect(status.error).toMatch(/future/i);

    // Ingestion must recover from a poisoned future active.json instead of skipping or rejecting older
    const recovered = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-03T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY3),
        sleep: async () => {},
      },
    );
    expect(recovered.status).toBe("published");
    expect(recovered.latestBaseDate).toBe("2025-12-03");
  });

  it("P2-1: retries mid-body stream resets with clean isolated state and uses network-specific timeouts", async () => {
    const now = new Date("2025-12-02T16:00:00.000Z");
    const validCsv = SAMPLE_TESOURO_CSV_DAY2;
    const encoder = new TextEncoder();

    // Case A: Mid-body reset after emitting several rows (including spill flush) retries cleanly
    let resetAttempts = 0;
    const midBodyResetFetch: typeof fetch = async (...args) => {
      resetAttempts++;
      if (resetAttempts === 1) {
        const lines = validCsv.split("\n");
        const partial = `${lines.slice(0, 8).join("\n")}\n`;
        let chunkIdx = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (chunkIdx++ === 0) {
              controller.enqueue(encoder.encode(partial));
            } else {
              controller.error(new Error("Simulated TCP reset mid-body"));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/csv; charset=utf-8" },
        });
      }
      return makeCsvFetch(validCsv)(...args);
    };

    const retryReport = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: midBodyResetFetch,
      sleep: async () => {},
      maxBufferedRows: 3,
      spillBuckets: 2,
    });
    expect(resetAttempts).toBe(2);
    expect(retryReport.status).toBe("published");
    expect(retryReport.rowCount).toBe(21);
    expect(
      (await listAllKeys(bucket)).some((k) => k.includes("/spill/")),
    ).toBe(false);

    // Case B: Slow R2 writes exceeding downloadTimeoutMs must NOT trigger network timeout
    await clearBucket(bucket);
    const slowR2Bucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            await new Promise((r) => setTimeout(r, 80));
            return (target.put as (...a: unknown[]) => Promise<unknown>)(
              key,
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const slowR2Report = await refreshTesouro(
      makeEnv(slowR2Bucket, { TESOURO_DOWNLOAD_TIMEOUT_MS: "50" }),
      now,
      {
        fetchImpl: makeCsvFetch(validCsv, { chunkSize: 128 }),
        sleep: async () => {},
        maxBufferedRows: 5,
      },
    );
    expect(slowR2Report.status).toBe("published");

    // Case C: Stalled body chunk exceeding downloadTimeoutMs MUST time out and retry
    await clearBucket(bucket);
    let stallAttempts = 0;
    const stalledStreamFetch: typeof fetch = async (...args) => {
      stallAttempts++;
      if (stallAttempts === 1) {
        let sent = false;
        const stream = new ReadableStream<Uint8Array>({
          async pull(controller) {
            if (!sent) {
              sent = true;
              controller.enqueue(encoder.encode(`${TESOURO_CSV_HEADER}\n`));
            } else {
              await new Promise((r) => setTimeout(r, 300));
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "Content-Type": "text/csv; charset=utf-8" },
        });
      }
      return makeCsvFetch(validCsv)(...args);
    };

    const stallReport = await refreshTesouro(
      makeEnv(bucket, { TESOURO_DOWNLOAD_TIMEOUT_MS: "60" }),
      now,
      {
        fetchImpl: stalledStreamFetch,
        sleep: async () => {},
      },
    );
    expect(stallAttempts).toBe(2);
    expect(stallReport.status).toBe("published");
  });

  it("P2-2: rejects blank financial values instead of inventing zero while preserving explicit 0,00", async () => {
    const now = new Date("2025-12-01T16:00:00.000Z");
    const blankValuesCsv = [
      TESOURO_CSV_HEADER,
      "Tesouro Selic;01/03/2029;01/12/2025;;;17.847,41;;",
      "",
    ].join("\n");

    await expect(
      refreshTesouro(makeEnv(bucket), now, {
        fetchImpl: makeCsvFetch(blankValuesCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/missing|blank/i);

    // Explicit 0,00 (retired venda-only bond) remains valid
    const explicitZeroCsv = [
      TESOURO_CSV_HEADER,
      "Tesouro IGPM+ com Juros Semestrais;01/04/2031;01/12/2025;0,00;6,22;0,00;5.435,90;5.430,00",
      "",
    ].join("\n");
    const report = await refreshTesouro(makeEnv(bucket), now, {
      fetchImpl: makeCsvFetch(explicitZeroCsv),
      sleep: async () => {},
    });
    expect(report.status).toBe("published");
    const venda = await queryTesouroBondsFromBucket(
      bucket,
      { type: "venda" },
      now,
    );
    expect(venda.data[0]!.puVenda).toBe(5435.9);
  });

  it("P2-4: drains in-flight R2 writes before cleanup on failure and sweeps only expired unreferenced orphans", async () => {
    const now = new Date("2025-12-01T16:00:00.000Z");
    const manyBondsCsv = `${[
      TESOURO_CSV_HEADER,
      ...Array.from(
        { length: 12 },
        (_, i) =>
          `Tesouro B${String.fromCharCode(65 + i)};01/03/2029;01/12/2025;1,00;1,10;1.000,00;990,00;995,00`,
      ),
    ].join("\n")}\n`;

    // Case A: First concurrent bond write throws while sibling writes are in flight
    let bondPutCount = 0;
    const raceFailBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            if (key.includes("/bonds/")) {
              if (++bondPutCount === 1) {
                throw new Error("Simulated concurrent bond put failure");
              }
              await new Promise((r) => setTimeout(r, 150));
            }
            return (target.put as (...a: unknown[]) => Promise<unknown>)(
              key,
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(
      refreshTesouro(makeEnv(raceFailBucket), now, {
        fetchImpl: makeCsvFetch(manyBondsCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow("Simulated concurrent bond put failure");

    // Wait past the 150ms delay to verify no straggler writes landed after cleanup
    await new Promise((r) => setTimeout(r, 300));
    expect(await listAllKeys(bucket)).toEqual([]);

    // Case B: Orphan sweep removes expired unreferenced prefixes but protects recent, active, previous, and retained versions
    const rollbackWindowMs = 7 * 24 * 60 * 60 * 1000;
    const v1 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY1),
        sleep: async () => {},
        rollbackWindowMs,
        versionId: "v1-retained",
      },
    );
    expect(v1.status).toBe("published");

    const v2 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY2),
        sleep: async () => {},
        rollbackWindowMs,
        versionId: "v2-previous",
      },
    );
    expect(v2.status).toBe("published");

    const v3 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-03T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY3),
        sleep: async () => {},
        rollbackWindowMs,
        versionId: "v3-active",
      },
    );
    expect(v3.status).toBe("published");

    // Seed two orphaned prefixes (as if Workers crashed mid-run):
    // 1. Expired orphan (12 hours before sweep time)
    await bucket.put("versions/orphan-expired/raw.csv", "partial", {
      customMetadata: { ingestStartedAt: "2025-12-03T06:00:00.000Z" },
    });
    await bucket.put("versions/orphan-expired/spill/part-0001.ndjson", "{}", {
      customMetadata: { ingestStartedAt: "2025-12-03T06:00:05.000Z" },
    });
    // 2. Recent orphan (only 1 hour before sweep time -> inside 6h grace period)
    await bucket.put("versions/orphan-recent/raw.csv", "in-progress", {
      customMetadata: { ingestStartedAt: "2025-12-03T17:00:00.000Z" },
    });

    const sweepRun = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-03T18:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(SAMPLE_TESOURO_CSV_DAY3),
        sleep: async () => {},
        rollbackWindowMs,
      },
    );
    expect(sweepRun.status).toBe("skipped_fresh");
    expect(sweepRun.cleanedOrphans).toEqual(["orphan-expired"]);

    // Expired orphan must be swept; recent orphan, retained v1, previous v2, and active v3 must all survive
    expect(await listAllKeys(bucket, "versions/orphan-expired/")).toEqual([]);
    expect(await listAllKeys(bucket, "versions/orphan-recent/")).toEqual([
      "versions/orphan-recent/raw.csv",
    ]);
    expect(
      (await listAllKeys(bucket, "versions/v1-retained/")).length,
    ).toBeGreaterThan(0);
    expect(
      (await listAllKeys(bucket, "versions/v2-previous/")).length,
    ).toBeGreaterThan(0);
    expect(
      (await listAllKeys(bucket, "versions/v3-active/")).length,
    ).toBeGreaterThan(0);
  });

  it("P2-3: keeps ingestion cron triggers disabled and documents MON-FRI schedule", async () => {
    const wranglerConfig = await readFile(
      resolve(__dirname, "../../workers/tesouro/wrangler.jsonc"),
      "utf8",
    );
    expect(wranglerConfig).toContain("MON-FRI");
    expect(wranglerConfig).not.toMatch(/\* \* 1-5/);
    expect(wranglerConfig).toMatch(/"crons"\s*:\s*\[\s*\]/);
  });

  // -------------------------------------------------------------------------
  // Round 2 review regression tests (P1-2 remaining, P2-1, P2-2)
  // -------------------------------------------------------------------------

  it("Round 2 P1-2: requires exact prior bond/date coverage, rejects interior/multi-day gaps and duplicates hiding losses, and stays race-safe across concurrent promotions", async () => {
    const makeRow = (name: string, date: string, pu = "1.000,00") =>
      `${name};01/03/2029;${date};1,00;1,10;${pu};990,00;995,00`;
    const toCsv = (rows: string[]) => `${[TESOURO_CSV_HEADER, ...rows].join("\n")}\n`;

    const names = ["Tesouro A", "Tesouro B", "Tesouro C"];
    const baseDays = [
      "24/11/2025",
      "25/11/2025",
      "26/11/2025",
      "27/11/2025",
      "28/11/2025",
    ];
    const baseRows = baseDays.flatMap((d) => names.map((n) => makeRow(n, d)));

    const v1 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-11-28T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(toCsv(baseRows)),
        sleep: async () => {},
        maxBufferedRows: 4,
        spillBuckets: 2,
        versionId: "v1-base-5days",
      },
    );
    expect(v1.status).toBe("published");
    expect(v1.rowCount).toBe(15);

    // 1. Interior single-day hole (drops 26/11, adds 01/12 -> same rowCount=15, same minDate, newer maxDate)
    const missingMidDayRows = [
      ...baseRows.filter((r) => !r.includes(";26/11/2025;")),
      ...names.map((n) => makeRow(n, "01/12/2025")),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-01T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(toCsv(missingMidDayRows)),
        sleep: async () => {},
        maxBufferedRows: 4,
        spillBuckets: 2,
      }),
    ).rejects.toThrow(/2025-11-26|history regression|missing/i);

    // Active release must remain intact on 2025-11-28 with full history including 2025-11-26
    const histAfterReject = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro A 2029", history: true },
      new Date("2025-12-01T16:00:00.000Z"),
    );
    expect(histAfterReject.meta.versionId).toBe("v1-base-5days");
    expect(histAfterReject.data.map((d) => d.baseDate)).toEqual([
      "2025-11-24",
      "2025-11-25",
      "2025-11-26",
      "2025-11-27",
      "2025-11-28",
    ]);

    // 2. Same-day repair with complete file (all 5 prior days + 01/12) publishes cleanly (not skipped_fresh!)
    const completeDay1Rows = [
      ...baseRows,
      ...names.map((n) => makeRow(n, "01/12/2025")),
    ];
    const repaired = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T18:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(toCsv(completeDay1Rows)),
        sleep: async () => {},
        maxBufferedRows: 4,
        spillBuckets: 2,
        versionId: "v2-complete-6days",
      },
    );
    expect(repaired.status).toBe("published");
    expect(repaired.rowCount).toBe(18);
    expect(repaired.latestBaseDate).toBe("2025-12-01");

    // 3. Multi-day interior gap (drops 26/11 + 27/11, adds 02/12 + 03/12 -> same rowCount=18)
    const multiDayGapRows = [
      ...completeDay1Rows.filter((r) => !/;(26|27)\/11\/2025;/.test(r)),
      ...names.map((n) => makeRow(n, "02/12/2025")),
      ...names.map((n) => makeRow(n, "03/12/2025")),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-03T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(toCsv(multiDayGapRows)),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/2025-11-26|2025-11-27|history regression|missing/i);

    // 4. Duplicates hiding a lost day (repeats 26/11 three times, omits 27/11, adds 02/12)
    const duplicateMaskRows = [
      ...completeDay1Rows.filter((r) => !r.includes(";27/11/2025;")),
      ...names.map((n) => makeRow(n, "26/11/2025")),
      ...names.map((n) => makeRow(n, "26/11/2025")),
      ...names.map((n) => makeRow(n, "02/12/2025")),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-02T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(toCsv(duplicateMaskRows)),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/duplicate/i);

    // 5. Duplicate (bond, baseDate) rejected even on initial publish with no prior active release
    await clearBucket(bucket);
    const initialDuplicateCsv = toCsv([
      makeRow("Tesouro A", "01/12/2025", "1.000,00"),
      makeRow("Tesouro A", "01/12/2025", "1.001,00"),
    ]);
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-01T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(initialDuplicateCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/duplicate/i);

    // 6. Race-safe across concurrent promotions:
    //    Job A starts against v1 (24..25/11) with candidate [24, 25, 27, 28, 01/12] (missing 26/11).
    //    Before Job A promotes, Job B promotes v2 with [24, 25, 26, 27, 28/11].
    //    Job A must re-check exact date sets against v2 inside the promotion loop and reject!
    await clearBucket(bucket);
    const twoDayRows = ["24/11/2025", "25/11/2025"].flatMap((d) =>
      names.map((n) => makeRow(n, d)),
    );
    const seed = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-11-25T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(toCsv(twoDayRows)),
        sleep: async () => {},
        versionId: "v1-race-seed",
      },
    );
    expect(seed.status).toBe("published");

    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-01T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(toCsv(missingMidDayRows)),
        sleep: async () => {},
        versionId: "v-race-gappy",
        beforePromote: async () => {
          const v2 = await refreshTesouro(
            makeEnv(bucket),
            new Date("2025-11-28T16:00:00.000Z"),
            {
              fetchImpl: makeCsvFetch(toCsv(baseRows)),
              sleep: async () => {},
              versionId: "v2-race-complete",
            },
          );
          expect(v2.status).toBe("published");
        },
      }),
    ).rejects.toThrow(/2025-11-26|history regression|missing/i);

    const afterRace = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro A 2029", history: true },
      new Date("2025-11-28T16:00:00.000Z"),
    );
    expect(afterRace.meta.versionId).toBe("v2-race-complete");
    expect(afterRace.data.map((d) => d.baseDate)).toContain("2025-11-26");
    expect(await listAllKeys(bucket, "versions/v-race-gappy/")).toEqual([]);
  });

  it("Round 2 P2-1a: handles near-maturity, semi-annual coupon blackout, and single suspended bonds while retaining history and rejecting truncated quotes", async () => {
    const row = (name: string, mat: string, date: string, pu = "1.000,00") =>
      `${name};${mat};${date};1,00;1,10;${pu};990,00;995,00`;
    const toCsv = (rows: string[]) => `${[TESOURO_CSV_HEADER, ...rows].join("\n")}\n`;

    // Case A: Near-maturity bond (matures 05/12/2025) stops quoting on 02/12..05/12 while retaining history
    const selic = (d: string) => row("Tesouro Selic", "01/03/2029", d);
    const maturing = (d: string) => row("Tesouro Prefixado", "05/12/2025", d);
    const base = [
      selic("28/11/2025"),
      maturing("28/11/2025"),
      selic("01/12/2025"),
      maturing("01/12/2025"),
    ];
    const r0 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(base)), sleep: async () => {} },
    );
    expect(r0.status).toBe("published");

    const acc = [...base];
    for (const [brDate, isoNow, expectedStatus] of [
      ["02/12/2025", "2025-12-02T16:00:00.000Z", "partial"],
      ["03/12/2025", "2025-12-03T16:00:00.000Z", "partial"],
      ["04/12/2025", "2025-12-04T16:00:00.000Z", "partial"],
      ["05/12/2025", "2025-12-05T16:00:00.000Z", "current"],
    ] as const) {
      acc.push(selic(brDate));
      const report = await refreshTesouro(makeEnv(bucket), new Date(isoNow), {
        fetchImpl: makeCsvFetch(toCsv(acc)),
        sleep: async () => {},
      });
      expect(report.status).toBe("published");
      const status = await getTesouroStatusFromBucket(bucket, new Date(isoNow));
      expect(status.status).toBe(expectedStatus);
      expect(report.missingCurrentBonds).toHaveLength(
        expectedStatus === "partial" ? 1 : 0,
      );
    }

    // Maturing bond's history must be 100% retained even after it stopped quoting
    const maturingHist = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro Prefixado 2025", history: true },
      new Date("2025-12-05T16:00:00.000Z"),
    );
    expect(maturingHist.data.map((d) => d.baseDate)).toEqual([
      "2025-11-28",
      "2025-12-01",
    ]);

    // Near-maturity exemption must NEVER allow dropping prior history rows
    const droppedMaturingHistory = acc.filter(
      (r) => !r.includes("05/12/2025;28/11/2025"),
    );
    droppedMaturingHistory.push(selic("08/12/2025"));
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-08T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(toCsv(droppedMaturingHistory)),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/2025-11-28|history regression|missing/i);

    // Case B: Semi-annual coupon blackout (IPCA+ com Juros Semestrais maturing 15/05/2035 pauses 3 days before 15/11 coupon)
    await clearBucket(bucket);
    const couponBond = (d: string) =>
      row("Tesouro IPCA+ com Juros Semestrais", "15/05/2035", d);
    const preCoupon = [
      selic("10/11/2025"),
      couponBond("10/11/2025"),
      selic("11/11/2025"),
      couponBond("11/11/2025"),
    ];
    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-11-11T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(preCoupon)), sleep: async () => {} },
    );
    const duringCoupon = [...preCoupon, selic("12/11/2025")];
    const couponReport = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-11-12T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(duringCoupon)), sleep: async () => {} },
    );
    expect(couponReport.status).toBe("published");
    const couponHist = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Juros Semestrais 2035", history: true },
      new Date("2025-11-12T16:00:00.000Z"),
    );
    expect(couponHist.data.map((d) => d.baseDate)).toEqual([
      "2025-11-10",
      "2025-11-11",
    ]);

    // Case C: Small catalog (2 long-dated non-coupon bonds) must REJECT 50% missing latest quotes
    await clearBucket(bucket);
    const longBond = (d: string) => row("Tesouro IPCA+", "15/05/2035", d);
    const twoLongBase = [
      selic("01/12/2025"),
      longBond("01/12/2025"),
    ];
    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(twoLongBase)), sleep: async () => {} },
    );
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-02T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(toCsv([...twoLongBase, selic("02/12/2025")])),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/current quotes|coverage regression/i);

    // Case D: Realistic 20-bond catalog allows 1 suspended bond (19/20 = 95%) retaining full history,
    //         while rejecting truncated quotes (e.g. 16/20 = 80%)
    await clearBucket(bucket);
    const catalog = Array.from(
      { length: 20 },
      (_, i) => `Tesouro Cat${String(i + 1).padStart(2, "0")}`,
    );
    const catDay1 = catalog.map((n) => row(n, "01/03/2029", "01/12/2025"));
    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(catDay1)), sleep: async () => {} },
    );

    // Truncated Day 2 (only 16/20 quoted = 80%) must be rejected
    const catTruncated = [
      ...catDay1,
      ...catalog.slice(0, 16).map((n) => row(n, "01/03/2029", "02/12/2025")),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-02T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(toCsv(catTruncated)),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/current quotes|coverage regression/i);

    // Single suspended bond on Day 2 (19/20 = 95%, full history retained) publishes cleanly
    const catOneSuspended = [
      ...catDay1,
      ...catalog.slice(1).map((n) => row(n, "01/03/2029", "02/12/2025")),
    ];
    const suspendedReport = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(catOneSuspended)), sleep: async () => {} },
    );
    expect(suspendedReport.status).toBe("published");
    expect(suspendedReport.currentCount).toBe(19);
    expect(suspendedReport.bondCount).toBe(20);
    const suspendedHist = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro Cat01 2029", history: true },
      new Date("2025-12-02T16:00:00.000Z"),
    );
    expect(suspendedHist.data.map((d) => d.baseDate)).toEqual(["2025-12-01"]);
  });

  it("Round 2 P2-1b: supports a deliberate one-time R2 operator override scoped to source/version without public routes or persistent bypasses", async () => {
    const OVERRIDE_KEY = "overrides/history-correction.json";
    const sha256 = (text: string) =>
      createHash("sha256").update(text, "utf8").digest("hex");
    const makeRow = (name: string, date: string, pu = "1.000,00") =>
      `${name};01/03/2029;${date};1,00;1,10;${pu};990,00;995,00`;
    const toCsv = (rows: string[]) => `${[TESOURO_CSV_HEADER, ...rows].join("\n")}\n`;

    // Verify private Worker contract: no public fetch route, triggers still off
    expect("fetch" in tesouroWorker).toBe(false);
    expect(typeof tesouroWorker.scheduled).toBe("function");

    const day1Csv = toCsv([
      makeRow("Tesouro A", "27/11/2025"),
      makeRow("Tesouro B", "27/11/2025"),
      makeRow("Tesouro A", "01/12/2025"),
      makeRow("Tesouro B", "01/12/2025"),
    ]);
    const v1 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(day1Csv),
        sleep: async () => {},
        versionId: "v1-override-base",
      },
    );
    expect(v1.status).toBe("published");

    // Genuine verified upstream correction: removes an erroneous 27/11 row for Tesouro B on same day 01/12
    const correctedCsv = toCsv([
      makeRow("Tesouro A", "27/11/2025"),
      makeRow("Tesouro A", "01/12/2025"),
      makeRow("Tesouro B", "01/12/2025"),
    ]);
    const correctedSha = sha256(correctedCsv);
    const sameDayLater = new Date("2025-12-01T19:00:00.000Z");

    // 1. Override exceeding 72h TTL is rejected (no persistent bypass)
    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v1-override-base",
        expectedRawSha256: correctedSha,
        expectedLatestBaseDate: "2025-12-01",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2026-06-01T00:00:00.000Z",
        operator: "ops@example.test",
        reason: "Verified upstream correction removing duplicate settlement date",
      }),
    );
    await expect(
      refreshTesouro(makeEnv(bucket), sameDayLater, {
        fetchImpl: makeCsvFetch(correctedCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/72|window|persistent|expiresAt/i);

    // 2. Expired override does not activate (normal skipped_fresh / regression rejection applies)
    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v1-override-base",
        expectedRawSha256: correctedSha,
        expectedLatestBaseDate: "2025-12-01",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-01T18:00:00.000Z",
        operator: "ops@example.test",
        reason: "Expired correction override must never activate",
      }),
    );
    await expect(
      refreshTesouro(makeEnv(bucket), sameDayLater, {
        fetchImpl: makeCsvFetch(correctedCsv),
        sleep: async () => {},
        force: true,
      }),
    ).rejects.toThrow(/coverage regression|history regression|2025-11-27|missing/i);

    // 3. Override scoped to wrong SHA-256, wrong sourceUrl, or wrong latestBaseDate does not activate
    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v1-override-base",
        expectedRawSha256: "0".repeat(64),
        expectedLatestBaseDate: "2025-12-01",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-02T19:00:00.000Z",
        operator: "ops@example.test",
        reason: "Scoped to different source file digest",
      }),
    );
    await expect(
      refreshTesouro(makeEnv(bucket), sameDayLater, {
        fetchImpl: makeCsvFetch(correctedCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/coverage regression|history regression|2025-11-27|missing/i);

    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v1-override-base",
        expectedRawSha256: correctedSha,
        expectedLatestBaseDate: "2025-12-01",
        expectedSourceUrl: "https://other-env.example.test/other.csv",
        expiresAt: "2025-12-02T19:00:00.000Z",
        operator: "ops@example.test",
        reason: "Scoped to a different source URL",
      }),
    );
    await expect(
      refreshTesouro(makeEnv(bucket), sameDayLater, {
        fetchImpl: makeCsvFetch(correctedCsv),
        sleep: async () => {},
        force: true,
      }),
    ).rejects.toThrow(/coverage regression|history regression|2025-11-27|missing/i);

    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v1-override-base",
        expectedRawSha256: correctedSha,
        expectedLatestBaseDate: "2025-12-02",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-02T19:00:00.000Z",
        operator: "ops@example.test",
        reason: "Scoped to a different expectedLatestBaseDate",
      }),
    );
    await expect(
      refreshTesouro(makeEnv(bucket), sameDayLater, {
        fetchImpl: makeCsvFetch(correctedCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/coverage regression|history regression|2025-11-27|missing/i);

    // 4. Valid scoped one-time override executes through real Worker scheduled() entry point
    //    (same-day correction without force:true, consumes & deletes override, retains v1 for rollback)
    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v1-override-base",
        expectedRawSha256: correctedSha,
        expectedLatestBaseDate: "2025-12-01",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-02T19:00:00.000Z",
        operator: "ops@example.test",
        reason: "Verified upstream correction removing erroneous 2025-11-27 row for Tesouro B",
      }),
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = makeCsvFetch(correctedCsv);
    try {
      await tesouroWorker.scheduled!(
        {
          scheduledTime: sameDayLater.getTime(),
          cron: "",
          noRetry() {},
        },
        makeEnv(bucket),
        {
          waitUntil() {},
          passThroughOnException() {},
          props: {},
        } as unknown as ExecutionContext,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    // Override must be automatically consumed/deleted and corrected release published
    expect(await bucket.get(OVERRIDE_KEY)).toBeNull();
    const afterOverrideStatus = await getTesouroStatusFromBucket(
      bucket,
      sameDayLater,
    );
    expect(afterOverrideStatus.status).toBe("current");
    expect(afterOverrideStatus.versionId).not.toBe("v1-override-base");
    const bHist = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro B 2029", history: true },
      sameDayLater,
    );
    expect(bHist.data.map((d) => d.baseDate)).toEqual(["2025-12-01"]);

    // 5. Re-planting the same old override (stale expectedActiveVersionId) must NOT allow another regression
    const furtherDroppedCsv = toCsv([
      makeRow("Tesouro A", "02/12/2025"),
      makeRow("Tesouro B", "02/12/2025"),
    ]);
    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v1-override-base",
        expectedRawSha256: sha256(furtherDroppedCsv),
        expectedLatestBaseDate: "2025-12-02",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-03T16:00:00.000Z",
        operator: "ops@example.test",
        reason: "Stale override targeting already superseded v1",
      }),
    );
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-02T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(furtherDroppedCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/coverage regression|history regression|2025-11-27|2025-12-01|missing/i);

    // 6. Concurrent promotion invalidates an in-flight override before promotion
    const currentActiveId = afterOverrideStatus.versionId!;
    const day2CompleteCsv = toCsv([
      makeRow("Tesouro A", "27/11/2025"),
      makeRow("Tesouro A", "01/12/2025"),
      makeRow("Tesouro B", "01/12/2025"),
      makeRow("Tesouro A", "02/12/2025"),
      makeRow("Tesouro B", "02/12/2025"),
    ]);
    const day3CorrectedCsv = toCsv([
      makeRow("Tesouro A", "01/12/2025"),
      makeRow("Tesouro B", "01/12/2025"),
      makeRow("Tesouro A", "03/12/2025"),
      makeRow("Tesouro B", "03/12/2025"),
    ]);
    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: currentActiveId,
        expectedRawSha256: sha256(day3CorrectedCsv),
        expectedLatestBaseDate: "2025-12-03",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-04T16:00:00.000Z",
        operator: "ops@example.test",
        reason: "Correction scoped strictly to currentActiveId before concurrent race",
      }),
    );
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-03T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(day3CorrectedCsv),
        sleep: async () => {},
        beforePromote: async () => {
          // Concurrent run publishes day2CompleteCsv -> active versionId changes!
          const r = await refreshTesouro(
            makeEnv(bucket),
            new Date("2025-12-02T16:00:00.000Z"),
            {
              fetchImpl: makeCsvFetch(day2CompleteCsv),
              sleep: async () => {},
              versionId: "v-concurrent-override-breaker",
            },
          );
          expect(r.status).toBe("published");
        },
      }),
    ).rejects.toThrow(/coverage regression|history regression|2025-11-27|2025-12-02|missing/i);

    // 7. Scoped override with allowHistoryReduction: false allows verified suspension ONLY when full history is intact
    const suspendedOnlyCsv = toCsv([
      makeRow("Tesouro A", "27/11/2025"),
      makeRow("Tesouro A", "01/12/2025"),
      makeRow("Tesouro B", "01/12/2025"),
      makeRow("Tesouro A", "02/12/2025"),
      makeRow("Tesouro B", "02/12/2025"),
      makeRow("Tesouro A", "03/12/2025"),
    ]);
    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v-concurrent-override-breaker",
        expectedRawSha256: sha256(suspendedOnlyCsv),
        expectedLatestBaseDate: "2025-12-03",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-04T16:00:00.000Z",
        operator: "ops@example.test",
        reason: "Verified suspension of Tesouro B on 2025-12-03 with history intact",
        allowHistoryReduction: false,
        allowMissingCurrentQuotes: true,
      }),
    );
    const suspendedOverrideReport = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-03T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(suspendedOnlyCsv),
        sleep: async () => {},
      },
    );
    expect(suspendedOverrideReport.status).toBe("published");
    expect(suspendedOverrideReport.overrideApplied?.operator).toBe(
      "ops@example.test",
    );
    expect(await bucket.get(OVERRIDE_KEY)).toBeNull();

    // 8. Even a valid matching override NEVER bypasses duplicate (bond, baseDate) or future-date rejection
    const dupWithOverrideCsv = toCsv([
      makeRow("Tesouro A", "03/12/2025", "1.000,00"),
      makeRow("Tesouro A", "03/12/2025", "1.005,00"),
    ]);
    await bucket.put(
      OVERRIDE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: suspendedOverrideReport.versionId!,
        expectedRawSha256: sha256(dupWithOverrideCsv),
        expectedLatestBaseDate: "2025-12-03",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-04T16:00:00.000Z",
        operator: "ops@example.test",
        reason: "Attempted override on duplicate rows must still fail",
      }),
    );
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-03T18:00:00.000Z"), {
        fetchImpl: makeCsvFetch(dupWithOverrideCsv),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/duplicate/i);
  });

  it("Round 2 P2-2: retains candidate objects when active.json put throws even if re-read sees old manifest, and relies on delayed orphan sweep", async () => {
    const makeRow = (name: string, date: string, pu = "1.000,00") =>
      `${name};01/03/2029;${date};1,00;1,10;${pu};990,00;995,00`;
    const toCsv = (rows: string[]) => `${[TESOURO_CSV_HEADER, ...rows].join("\n")}\n`;

    const day1Csv = toCsv([makeRow("Tesouro Selic", "01/12/2025", "15.000,00")]);
    const day2Csv = toCsv([
      makeRow("Tesouro Selic", "01/12/2025", "15.000,00"),
      makeRow("Tesouro Selic", "02/12/2025", "15.050,00"),
    ]);

    // Case A: Late commit 250ms after active.json put throws (both immediate re-reads still see v1)
    const v1 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(day1Csv),
        sleep: async () => {},
        versionId: "v1-before-late-commit",
      },
    );
    expect(v1.status).toBe("published");

    let delayedCommit: Promise<unknown> | null = null;
    const lateCommitBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            if (key === "active.json") {
              delayedCommit = new Promise((r) => setTimeout(r, 250)).then(() =>
                (target.put as (...a: unknown[]) => Promise<unknown>)(
                  key,
                  ...args,
                ),
              );
              throw new Error("Simulated timeout before delayed R2 commit");
            }
            return (target.put as (...a: unknown[]) => Promise<unknown>)(
              key,
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const day2Now = new Date("2025-12-02T16:00:00.000Z");
    await expect(
      refreshTesouro(makeEnv(lateCommitBucket), day2Now, {
        fetchImpl: makeCsvFetch(day2Csv),
        sleep: async () => {},
        versionId: "v2-late-commit",
      }),
    ).rejects.toThrow("Simulated timeout before delayed R2 commit");

    // Candidate objects MUST be retained immediately after the ambiguous promotion throw
    expect(
      (await listAllKeys(bucket, "versions/v2-late-commit/")).length,
    ).toBeGreaterThan(0);

    // Once the delayed active.json commit lands, readers MUST succeed with zero missing objects
    await delayedCommit;
    const afterLateCommit = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra" },
      day2Now,
    );
    expect(afterLateCommit.meta.versionId).toBe("v2-late-commit");
    expect(afterLateCommit.data).toHaveLength(1);
    expect(afterLateCommit.data[0]!.puCompra).toBe(15050);

    // Case B: Ambiguous promotion throw that genuinely NEVER commits -> retained during grace period, swept after 6h
    await clearBucket(bucket);
    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(day1Csv),
        sleep: async () => {},
        versionId: "v1-stable",
      },
    );

    const neverCommitBucket = new Proxy(bucket, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (key: string, ...args: unknown[]) => {
            if (key === "active.json") {
              throw new Error("Simulated timeout with no server commit");
            }
            return (target.put as (...a: unknown[]) => Promise<unknown>)(
              key,
              ...args,
            );
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await expect(
      refreshTesouro(makeEnv(neverCommitBucket), day2Now, {
        fetchImpl: makeCsvFetch(day2Csv),
        sleep: async () => {},
        versionId: "v2-never-committed",
      }),
    ).rejects.toThrow("Simulated timeout with no server commit");

    // Retained immediately and still retained 1 hour later (inside 6h grace period)
    expect(
      (await listAllKeys(bucket, "versions/v2-never-committed/")).length,
    ).toBeGreaterThan(0);

    const oneHourLater = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T17:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(day2Csv),
        sleep: async () => {},
        versionId: "v2-real-publish",
      },
    );
    expect(oneHourLater.status).toBe("published");
    expect(oneHourLater.cleanedOrphans).toEqual([]);
    expect(
      (await listAllKeys(bucket, "versions/v2-never-committed/")).length,
    ).toBeGreaterThan(0);

    // After >6 hours, delayed orphan sweep cleans up v2-never-committed while keeping v1-stable and v2-real-publish
    const sevenHoursLater = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T23:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(day2Csv),
        sleep: async () => {},
      },
    );
    expect(sevenHoursLater.status).toBe("skipped_fresh");
    expect(sevenHoursLater.cleanedOrphans).toEqual(["v2-never-committed"]);
    expect(await listAllKeys(bucket, "versions/v2-never-committed/")).toEqual([]);
    expect(
      (await listAllKeys(bucket, "versions/v2-real-publish/")).length,
    ).toBeGreaterThan(0);
    expect(
      (await listAllKeys(bucket, "versions/v1-stable/")).length,
    ).toBeGreaterThan(0);
  });

  // -------------------------------------------------------------------------
  // Task 8 prerequisite (Round 3 P2): Missing latest-day quotes tracking,
  // same-day repair, anti-compounding, coupon gaps, maturity/operator clearing,
  // visible warnings, and legacy manifest compatibility.
  // -------------------------------------------------------------------------

  it("Round 3 P2: tracks missing unmatured latest-day quotes, allows same-day repair, prevents compounding losses, and warns in reader/provider", async () => {
    const names = Array.from(
      { length: 20 },
      (_, i) => `Tesouro T${String(i).padStart(2, "0")}`,
    );
    const makeRow = (name: string, date: string, pu = "1.000,00") =>
      `${name};01/03/2029;${date};1,00;1,10;${pu};990,00;995,00`;
    const toCsv = (rows: string[]) => `${[TESOURO_CSV_HEADER, ...rows].join("\n")}\n`;

    const d1 = names.map((n) => makeRow(n, "01/12/2025"));
    const day1Now = new Date("2025-12-01T16:00:00.000Z");
    const r1 = await refreshTesouro(makeEnv(bucket), day1Now, {
      fetchImpl: makeCsvFetch(toCsv(d1)),
      sleep: async () => {},
      versionId: "v1-all-20",
    });
    expect(r1.status).toBe("published");
    expect(r1.missingCurrentBonds).toEqual([]);

    // Day 2 at 16:00Z: partial file (18/20, missing T18 and T19) -> allowed (doesn't block legitimate suspensions)
    // but MUST persist missingCurrentBonds in manifest & RefreshReport and mark status "partial" with a warning
    const d2PartialRows = [
      ...d1,
      ...names.slice(0, 18).map((n) => makeRow(n, "02/12/2025")),
    ];
    const day2Noon = new Date("2025-12-02T16:00:00.000Z");
    const r2 = await refreshTesouro(makeEnv(bucket), day2Noon, {
      fetchImpl: makeCsvFetch(toCsv(d2PartialRows)),
      sleep: async () => {},
      versionId: "v2-partial-18",
    });
    expect(r2.status).toBe("published");
    expect(r2.currentCount).toBe(18);
    expect(r2.missingCurrentBonds).toEqual([
      expect.objectContaining({
        type: "Tesouro T18 2029",
        lastBaseDate: "2025-12-01",
        firstMissingDate: "2025-12-02",
      }),
      expect.objectContaining({
        type: "Tesouro T19 2029",
        lastBaseDate: "2025-12-01",
        firstMissingDate: "2025-12-02",
      }),
    ]);
    expect(r2.warning).toMatch(/missing latest quotes.*2 unmatured/i);

    // Persisted in active.json manifest
    const activeJson = JSON.parse(await (await bucket.get("active.json"))!.text()) as {
      missingCurrentBonds?: Array<{ type: string }>;
    };
    expect(activeJson.missingCurrentBonds?.map((b) => b.type)).toEqual([
      "Tesouro T18 2029",
      "Tesouro T19 2029",
    ]);

    // Reader status & query meta & provider freshness warning must NOT report silent "current"
    const partialStatus = await getTesouroStatusFromBucket(bucket, day2Noon);
    expect(partialStatus.status).toBe("partial");
    expect(partialStatus.stale).toBe(false);
    expect(partialStatus.incomplete).toBe(true);
    expect(partialStatus.warning).toMatch(
      /missing latest quotes.*Tesouro T18 2029/i,
    );

    const partialQuery = await queryTesouroBondsFromBucket(
      bucket,
      { type: "compra", limit: 50 },
      day2Noon,
    );
    expect(partialQuery.meta.status).toBe("partial");
    expect(partialQuery.meta.incomplete).toBe(true);
    expect(partialQuery.meta.missingCurrentCount).toBe(2);
    expect(partialQuery.meta.warning).toMatch(/missing latest quotes/i);

    setTestTesouroBucketResolver(() => bucket);
    setTestTesouroNow(() => day2Noon);
    const providerWarning = await tesouroPrices.getFreshnessWarning!();
    expect(providerWarning).toMatch(/missing latest quotes/i);

    // Later same day (18:00Z) with unchanged 18/20 CSV -> MUST NOT return skipped_fresh; checks and returns unchanged
    const r2Unchanged = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T18:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(toCsv(d2PartialRows)),
        sleep: async () => {},
      },
    );
    expect(r2Unchanged.status).toBe("unchanged");
    expect(r2Unchanged.missingCurrentBonds).toHaveLength(2);

    // Same-day repair (20:00Z): complete 20/20 CSV arrives -> MUST publish (NOT skipped_fresh) and clear missingCurrentBonds!
    const d2FullRows = [
      ...d1,
      ...names.map((n) => makeRow(n, "02/12/2025")),
    ];
    const day2Evening = new Date("2025-12-02T20:00:00.000Z");
    const r2Repaired = await refreshTesouro(makeEnv(bucket), day2Evening, {
      fetchImpl: makeCsvFetch(toCsv(d2FullRows)),
      sleep: async () => {},
      versionId: "v2-repaired-20",
    });
    expect(r2Repaired.status).toBe("published");
    expect(r2Repaired.currentCount).toBe(20);
    expect(r2Repaired.missingCurrentBonds).toEqual([]);
    expect(r2Repaired.warning).toBeUndefined();

    const repairedStatus = await getTesouroStatusFromBucket(bucket, day2Evening);
    expect(repairedStatus.status).toBe("current");
    expect(repairedStatus.warning).toBeNull();

    const t19History = await queryTesouroBondsFromBucket(
      bucket,
      { title: "Tesouro T19 2029", history: true },
      day2Evening,
    );
    expect(t19History.data.map((d) => d.baseDate)).toEqual([
      "2025-12-01",
      "2025-12-02",
    ]);

    // Once complete, a later same-day run DOES return skipped_fresh
    const r2Fresh = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T21:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(toCsv(d2FullRows)),
        sleep: async () => {},
      },
    );
    expect(r2Fresh.status).toBe("skipped_fresh");

    // Anti-compounding & persistent tracking across successive days:
    // Start fresh with Day 1 (20/20), Day 2 (18/20)
    await clearBucket(bucket);
    await refreshTesouro(makeEnv(bucket), day1Now, {
      fetchImpl: makeCsvFetch(toCsv(d1)),
      sleep: async () => {},
    });
    await refreshTesouro(makeEnv(bucket), day2Noon, {
      fetchImpl: makeCsvFetch(toCsv(d2PartialRows)),
      sleep: async () => {},
    });

    // Day 3 dropping further to 17/20 (< 90% of original 20 expected) MUST be rejected (no compounding 18 -> 17 -> 16...)
    const d3Compounded17 = [
      ...d2PartialRows,
      ...names.slice(0, 17).map((n) => makeRow(n, "03/12/2025")),
    ];
    await expect(
      refreshTesouro(makeEnv(bucket), new Date("2025-12-03T16:00:00.000Z"), {
        fetchImpl: makeCsvFetch(toCsv(d3Compounded17)),
        sleep: async () => {},
      }),
    ).rejects.toThrow(/current quotes|coverage regression/i);

    // Day 3 with same 18/20 (ongoing legitimate 2-bond suspension) publishes while persisting T18/T19 & firstMissingDate=2025-12-02
    const d3Same18 = [
      ...d2PartialRows,
      ...names.slice(0, 18).map((n) => makeRow(n, "03/12/2025")),
    ];
    const day3Now = new Date("2025-12-03T16:00:00.000Z");
    const r3 = await refreshTesouro(makeEnv(bucket), day3Now, {
      fetchImpl: makeCsvFetch(toCsv(d3Same18)),
      sleep: async () => {},
    });
    expect(r3.status).toBe("published");
    expect(r3.missingCurrentBonds).toEqual([
      expect.objectContaining({
        type: "Tesouro T18 2029",
        firstMissingDate: "2025-12-02",
      }),
      expect.objectContaining({
        type: "Tesouro T19 2029",
        firstMissingDate: "2025-12-02",
      }),
    ]);
    expect((await getTesouroStatusFromBucket(bucket, day3Now)).status).toBe("partial");

    // Day 4 with all 20/20 (including backfilled dates) clears missingCurrentBonds and restores "current"
    const d4Healed = [
      ...d3Same18,
      makeRow("Tesouro T18", "02/12/2025"),
      makeRow("Tesouro T19", "02/12/2025"),
      makeRow("Tesouro T18", "03/12/2025"),
      makeRow("Tesouro T19", "03/12/2025"),
      ...names.map((n) => makeRow(n, "04/12/2025")),
    ];
    const day4Now = new Date("2025-12-04T16:00:00.000Z");
    const r4 = await refreshTesouro(makeEnv(bucket), day4Now, {
      fetchImpl: makeCsvFetch(toCsv(d4Healed)),
      sleep: async () => {},
    });
    expect(r4.status).toBe("published");
    expect(r4.missingCurrentBonds).toEqual([]);
    expect((await getTesouroStatusFromBucket(bucket, day4Now)).status).toBe("current");
  });

  it("Round 3 P2: persists coupon-window gaps, enforces return after coupon window, and clears on return", async () => {
    const row = (name: string, mat: string, date: string) =>
      `${name};${mat};${date};1,00;1,10;1.000,00;990,00;995,00`;
    const toCsv = (rows: string[]) => `${[TESOURO_CSV_HEADER, ...rows].join("\n")}\n`;

    const selic = (d: string) => row("Tesouro Selic", "01/03/2029", d);
    const coupons = Array.from(
      { length: 9 },
      (_, i) => (d: string) =>
        row("Tesouro IPCA+ com Juros Semestrais", `15/05/${2030 + i}`, d),
    );

    const d1 = [selic("07/11/2025"), ...coupons.map((fn) => fn("07/11/2025"))];
    const r1 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-11-07T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(d1)), sleep: async () => {} },
    );
    expect(r1.status).toBe("published");

    // 10/11/2025 (5 days before 15/11 coupon): all 9 coupon bonds missing -> publishes (does not block Selic),
    // but persists all 9 unmatured coupon bonds in missingCurrentBonds and marks status "partial" (NOT "current")
    const d2MissingCoupons = [...d1, selic("10/11/2025")];
    const nov10 = new Date("2025-11-10T16:00:00.000Z");
    const r2 = await refreshTesouro(makeEnv(bucket), nov10, {
      fetchImpl: makeCsvFetch(toCsv(d2MissingCoupons)),
      sleep: async () => {},
    });
    expect(r2.status).toBe("published");
    expect(r2.currentCount).toBe(1);
    expect(r2.missingCurrentBonds).toHaveLength(9);
    expect((await getTesouroStatusFromBucket(bucket, nov10)).status).toBe("partial");

    // After 15/11 coupon window (17/11, 18/11, 24/11): still missing all 9 coupon bonds MUST be rejected!
    let acc = [...d2MissingCoupons];
    for (const day of ["17", "18", "24"] as const) {
      acc = [...acc, selic(`${day}/11/2025`)];
      await expect(
        refreshTesouro(
          makeEnv(bucket),
          new Date(`2025-11-${day}T16:00:00.000Z`),
          { fetchImpl: makeCsvFetch(toCsv(acc)), sleep: async () => {} },
        ),
      ).rejects.toThrow(/current quotes|coverage regression/i);
    }

    // Status on 17/11 must remain stale + incomplete with warning
    const nov17Status = await getTesouroStatusFromBucket(
      bucket,
      new Date("2025-11-17T16:00:00.000Z"),
    );
    expect(nov17Status.status).toBe("stale");
    expect(nov17Status.incomplete).toBe(true);
    expect(nov17Status.missingCurrentBonds).toHaveLength(9);
    expect(nov17Status.warning).toMatch(/stale.*missing latest quotes/i);

    // Once all 9 coupon bonds return on 17/11/2025 -> publishes, clears missingCurrentBonds, returns to "current"
    const nov17Complete = [
      ...d2MissingCoupons,
      selic("17/11/2025"),
      ...coupons.map((fn) => fn("17/11/2025")),
    ];
    const nov17Now = new Date("2025-11-17T18:00:00.000Z");
    const rHealed = await refreshTesouro(makeEnv(bucket), nov17Now, {
      fetchImpl: makeCsvFetch(toCsv(nov17Complete)),
      sleep: async () => {},
    });
    expect(rHealed.status).toBe("published");
    expect(rHealed.currentCount).toBe(10);
    expect(rHealed.missingCurrentBonds).toEqual([]);
    expect((await getTesouroStatusFromBucket(bucket, nov17Now)).status).toBe("current");
  });

  it("Round 3 P2: clears missing bonds once matured or operator-acknowledged and preserves prior manifest compatibility", async () => {
    const row = (name: string, mat: string, date: string) =>
      `${name};${mat};${date};1,00;1,10;1.000,00;990,00;995,00`;
    const toCsv = (rows: string[]) => `${[TESOURO_CSV_HEADER, ...rows].join("\n")}\n`;
    const sha256 = (text: string) =>
      createHash("sha256").update(text, "utf8").digest("hex");

    // 1. Legacy manifest compatibility: strip missingCurrentBonds from active.json
    const selic = (d: string) => row("Tesouro Selic", "01/03/2029", d);
    const maturing = (d: string) => row("Tesouro Prefixado", "05/12/2025", d);
    const baseRows = [selic("01/12/2025"), maturing("01/12/2025")];
    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(toCsv(baseRows)),
        sleep: async () => {},
        versionId: "v1-legacy-compat",
      },
    );
    const activeRaw = JSON.parse(await (await bucket.get("active.json"))!.text()) as Record<
      string,
      unknown
    >;
    delete activeRaw.missingCurrentBonds;
    await bucket.put("active.json", JSON.stringify(activeRaw));

    const legacyStatus = await getTesouroStatusFromBucket(
      bucket,
      new Date("2025-12-01T16:00:00.000Z"),
    );
    expect(legacyStatus.status).toBe("current");
    expect(legacyStatus.missingCurrentBonds).toEqual([]);

    // 2. Maturing bond stops quoting on 02/12..04/12 -> recorded while unmatured, automatically cleared on maturity 05/12
    const day2Rows = [...baseRows, selic("02/12/2025")];
    const rDay2 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(day2Rows)), sleep: async () => {} },
    );
    expect(rDay2.status).toBe("published");
    expect(rDay2.missingCurrentBonds.map((b) => b.type)).toEqual([
      "Tesouro Prefixado 2025",
    ]);
    expect(
      (await getTesouroStatusFromBucket(bucket, new Date("2025-12-02T16:00:00.000Z"))).status,
    ).toBe("partial");

    const day5Rows = [...day2Rows, selic("05/12/2025")];
    const rDay5 = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-05T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(day5Rows)), sleep: async () => {} },
    );
    expect(rDay5.status).toBe("published");
    expect(rDay5.missingCurrentBonds).toEqual([]);
    expect(
      (await getTesouroStatusFromBucket(bucket, new Date("2025-12-05T16:00:00.000Z"))).status,
    ).toBe("current");

    // 3. Operator acknowledgement via private one-time R2 override clears a permanently suspended unmatured bond
    await clearBucket(bucket);
    const catalog = Array.from(
      { length: 20 },
      (_, i) => `Tesouro Ack${String(i).padStart(2, "0")}`,
    );
    const ackDay1 = catalog.map((n) => row(n, "01/03/2029", "01/12/2025"));
    await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-01T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(toCsv(ackDay1)), sleep: async () => {} },
    );
    const ackDay2Csv = toCsv([
      ...ackDay1,
      ...catalog.slice(1).map((n) => row(n, "01/03/2029", "02/12/2025")),
    ]);
    const rMissing = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T16:00:00.000Z"),
      {
        fetchImpl: makeCsvFetch(ackDay2Csv),
        sleep: async () => {},
        versionId: "v2-ack-missing",
      },
    );
    expect(rMissing.status).toBe("published");
    const missingId = rMissing.missingCurrentBonds[0]?.id;
    expect(missingId).toBeTruthy();

    await bucket.put(
      "overrides/history-correction.json",
      JSON.stringify({
        schemaVersion: 1,
        expectedActiveVersionId: "v2-ack-missing",
        expectedRawSha256: sha256(ackDay2Csv),
        expectedLatestBaseDate: "2025-12-02",
        expectedSourceUrl: SOURCE_URL,
        expiresAt: "2025-12-03T18:00:00.000Z",
        operator: "ops@example.test",
        reason: "Acknowledge Tesouro Ack00 2029 early retirement with full history kept",
        allowHistoryReduction: false,
        allowMissingCurrentQuotes: false,
        acknowledgeMissingBondIds: [missingId],
      }),
    );

    const rAcked = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-02T18:00:00.000Z"),
      { fetchImpl: makeCsvFetch(ackDay2Csv), sleep: async () => {} },
    );
    expect(rAcked.status).toBe("published");
    expect(rAcked.missingCurrentBonds).toEqual([]);
    expect(
      (await getTesouroStatusFromBucket(bucket, new Date("2025-12-02T18:00:00.000Z"))).status,
    ).toBe("current");
    expect(await bucket.get("overrides/history-correction.json")).toBeNull();

    // Next day stays current without re-expecting the acknowledged bond (while keeping its history)
    const ackDay3Csv = toCsv([
      ...ackDay1,
      ...catalog.slice(1).map((n) => row(n, "01/03/2029", "02/12/2025")),
      ...catalog.slice(1).map((n) => row(n, "01/03/2029", "03/12/2025")),
    ]);
    const rAfterAck = await refreshTesouro(
      makeEnv(bucket),
      new Date("2025-12-03T16:00:00.000Z"),
      { fetchImpl: makeCsvFetch(ackDay3Csv), sleep: async () => {} },
    );
    expect(rAfterAck.status).toBe("published");
    expect(rAfterAck.missingCurrentBonds).toEqual([]);
    expect(
      (await getTesouroStatusFromBucket(bucket, new Date("2025-12-03T16:00:00.000Z"))).status,
    ).toBe("current");
  });
});
