import { getJstDateParts } from "@mf-dashboard/date-utils";
import type { AccountStatus, RefreshEvidence, RefreshResult } from "@mf-dashboard/db/types";
import { convertToIsoDate } from "@mf-dashboard/db/utils";
import type { CrawlerRunRefreshEvidence } from "../crawler-run-state.js";

// Fails to compile if the run-state copy drifts from the database type. Mutual assignability is
// not enough: it accepts an added optional key or a readonly modifier. TypeScript's identity check
// compares keys, optionality and modifiers recursively (cases in refresh-evidence-type.test.ts).
export type IdenticalTypes<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const evidenceShapeMatches: IdenticalTypes<CrawlerRunRefreshEvidence, RefreshEvidence> = true;
void evidenceShapeMatches;

function lastUpdate(text: string | undefined, observedAt: number): number | null {
  const raw = text?.trim();
  if (!raw) return null;
  const today = getJstDateParts(new Date(observedAt));
  const explicit = /^(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  const parse = (year: number): number | null => {
    let local: string;
    try {
      local = explicit
        ? `${explicit[1]}-${explicit[2]}-${explicit[3]}T${explicit[4]}:${explicit[5]}:${explicit[6] ?? "00"}`
        : convertToIsoDate(raw, year);
    } catch {
      return null;
    }
    if (!/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(local)) return null;
    const timestamp = Date.parse(`${local}+09:00`);
    if (
      !Number.isFinite(timestamp) ||
      new Date(timestamp + 9 * 3600_000).toISOString().slice(0, 19) !== local
    )
      return null;
    return timestamp;
  };
  const timestamp = parse(today.year);
  if (timestamp === null || timestamp <= observedAt) return timestamp;
  // M/D has no year. A date ahead of today can refer to last year.
  const shortDate = /^(\d{1,2})\/(\d{1,2})\s/.exec(raw);
  if (
    shortDate &&
    Number(shortDate[1]) * 100 + Number(shortDate[2]) > today.month * 100 + today.day
  ) {
    return parse(today.year - 1);
  }
  return null;
}

interface RefreshTarget {
  mfId: string;
  name: string;
  lastUpdated: number | null;
}

export function refreshTargets(accounts: AccountStatus[], observedAt: number): RefreshTarget[] {
  const linked = accounts.filter((account) => account.type === "自動連携");
  if (
    linked.length === 0 ||
    linked.every((account) => account.status === "unknown") ||
    linked.some((account) => !account.url || account.mfId.startsWith("manual-")) ||
    new Set(linked.map((account) => account.mfId)).size !== linked.length
  ) {
    throw new Error("Could not verify the linked accounts before the refresh");
  }
  // An unreadable status (unknown) is not one of the agreed exclusions (error, OTP, suspended, notice).
  // Keep it as a target so it cannot silently leave the check or make an empty set look complete.
  // "updating" is the account MoneyForward is refreshing right now (it starts refreshing on login,
  // before our click). It is exactly what we must wait for; excluding it emptied the targets and
  // ended the wait right after the click (2026-12-08/09).
  return linked
    .filter(
      (account) =>
        account.status === "ok" || account.status === "unknown" || account.status === "updating",
    )
    .map((account) => ({
      mfId: account.mfId,
      name: account.name,
      lastUpdated: lastUpdate(account.lastUpdated, observedAt),
    }));
}

export function compareRefresh(
  targets: RefreshTarget[],
  accounts: AccountStatus[],
  startedAt: number,
  observedAt: number,
): RefreshResult & { evidence: RefreshEvidence; remainingCount: number } {
  const observed = new Map(accounts.map((account) => [account.mfId, account]));
  const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());
  const pending: string[] = [];
  const rows = targets.map((target) => {
    const account = observed.get(target.mfId);
    const text = account?.lastUpdated;
    const value = lastUpdate(text, observedAt);
    const advanced = value !== null && (target.lastUpdated === null || value > target.lastUpdated);
    // A changed minute on the baseline read after job start can prove an update in the start minute.
    // An account still shown as updating has not finished, whatever its time says.
    const updated =
      account?.status !== "updating" &&
      advanced &&
      (value > startedAt ||
        (target.lastUpdated !== null &&
          !/:\d{2}:\d{2}$/.test(text?.trim() ?? "") &&
          value === Math.floor(startedAt / 60000) * 60000));
    // Stop waiting for an account that ended in an error or was suspended: it stays incomplete,
    // but waiting the full limit every morning for it would not change the result.
    if (!updated && account?.status !== "error" && account?.status !== "suspended")
      pending.push(target.name);
    return {
      name: target.name,
      beforeLastUpdatedAt: iso(target.lastUpdated),
      importLastUpdatedAt: iso(value),
      updated,
    };
  });
  const incompleteAccounts = rows.filter((row) => !row.updated).map((row) => row.name);
  return {
    completed: incompleteAccounts.length === 0,
    incompleteAccounts,
    // Accounts still being waited for (incomplete accounts that ended in an error are not counted).
    remainingCount: pending.length,
    evidence: {
      startedAt: new Date(startedAt).toISOString(),
      accountsObservedAt: new Date(observedAt).toISOString(),
      accounts: rows,
    },
  };
}
