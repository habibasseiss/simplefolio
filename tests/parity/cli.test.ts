import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toIsoDate } from "@/domain/dates";
import { computeContributionChart } from "@/domain/portfolio/chart";
import { sortLedger } from "@/domain/portfolio/position";
import { summarizePortfolio } from "@/domain/portfolio/summary";
import { rateDateOf } from "@/domain/tax/tax-report";
import { serializeTransactions } from "@/domain/transaction/csv";
import {
  PROVIDER_INPUTS_FILENAME,
  SNAPSHOT_FILENAME,
  runCaptureCli,
  writeCaptureArtifacts,
  type ParityRuntime,
} from "../../scripts/parity/capture";
import { buildSampleSnapshot } from "./fixtures";

const REPO_ROOT = resolve(__dirname, "../..");
const JITI_BIN = resolve(REPO_ROOT, "node_modules/.bin/jiti");
const COMPARE_SCRIPT = resolve(REPO_ROOT, "scripts/parity/compare.ts");
const CAPTURE_SCRIPT = resolve(REPO_ROOT, "scripts/parity/capture.ts");

const tempDirs: string[] = [];

function makeTempDir(prefix = "simplefolio-parity-cli-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runCompareSubprocess(args: string[]) {
  return spawnSync(JITI_BIN, [COMPARE_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
}

function runCaptureSubprocess(
  args: string[],
  envOverrides?: Record<string, string | undefined>,
) {
  return spawnSync(JITI_BIN, [CAPTURE_SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
    env: {
      ...process.env,
      ...envOverrides,
    },
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parity:compare CLI validation", () => {
  it("rejects package.json compared against itself", () => {
    const pkgPath = resolve(REPO_ROOT, "package.json");
    const result = runCompareSubprocess([pkgPath, pkgPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid parity snapshot/i);
  });

  it("rejects empty JSON objects", () => {
    const dir = makeTempDir();
    const emptyPath = join(dir, "empty.json");
    writeFileSync(emptyPath, "{}\n", "utf8");

    const result = runCompareSubprocess([emptyPath, emptyPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid parity snapshot/i);
  });

  it("rejects provider-inputs files", () => {
    const dir = makeTempDir();
    const inputsPath = join(dir, "provider-inputs.json");
    writeFileSync(
      inputsPath,
      JSON.stringify({
        schemaVersion: 1,
        asOf: "2026-01-15T00:00:00.000Z",
        userId: "default",
        configuredCurrencies: ["USD", "BRL"],
        missingRateCurrency: "ZZZ",
        taxYears: [2025],
        recordedFxRates: { USD: 1, BRL: 5.5, ZZZ: null },
      }),
      "utf8",
    );

    const result = runCompareSubprocess([inputsPath, inputsPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid parity snapshot/i);
  });

  it("rejects unsupported schema versions", () => {
    const dir = makeTempDir();
    const unsupportedPath = join(dir, "v99.json");
    const unsupported = { ...buildSampleSnapshot(), schemaVersion: 99 };
    writeFileSync(unsupportedPath, JSON.stringify(unsupported), "utf8");

    const result = runCompareSubprocess([unsupportedPath, unsupportedPath]);

    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/invalid parity snapshot/i);
  });
});

describe("parity private outputs, gitignore protection, and CLI redaction", () => {
  it("writes capture output directory with 0700 and artifact files with 0600 even when pre-existing permissions are wider", () => {
    const parent = makeTempDir();
    const outDir = join(parent, "private-capture");
    const snapshot = buildSampleSnapshot();

    const first = writeCaptureArtifacts(outDir, snapshot);
    expect(statSync(outDir).mode & 0o777).toBe(0o700);
    expect(statSync(first.snapshotPath).mode & 0o777).toBe(0o600);
    expect(statSync(first.inputsPath).mode & 0o777).toBe(0o600);

    // Widen permissions and re-write to verify chmod tightening on existing targets.
    chmodSync(outDir, 0o755);
    chmodSync(first.snapshotPath, 0o644);
    chmodSync(first.inputsPath, 0o644);

    const second = writeCaptureArtifacts(outDir, snapshot);
    expect(statSync(outDir).mode & 0o777).toBe(0o700);
    expect(statSync(second.snapshotPath).mode & 0o777).toBe(0o600);
    expect(statSync(second.inputsPath).mode & 0o777).toBe(0o600);
  });

  it("protects generated capture filenames in arbitrary directories via .gitignore", () => {
    const arbitraryPaths = [
      `arbitrary-out/${SNAPSHOT_FILENAME}`,
      `arbitrary-out/${PROVIDER_INPUTS_FILENAME}`,
      `nested/custom/dir/${SNAPSHOT_FILENAME}`,
      `nested/custom/dir/${PROVIDER_INPUTS_FILENAME}`,
    ];

    for (const relPath of arbitraryPaths) {
      const ignored = execFileSync("git", ["check-ignore", relPath], {
        cwd: REPO_ROOT,
        encoding: "utf8",
      }).trim();
      expect(ignored).toBe(relPath);
    }
  });

  it("reports differing field paths in CLI output without leaking CSV or private values", () => {
    const dir = makeTempDir();
    const before = buildSampleSnapshot();
    const after = structuredClone(before);

    const secretAccountName = "SUPER_PRIVATE_SWISS_VAULT_ACCOUNT";
    const secretNote = "CONFIDENTIAL_TAX_LOT_MEMO_987654";
    const secretCsvLine =
      "BUY,SECRET_TICKER,EQUITY,YAHOO,,2025-05-20,999,123.45,0,,SUPER_PRIVATE_SWISS_VAULT_ACCOUNT,false,false";

    before.accounts[0].name = secretAccountName;
    after.accounts[0].name = "DIFFERENT_PRIVATE_ACCOUNT";
    before.rawTransactions[0].notes = secretNote;
    after.rawTransactions[0].notes = "OTHER_PRIVATE_NOTE";
    before.transactionExport.csv = `${before.transactionExport.csv}\n${secretCsvLine}`;
    after.transactionExport.csv = `${after.transactionExport.csv}\nDIFFERENT_CSV_ROW_PAYLOAD`;
    after.taxReports["2025"].totals.taxOwedBrl = 99999.99;

    const beforePath = join(dir, "before.json");
    const afterPath = join(dir, "after.json");
    writeFileSync(beforePath, JSON.stringify(before), "utf8");
    writeFileSync(afterPath, JSON.stringify(after), "utf8");

    const result = runCompareSubprocess([beforePath, afterPath]);

    expect(result.status).toBe(1);
    const combinedOutput = `${result.stdout}\n${result.stderr}`;

    // Must report the differing field paths
    expect(combinedOutput).toContain("accounts[0].name");
    expect(combinedOutput).toContain("rawTransactions[0].notes");
    expect(combinedOutput).toContain("transactionExport.csv");
    expect(combinedOutput).toContain("taxReports.<year>.totals.taxOwedBrl");

    // Must NOT leak any private values
    expect(combinedOutput).not.toContain(secretAccountName);
    expect(combinedOutput).not.toContain("DIFFERENT_PRIVATE_ACCOUNT");
    expect(combinedOutput).not.toContain(secretNote);
    expect(combinedOutput).not.toContain("OTHER_PRIVATE_NOTE");
    expect(combinedOutput).not.toContain("SECRET_TICKER");
    expect(combinedOutput).not.toContain("DIFFERENT_CSV_ROW_PAYLOAD");
    expect(combinedOutput).not.toContain("99999.99");
  });

  it(
    "rejects stripped results, missing required scope/currency/year, malformed asOf, and nonpositive FX rates via CLI",
    () => {
    const dir = makeTempDir();

    const writeCase = (name: string, snapshot: unknown) => {
      const path = join(dir, `${name}.json`);
      writeFileSync(path, JSON.stringify(snapshot), "utf8");
      return path;
    };

    const stripped = structuredClone(buildSampleSnapshot());
    stripped.portfolios = {};
    stripped.taxReports = {};
    stripped.agent = { portfolios: {}, transactions: {}, taxReports: {} };

    const missingScope = structuredClone(buildSampleSnapshot());
    delete missingScope.portfolios["account:acc-usd-broker"];

    const missingCurrency = structuredClone(buildSampleSnapshot());
    delete missingCurrency.portfolios.aggregate.BRL;

    const missingYear = structuredClone(buildSampleSnapshot());
    delete missingYear.taxReports["2026"];

    const malformedAsOf = structuredClone(buildSampleSnapshot());
    malformedAsOf.asOf = "1";

    const zeroRate = structuredClone(buildSampleSnapshot());
    zeroRate.inputs.recordedFxRates.BRL = 0;

    const negativeRate = structuredClone(buildSampleSnapshot());
    negativeRate.inputs.recordedFxRates.BRL = -5.5;

    for (const [name, payload] of [
      ["stripped", stripped],
      ["missing-scope", missingScope],
      ["missing-currency", missingCurrency],
      ["missing-year", missingYear],
      ["malformed-asof", malformedAsOf],
      ["zero-rate", zeroRate],
      ["negative-rate", negativeRate],
    ] as const) {
      const filePath = writeCase(name, payload);
      const result = runCompareSubprocess([filePath, filePath]);
      expect(result.status, `case ${name} should fail`).not.toBe(0);
      expect(result.stderr, `case ${name} stderr`).toMatch(
        /invalid parity snapshot/i,
      );
    }
  },
    15_000,
  );

  it("accepts a valid empty portfolio snapshot on CLI self-comparison", () => {
    const dir = makeTempDir();
    const sample = buildSampleSnapshot();
    const emptyView = (requestedCurrency: string) => ({
      requestedCurrency,
      currency: requestedCurrency === "ZZZ" ? "ZZZ" : requestedCurrency,
      warnings: [],
      usesExchangeRates: false,
      allTransactionIds: [],
      transactionIds: [],
      holdings: [],
      prices: {},
      summary: {
        value: 0,
        cost: 0,
        dividends: { count: 0, gross: 0, tax: 0, net: 0 },
        annualizedReturn: null,
        twr: null,
      },
      chart: [],
      contributionChart: [],
    });
    const emptyTaxReport = {
      assets: [],
      capitalGains: [],
      dividends: [],
      assetResults: [],
      totals: {
        costBrl: 0,
        prevYearCostBrl: 0,
        salesNetGainBrl: 0,
        dividendsGrossBrl: 0,
        taxWithheldBrl: 0,
        foreignTaxCreditBrl: 0,
        resultBrl: 0,
        previousLossesBrl: 0,
        taxableBrl: 0,
        taxOwedBrl: 0,
        lossCarriedForwardBrl: 0,
      },
      ptaxHistory: [],
      missingRates: [],
      uncoveredSales: [],
      yearEndTransactions: [],
    };
    const emptyAgentPortfolio = (currency: string) => ({
      asOf: "2026-01-15",
      currency,
      warnings: [],
      totals: {
        value: 0,
        cost: 0,
        unrealizedProfit: 0,
        netDividends: 0,
        annualizedReturnPct: null,
        timeWeightedReturnPct: null,
      },
      accounts: [],
      holdings: [],
      dividendsByYear: [],
    });
    const emptyAgentTax = (baseYear: number) => ({
      asOf: "2026-01-15",
      baseYear,
      currency: "BRL" as const,
      isComplete: baseYear < 2026,
      warnings:
        baseYear < 2026
          ? []
          : ["2026 is not over, so every figure can still change."],
      totals: emptyTaxReport.totals,
      assets: [],
      sales: [],
      dividends: [],
      assetResults: [],
      conversions: [],
      missingRates: [],
      uncoveredSales: [],
      yearEndTransactions: [],
    });

    const emptyPortfolioSnapshot = {
      ...sample,
      inputs: {
        userId: "default",
        configuredCurrencies: ["USD", "BRL"],
        missingRateCurrency: "ZZZ",
        taxYears: [2025, 2026],
        accountIds: [],
        accountCurrencies: [],
        recordedFxRates: { USD: 1, BRL: 5.5, ZZZ: null },
      },
      accounts: [],
      orderedTransactionIds: [],
      ledgerOrderTransactionIds: [],
      timestampTies: [],
      rawTransactions: [],
      rawPriceHistory: [],
      rawFxRates: [],
      portfolios: {
        aggregate: {
          USD: emptyView("USD"),
          BRL: emptyView("BRL"),
          ZZZ: emptyView("ZZZ"),
        },
      },
      taxReports: {
        "2025": emptyTaxReport,
        "2026": emptyTaxReport,
      },
      agent: {
        portfolios: {
          aggregate: {
            USD: emptyAgentPortfolio("USD"),
            BRL: emptyAgentPortfolio("BRL"),
          },
        },
        transactions: {
          aggregate: { transactions: [] },
        },
        taxReports: {
          "2025": emptyAgentTax(2025),
          "2026": emptyAgentTax(2026),
        },
      },
      transactionExport: {
        csv: "type,symbol,instrument_type,instrument_provider,purchase_rate,date,quantity,currency,unitprice,fee,nratax,account,reinvestdividends,isdrip",
      },
    };

    const emptyPath = join(dir, "valid-empty.json");
    writeFileSync(emptyPath, JSON.stringify(emptyPortfolioSnapshot), "utf8");
    const result = runCompareSubprocess([emptyPath, emptyPath]);

    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/0 differences/i);
  });

  it(
    "never leaks private sentinels from malformed JSON, unexpected keys, or dynamic paths in compare CLI",
    () => {
      const sentinel = "PRIVATE_CLI_SENTINEL_73915";
      const dir = makeTempDir(`parity-${sentinel}-`);

      // 1. Compare CLI: malformed JSON containing sentinel
      const badJsonPath = join(dir, "malformed.json");
      writeFileSync(badJsonPath, `{"secret": "${sentinel}"`, "utf8");
      const compareMalformed = runCompareSubprocess([badJsonPath, badJsonPath]);
      expect(compareMalformed.status).not.toBe(0);
      expect(
        `${compareMalformed.stdout}\n${compareMalformed.stderr}`,
      ).not.toContain(sentinel);

      // 2. Compare CLI: unexpected top-level key containing sentinel
      const extraKeyPath = join(dir, "extra-key.json");
      writeFileSync(
        extraKeyPath,
        JSON.stringify({ ...buildSampleSnapshot(), [sentinel]: 123 }),
        "utf8",
      );
      const compareExtraKey = runCompareSubprocess([extraKeyPath, extraKeyPath]);
      expect(compareExtraKey.status).not.toBe(0);
      expect(
        `${compareExtraKey.stdout}\n${compareExtraKey.stderr}`,
      ).not.toContain(sentinel);

      // 3. Compare CLI: dynamic map key containing sentinel (recordedFxRates)
      const badDynamicFx = structuredClone(buildSampleSnapshot());
      badDynamicFx.inputs.recordedFxRates[sentinel] = -1;
      const dynamicFxPath = join(dir, "dynamic-fx.json");
      writeFileSync(dynamicFxPath, JSON.stringify(badDynamicFx), "utf8");
      const compareDynamicFx = runCompareSubprocess([
        dynamicFxPath,
        dynamicFxPath,
      ]);
      expect(compareDynamicFx.status).not.toBe(0);
      expect(
        `${compareDynamicFx.stdout}\n${compareDynamicFx.stderr}`,
      ).not.toContain(sentinel);

      // 4. Compare CLI: missing file whose filesystem path contains sentinel
      const missingPath = join(dir, `${sentinel}-missing.json`);
      const compareMissing = runCompareSubprocess([missingPath, missingPath]);
      expect(compareMissing.status).not.toBe(0);
      expect(
        `${compareMissing.stdout}\n${compareMissing.stderr}`,
      ).not.toContain(sentinel);
    },
    15_000,
  );

  it(
    "never leaks private sentinels from malformed JSON, unexpected keys, or dynamic paths in capture CLI",
    () => {
      const sentinel = "PRIVATE_CLI_SENTINEL_73915";
      const dir = makeTempDir(`parity-${sentinel}-`);
      const outDir = join(dir, "out");
      const badJsonPath = join(dir, "malformed.json");
      writeFileSync(badJsonPath, `{"secret": "${sentinel}"`, "utf8");
      const missingPath = join(dir, `${sentinel}-missing.json`);

      // 1. Capture CLI: --inputs-from malformed JSON containing sentinel
      const captureMalformedInputs = runCaptureSubprocess(
        ["--out", outDir, "--inputs-from", badJsonPath],
        { DATABASE_URL: "postgresql://localhost:5432/unused" },
      );
      expect(captureMalformedInputs.status).not.toBe(0);
      expect(
        `${captureMalformedInputs.stdout}\n${captureMalformedInputs.stderr}`,
      ).not.toContain(sentinel);

      // 2. Capture CLI: --inputs-from unexpected key containing sentinel
      const badInputsKeyPath = join(dir, "bad-inputs.json");
      writeFileSync(
        badInputsKeyPath,
        JSON.stringify({
          schemaVersion: 1,
          asOf: "2026-01-15T00:00:00.000Z",
          userId: "default",
          configuredCurrencies: ["USD"],
          missingRateCurrency: "ZZZ",
          taxYears: [2025],
          recordedFxRates: { USD: 1, ZZZ: null },
          [sentinel]: "leak-attempt",
        }),
        "utf8",
      );
      const captureUnexpectedKey = runCaptureSubprocess(
        ["--out", outDir, "--inputs-from", badInputsKeyPath],
        { DATABASE_URL: "postgresql://localhost:5432/unused" },
      );
      expect(captureUnexpectedKey.status).not.toBe(0);
      expect(
        `${captureUnexpectedKey.stdout}\n${captureUnexpectedKey.stderr}`,
      ).not.toContain(sentinel);

      // 3. Capture CLI: --fx-rates malformed inline JSON & negative rate with sentinel key
      const captureMalformedFx = runCaptureSubprocess(
        ["--out", outDir, "--fx-rates", `{"${sentinel}": `],
        { DATABASE_URL: "postgresql://localhost:5432/unused" },
      );
      expect(captureMalformedFx.status).not.toBe(0);
      expect(
        `${captureMalformedFx.stdout}\n${captureMalformedFx.stderr}`,
      ).not.toContain(sentinel);

      const captureNegativeFx = runCaptureSubprocess(
        ["--out", outDir, "--fx-rates", `{"${sentinel}": -3.5}`],
        { DATABASE_URL: "postgresql://localhost:5432/unused" },
      );
      expect(captureNegativeFx.status).not.toBe(0);
      expect(
        `${captureNegativeFx.stdout}\n${captureNegativeFx.stderr}`,
      ).not.toContain(sentinel);

      // 4. Capture CLI: missing --inputs-from path containing sentinel & unknown arg containing sentinel
      const captureMissingInputs = runCaptureSubprocess(
        ["--out", outDir, "--inputs-from", missingPath],
        { DATABASE_URL: "postgresql://localhost:5432/unused" },
      );
      expect(captureMissingInputs.status).not.toBe(0);
      expect(
        `${captureMissingInputs.stdout}\n${captureMissingInputs.stderr}`,
      ).not.toContain(sentinel);

      const captureUnknownFlag = runCaptureSubprocess(
        ["--out", outDir, `--${sentinel}`],
        { DATABASE_URL: "postgresql://localhost:5432/unused" },
      );
      expect(captureUnknownFlag.status).not.toBe(0);
      expect(
        `${captureUnknownFlag.stdout}\n${captureUnknownFlag.stderr}`,
      ).not.toContain(sentinel);

      // 5. Capture CLI: malformed --as-of "1"
      const captureBadAsOf = runCaptureSubprocess(
        ["--out", outDir, "--as-of", "1"],
        { DATABASE_URL: "postgresql://localhost:5432/unused" },
      );
      expect(captureBadAsOf.status).not.toBe(0);
      expect(captureBadAsOf.stderr).toMatch(/invalid --as-of/i);
    },
    15_000,
  );

  it("exits 1 and sanitizes dynamic diff key when valid snapshots differ by inputs.recordedFxRates.SECRET=3", () => {
    const dir = makeTempDir();
    const before = buildSampleSnapshot();
    const after = structuredClone(before);
    after.inputs.recordedFxRates.SECRET = 3;

    const beforePath = join(dir, "before.json");
    const afterPath = join(dir, "after.json");
    writeFileSync(beforePath, JSON.stringify(before), "utf8");
    writeFileSync(afterPath, JSON.stringify(after), "utf8");

    const result = runCompareSubprocess([beforePath, afterPath]);

    expect(result.status).toBe(1);
    const combinedOutput = `${result.stdout}\n${result.stderr}`;
    expect(combinedOutput).not.toContain("SECRET");
    expect(result.stderr).toContain("inputs.recordedFxRates.<currency>");
  });

  it("sanitizes nested arbitrary dynamic diff keys including punctuation in compare CLI", () => {
    const dir = makeTempDir();
    const secretFxKey = 'SECRET_FX.KEY[0]"a/b:c';
    const secretPairKey = 'SECRET_PAIR/BRL.1[0]"q"';
    const secretAccountId = 'SECRET_ACC.1[0]"x"';
    const secretAccountScope = `account:${secretAccountId}`;
    const secretCurrency = "SECRET_CUR.1/2";
    const secretSymbol = 'SECRET_SYM.A[0]"y"';

    const before = buildSampleSnapshot();
    before.inputs.configuredCurrencies = ["USD", secretCurrency];
    before.inputs.accountIds = [secretAccountId];
    before.inputs.recordedFxRates[secretCurrency] = 2.5;
    before.accounts[0].id = secretAccountId;
    for (const tx of before.rawTransactions) {
      tx.accountId = secretAccountId;
    }
    before.rawTransactions[0].fxSnapshots = {
      [secretPairKey]: { source: "PTAX", buy: 5.1, sell: 5.2 },
    };

    const baseView = structuredClone(before.portfolios.aggregate.USD);
    const makeScopedViews = () => ({
      USD: structuredClone(baseView),
      [secretCurrency]: {
        ...structuredClone(baseView),
        requestedCurrency: secretCurrency,
        currency: secretCurrency,
        prices: {
          [secretSymbol]: [
            { date: "2025-05-19", close: 51.25, currency: "USD" },
          ],
        },
      },
      ZZZ: structuredClone(before.portfolios.aggregate.ZZZ),
    });

    before.portfolios = {
      aggregate: makeScopedViews(),
      "accountCurrency:USD": makeScopedViews(),
      [secretAccountScope]: makeScopedViews(),
    };

    const baseAgentPortfolio = structuredClone(
      before.agent.portfolios.aggregate.USD,
    ) as Record<string, unknown>;
    const makeAgentViews = () => ({
      USD: structuredClone(baseAgentPortfolio),
      [secretCurrency]: {
        ...structuredClone(baseAgentPortfolio),
        currency: secretCurrency,
      },
    });
    before.agent.portfolios = {
      aggregate: makeAgentViews(),
      [secretAccountScope]: makeAgentViews(),
    };
    const baseAgentTx = structuredClone(before.agent.transactions.aggregate);
    before.agent.transactions = {
      aggregate: structuredClone(baseAgentTx),
      [secretAccountScope]: structuredClone(baseAgentTx),
    };

    const after = structuredClone(before);
    after.inputs.recordedFxRates[secretFxKey] = 3;
    after.rawTransactions[0].fxSnapshots![secretPairKey].buy = 5.99;
    after.portfolios[secretAccountScope][secretCurrency].prices[
      secretSymbol
    ][0].close = 99.75;
    after.portfolios[secretAccountScope][secretCurrency].prices[
      secretSymbol
    ].push({ date: "2025-05-20", close: 100.25, currency: "USD" });
    (
      after.agent.portfolios[secretAccountScope][secretCurrency] as {
        totals: { value: number };
      }
    ).totals.value = 1234.56;
    (
      after.agent.transactions[secretAccountScope] as {
        transactions: { total: number }[];
      }
    ).transactions[0].total = 999.99;

    const beforePath = join(dir, "before.json");
    const afterPath = join(dir, "after.json");
    writeFileSync(beforePath, JSON.stringify(before), "utf8");
    writeFileSync(afterPath, JSON.stringify(after), "utf8");

    const result = runCompareSubprocess([beforePath, afterPath]);

    expect(result.status).toBe(1);
    const combinedOutput = `${result.stdout}\n${result.stderr}`;

    for (const sentinel of [
      "SECRET_FX",
      "SECRET_PAIR",
      "SECRET_ACC",
      "SECRET_CUR",
      "SECRET_SYM",
    ]) {
      expect(combinedOutput).not.toContain(sentinel);
    }

    expect(result.stderr).toContain("inputs.recordedFxRates.<currency>");
    expect(result.stderr).toContain("rawTransactions[0].fxSnapshots.<pair>.buy");
    expect(result.stderr).toContain(
      "portfolios.<scope>.<currency>.prices.<symbol>[0].close",
    );
    expect(result.stderr).toContain(
      "portfolios.<scope>.<currency>.prices.<symbol>.length",
    );
    expect(result.stderr).toContain(
      "agent.portfolios.<scope>.<currency>.totals.value",
    );
    expect(result.stderr).toContain(
      "agent.transactions.<scope>.transactions[0].total",
    );
  });

  it("exits 1 and sanitizes dynamic keys in capture CLI repeated-read instability errors", async () => {
    const dir = makeTempDir();
    const outDir = join(dir, "capture-out");
    const secretAccountId = 'SECRET_ACC.1[0]"x"';
    const secretCurrency = "SECRET_CUR.1/2";
    const secretSymbol = 'SECRET_SYM.A[0]"y"';
    const secretPairKey = 'SECRET_PAIR/BRL.1[0]"q"';

    let runCount = 0;
    const txDate = new Date("2025-05-20T00:00:00.000Z");
    const priceDate = new Date("2025-05-19T00:00:00.000Z");
    const createdAt = new Date("2025-05-20T09:00:00.000Z");

    const buildTx = (secondRun: boolean) => ({
      id: "tx-cli-repeat-1",
      accountId: secretAccountId,
      type: "BUY" as const,
      symbol: secretSymbol,
      instrumentType: "EQUITY" as const,
      instrumentProvider: "YAHOO" as const,
      date: txDate,
      quantity: 2,
      unitPrice: 50,
      fee: 0,
      purchaseRate: null,
      nraTax: null,
      notes: null,
      fxSnapshots: {
        [secretPairKey]: {
          source: "PTAX",
          buy: secondRun ? 5.99 : 5.1,
          sell: 5.2,
        },
      },
      reinvestDividends: false,
      isDrip: false,
      createdAt,
      updatedAt: createdAt,
      account: {
        id: secretAccountId,
        name: "Synthetic Account",
        currency: "USD",
      },
    });

    const emptyTaxTotals = {
      costBrl: 0,
      prevYearCostBrl: 0,
      salesNetGainBrl: 0,
      dividendsGrossBrl: 0,
      taxWithheldBrl: 0,
      foreignTaxCreditBrl: 0,
      resultBrl: 0,
      previousLossesBrl: 0,
      taxableBrl: 0,
      taxOwedBrl: 0,
      lossCarriedForwardBrl: 0,
    };

    const syntheticRuntime: ParityRuntime = {
      findAccounts: (async () => [
        {
          id: secretAccountId,
          name: "Synthetic Account",
          currency: "USD",
          website: null,
          createdAt,
          updatedAt: createdAt,
          userId: "default",
          _count: { transactions: 1 },
        },
      ]) as unknown as ParityRuntime["findAccounts"],
      findAllFxRates: async () => [
        {
          date: txDate,
          currency: "USD",
          source: "PTAX",
          buyRate: 5.1,
          sellRate: 5.2,
        },
      ],
      findAllPriceHistory: async () => [
        {
          symbol: secretSymbol,
          instrumentProvider: "YAHOO",
          date: priceDate,
          close: runCount >= 2 ? 99.75 : 51.25,
          currency: "USD",
          dividendAdjusted: false,
        },
      ],
      findTransactions: async () => {
        runCount += 1;
        return [buildTx(runCount >= 2)];
      },
      getCurrentUserId: () => "default",
      toIsoDate,
      computeContributionChart,
      sortLedger,
      summarizePortfolio,
      rateDateOf,
      serializeTransactions,
      DISPLAY_CURRENCIES: ["USD", secretCurrency],
      loadPortfolio: (async (_userId: string, requestedCurrency: string) => {
        const secondRun = runCount >= 2;
        const tx = buildTx(secondRun);
        return {
          currency: requestedCurrency === "ZZZ" ? "USD" : requestedCurrency,
          warnings: [],
          allTransactions: [tx],
          transactions: [tx],
          holdings: [],
          prices: new Map([
            [
              secretSymbol,
              [
                {
                  symbol: secretSymbol,
                  date: priceDate,
                  close: secondRun ? 99.75 : 51.25,
                  currency: "USD",
                },
              ],
            ],
          ]),
          rateOf: () => 1,
        };
      }) as unknown as ParityRuntime["loadPortfolio"],
      usesExchangeRates: () => false,
      getTaxReport: (async () => ({
        assets: [],
        capitalGains: [],
        dividends: [],
        assetResults: [],
        totals: emptyTaxTotals,
        ptaxHistory: [],
        missingRates: [],
        uncoveredSales: [],
        yearEndTransactions: [],
      })) as unknown as ParityRuntime["getTaxReport"],
      getAgentPortfolio: (async (
        _userId: string,
        opts: { currency?: string },
      ) => ({
        asOf: "2026-01-15",
        currency: opts.currency ?? "USD",
        warnings: [],
        totals: {
          value: runCount >= 2 ? 1234.56 : 100,
          cost: 100,
          unrealizedProfit: 0,
          netDividends: 0,
          annualizedReturnPct: null,
          timeWeightedReturnPct: null,
        },
        accounts: [
          { id: secretAccountId, name: "Synthetic Account", currency: "USD" },
        ],
        holdings: [],
        dividendsByYear: [],
      })) as unknown as ParityRuntime["getAgentPortfolio"],
      getAgentTransactions: (async () => ({
        transactions: [
          {
            date: "2025-05-20",
            type: "BUY" as const,
            symbol: secretSymbol,
            instrumentType: "EQUITY" as const,
            account: { id: secretAccountId, name: "Synthetic Account" },
            currency: "USD",
            quantity: 2,
            unitPrice: 50,
            fee: 0,
            total: runCount >= 2 ? 999.99 : 100,
            withholdingTaxPct: null,
            purchaseRate: null,
            isDrip: false,
            notes: null,
          },
        ],
      })) as unknown as ParityRuntime["getAgentTransactions"],
      getAgentTaxReport: (async (_userId: string, opts: { year?: number }) => ({
        asOf: "2026-01-15",
        baseYear: opts.year ?? 2025,
        currency: "BRL" as const,
        isComplete: false,
        warnings: [],
        totals: emptyTaxTotals,
        assets: [],
        sales: [],
        dividends: [],
        assetResults: [],
        conversions: [],
        missingRates: [],
        uncoveredSales: [],
        yearEndTransactions: [],
      })) as unknown as ParityRuntime["getAgentTaxReport"],
    };

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    const logSpy = vi.spyOn(console, "log").mockImplementation((...args) => {
      stdoutLines.push(args.map(String).join(" "));
    });
    const warnSpy = vi.spyOn(console, "warn").mockImplementation((...args) => {
      stderrLines.push(args.map(String).join(" "));
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation((...args) => {
      stderrLines.push(args.map(String).join(" "));
    });

    try {
      const exitCode = await runCaptureCli(
        [
          "--out",
          outDir,
          "--as-of",
          "2026-01-15T00:00:00.000Z",
          "--currencies",
          `USD,${secretCurrency}`,
          "--fx-rates",
          JSON.stringify({ USD: 1, [secretCurrency]: 2.5, ZZZ: null }),
          "--verify-reads",
          "2",
        ],
        { runtime: syntheticRuntime },
      );

      expect(exitCode).toBe(1);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }

    const combinedOutput = [...stdoutLines, ...stderrLines].join("\n");
    const stderrOutput = stderrLines.join("\n");

    for (const sentinel of [
      "SECRET_ACC",
      "SECRET_CUR",
      "SECRET_SYM",
      "SECRET_PAIR",
    ]) {
      expect(combinedOutput).not.toContain(sentinel);
    }

    expect(stderrOutput).toContain("Repeated read instability detected");
    expect(stderrOutput).toContain("rawTransactions[0].fxSnapshots.<pair>.buy");
    expect(stderrOutput).toContain(
      "portfolios.<scope>.<currency>.prices.<symbol>[0].close",
    );
    expect(stderrOutput).toContain(
      "agent.portfolios.<scope>.<currency>.totals.value",
    );
    expect(stderrOutput).toContain(
      "agent.transactions.<scope>.transactions[0].total",
    );
  });
});
