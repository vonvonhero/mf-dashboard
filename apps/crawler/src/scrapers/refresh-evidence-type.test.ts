import type { RefreshEvidence } from "@mf-dashboard/db/types";
import { expect, test } from "vitest";
import type { CrawlerRunRefreshEvidence } from "../crawler-run-state.js";
import type { IdenticalTypes } from "./refresh-evidence.js";

type Account = RefreshEvidence["accounts"][number];

// Compile-time cases: `tsc` fails if any line below stops being an error (or the first stops passing).
const same: IdenticalTypes<CrawlerRunRefreshEvidence, RefreshEvidence> = true;
// @ts-expect-error An added optional key is a drift.
const extraOptional: IdenticalTypes<RefreshEvidence & { extra?: string }, RefreshEvidence> = true;
// @ts-expect-error A nested optional key is a drift.
const nestedOptional: IdenticalTypes<
  { accounts: (Account & { note?: string })[] },
  { accounts: Account[] }
> = true;
// @ts-expect-error A readonly property is a drift.
const readonlyProperty: IdenticalTypes<Readonly<RefreshEvidence>, RefreshEvidence> = true;
// @ts-expect-error A nested readonly property is a drift.
const nestedReadonly: IdenticalTypes<{ accounts: Readonly<Account>[] }, { accounts: Account[] }> =
  true;
// @ts-expect-error A required key made optional is a drift.
const madeOptional: IdenticalTypes<Partial<RefreshEvidence>, RefreshEvidence> = true;
// @ts-expect-error A union with a subtype is a drift.
const subtypeUnion: IdenticalTypes<
  RefreshEvidence | (RefreshEvidence & { extra: string }),
  RefreshEvidence
> = true;

test("run-state の evidence の型は db の RefreshEvidence と同一（型検査の負例はこのファイルの tsc で確かめる）", () => {
  expect([
    same,
    extraOptional,
    nestedOptional,
    readonlyProperty,
    nestedReadonly,
    madeOptional,
    subtypeUnion,
  ]).toHaveLength(7);
});
