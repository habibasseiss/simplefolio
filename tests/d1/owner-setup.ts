/**
 * Points `npm run test:integration` at the owner's migrated private D1 copy.
 *
 * Set SIMPLEFOLIO_OWNER_D1_PERSIST to the `--persist-to` directory of a local
 * restore of the owner's backup (`npm run restore:d1`). Nothing is migrated, seeded or written.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll } from "vitest";
import { createLocalD1, type LocalD1Handle } from "./setup";

let d1: LocalD1Handle | undefined;

beforeAll(async () => {
  const persistTo = process.env.SIMPLEFOLIO_OWNER_D1_PERSIST;
  if (!persistTo || !existsSync(join(persistTo, "v3/d1"))) {
    throw new Error(
      "Set SIMPLEFOLIO_OWNER_D1_PERSIST to the local D1 state of a restored private backup.",
    );
  }
  d1 = await createLocalD1({
    migrate: false,
    bindGlobal: true,
    persistPath: join(persistTo, "v3"),
  });
});

afterAll(async () => {
  await d1?.dispose();
});
