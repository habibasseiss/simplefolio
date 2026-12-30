/**
 * Points `npm run test:integration` at the owner's migrated private D1 copy.
 *
 * Set SIMPLEFOLIO_OWNER_D1_PERSIST to the `--persist-to` directory that the
 * private import was verified in. Nothing is migrated, seeded or written.
 */
import { afterAll, beforeAll } from "vitest";
import { setTestDbResolver } from "@/data/db";
import { assertMigratedTarget } from "../../scripts/migration/schema";
import {
  openD1,
  resolveTarget,
  type OpenedD1,
} from "../../scripts/migration/target";

let d1: OpenedD1 | undefined;

beforeAll(async () => {
  const persistTo = process.env.SIMPLEFOLIO_OWNER_D1_PERSIST;
  if (!persistTo) {
    throw new Error(
      "Set SIMPLEFOLIO_OWNER_D1_PERSIST to the local D1 state of the verified private import.",
    );
  }
  d1 = await openD1(
    await resolveTarget({
      target: "local",
      persistTo,
      confirmInactive: false,
    }),
  );
  await assertMigratedTarget(d1.binding);
  const { binding } = d1;
  setTestDbResolver(() => binding);
});

afterAll(async () => {
  setTestDbResolver(null);
  await d1?.dispose();
});
