import { and, asc, gt, max, sql } from "drizzle-orm";
import { chunkForSql, execD1Batch } from "@/data/batch";
import { getDb } from "@/data/db";
import { tesouroBonds } from "@/data/schema";
import type { TesouroBondQuote } from "@/domain/tesouro/types";

/** Every column is bound, `updated_at` included. */
const INSERT_PARAMS_PER_ROW = 10;

/** Bonds on sale in the latest release, by title. */
export async function findTesouroBonds({ title }: { title?: string } = {}) {
  return getDb()
    .select()
    .from(tesouroBonds)
    .where(
      and(
        gt(tesouroBonds.puCompra, 0),
        title
          ? sql`instr(lower(${tesouroBonds.title}), ${title.toLowerCase()}) > 0`
          : undefined,
      ),
    )
    .orderBy(asc(tesouroBonds.title));
}

/** Every bond quoted in the latest release, on sale or not. */
export async function findTesouroBondTitles(): Promise<string[]> {
  const rows = await getDb()
    .select({ title: tesouroBonds.title })
    .from(tesouroBonds);
  return rows.map(({ title }) => title);
}

/** The newest stored quote date, or null before the first sync. */
export async function findTesouroLatestDate(): Promise<string | null> {
  const [row] = await getDb()
    .select({ latest: max(tesouroBonds.baseDate) })
    .from(tesouroBonds);
  return row?.latest ?? null;
}

/** Swaps the stored release in one atomic batch. */
export async function replaceTesouroBonds(
  bonds: readonly TesouroBondQuote[],
): Promise<void> {
  // An empty release is a failed download, not a market without bonds.
  if (bonds.length === 0) throw new RangeError("No Tesouro bonds to store");
  const db = getDb();
  await execD1Batch(db, [
    db.delete(tesouroBonds),
    ...chunkForSql(bonds, INSERT_PARAMS_PER_ROW).map((chunk) =>
      db.insert(tesouroBonds).values(chunk),
    ),
  ]);
}
