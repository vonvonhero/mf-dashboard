import { formatIsoDateKey } from "@mf-dashboard/date-utils";
import type {
  RegisteredAccounts,
  ScheduledWithdrawal,
  ScheduledWithdrawalSnapshot,
} from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { parseJapaneseNumber } from "../parsers.js";

const WITHDRAWAL_SUMMARY_PREFIXES = ["引き落とし予定額：", "引き落とし予定額合計："];

export interface ScheduledWithdrawalStatus {
  amount: number;
  confirmed: boolean;
  schedule?: ScheduledWithdrawalSnapshot;
}

export function parseScheduledWithdrawalSummary(
  text: string,
): ScheduledWithdrawalStatus | undefined {
  const normalized = text.trim();
  const prefix = WITHDRAWAL_SUMMARY_PREFIXES.find((label) => normalized.startsWith(label));
  if (!prefix) return undefined;

  const value = normalized.slice(prefix.length).trim().normalize("NFKC");
  if (!/\d/u.test(value)) return { amount: 0, confirmed: false };
  return { amount: Math.max(0, parseJapaneseNumber(value)), confirmed: true };
}

export async function getScheduledWithdrawalStatus(
  page: Page,
): Promise<ScheduledWithdrawalStatus | undefined> {
  const summaries = await page.locator("h1.heading-small").allTextContents();
  const summary = summaries
    .map(parseScheduledWithdrawalSummary)
    .find((status) => status !== undefined);
  const table = await page.locator("table").evaluateAll((tables) => {
    for (const table of tables as HTMLTableElement[]) {
      const amountHeading = /^(?:次回)?引き?落と?し?予定額$/u;
      const header = Array.from(table.rows).find((row) =>
        Array.from(row.cells).some(
          (cell) => cell.tagName === "TH" && amountHeading.test(cell.textContent?.trim() ?? ""),
        ),
      );
      if (!header) continue;
      const headers = Array.from(header.cells);
      const columns = [amountHeading, /^(?:次回)?(?:引き?落と?し?|お?支払[い]?)(?:予定)?日$/u].map(
        (pattern) => {
          const index = headers.findIndex((cell) => pattern.test(cell.textContent?.trim() ?? ""));
          return index < 0
            ? -1
            : headers.slice(0, index).reduce((offset, cell) => offset + cell.colSpan, 0);
        },
      );
      const body = Array.from(table.tBodies).flatMap((group) => Array.from(group.rows));
      const rows = body
        .filter(
          (row) => row !== header && Array.from(row.cells).some((cell) => cell.tagName === "TD"),
        )
        .map((row) => {
          const cells = Array.from(row.cells).flatMap((cell) => [
            cell.textContent?.trim() ?? "",
            ...Array<null>(cell.colSpan - 1).fill(null),
          ]);
          return { amount: cells[columns[0]!] ?? null, date: cells[columns[1]!] ?? null };
        });
      // 見出し以外の行の数（thead・tfoot・TH だけの行を含む）。空表かどうかの判定に使う
      return { rows, otherRows: Array.from(table.rows).filter((row) => row !== header).length };
    }
    return null;
  });
  const entries = scheduledWithdrawalEntries(table, summary);
  if (entries === undefined) return summary;
  return {
    ...(summary ?? { amount: 0, confirmed: false }),
    schedule: {
      observed_at: new Date().toISOString(),
      entries,
    },
  };
}

interface WithdrawalRow {
  amount: string | null;
  date: string | null;
}

export interface WithdrawalTable {
  rows: WithdrawalRow[];
  /** 見出し以外の行の数（読み取れなかった行も数える） */
  otherRows: number;
}

/**
 * 予定額の列見出しがある表から、予定の観測を作る。明細が無い・全部「-」や「未定」なら
 * 「予定なし」の観測（[]）として保存し、払い終わった後に前回の予定を残し続けないようにする。
 * ただし次の場合は画面の変更と区別できないので観測なし（undefined）とし、前回の予定を残す。
 * - 表そのものが見つからない、または明細を解析できない
 * - 予定が空になったのに、明細として読めなかった行がある（thead・tfoot へ移った、TH だけの行など）
 * - 予定が空になったのに、合計見出しの予定額が確定した正の額
 */
export function scheduledWithdrawalEntries(
  table: WithdrawalTable | null,
  summary?: ScheduledWithdrawalStatus,
): ScheduledWithdrawal[] | undefined {
  if (table === null) return undefined;
  const entries = parseWithdrawalRows(table.rows);
  if (entries === undefined || entries.length > 0) return entries;
  const unreadRows = table.otherRows - table.rows.length;
  if (unreadRows > 0 || (summary?.confirmed === true && summary.amount > 0)) return undefined;
  return [];
}

export function parseWithdrawalRows(rows: WithdrawalRow[]): ScheduledWithdrawal[] | undefined {
  const entries: ScheduledWithdrawal[] = [];
  for (const row of rows) {
    if (row.amount === null) return undefined;
    const amountCell = row.amount.normalize("NFKC").trim();
    if (/^(?:[-–—−]|未定|未確定)?$/u.test(amountCell)) continue;
    const match = /^([+\-−]?(?:\d+|\d{1,3}(?:,\d{3})+))\s*円(?:\s*\(\s*([^()]+)\s*\))?$/u.exec(
      amountCell,
    );
    if (!match) return undefined;
    const rawDate = (match[2] ?? row.date ?? "").normalize("NFKC").trim();
    const date = /^(\d{4})[/年-](\d{1,2})[/月-](\d{1,2})日?$/u.exec(rawDate);
    const amount = Number(match[1].replace(/,/g, "").replace("−", "-"));
    if (!date || !Number.isSafeInteger(amount)) return undefined;
    try {
      entries.push({
        due_date: formatIsoDateKey({
          year: Number(date[1]),
          month: Number(date[2]),
          day: Number(date[3]),
        }),
        amount_jpy: amount,
      });
    } catch {
      return undefined;
    }
  }
  return entries;
}

export function applyScheduledWithdrawals(
  registeredAccounts: RegisteredAccounts,
  statuses: ReadonlyMap<string, ScheduledWithdrawalStatus>,
): RegisteredAccounts {
  return {
    accounts: registeredAccounts.accounts.map((account) => {
      const status = statuses.get(account.mfId);
      return status
        ? {
            ...account,
            scheduledWithdrawalAmount: status.amount,
            scheduledWithdrawalConfirmed: status.confirmed,
            ...(status.schedule ? { scheduledWithdrawals: status.schedule } : {}),
          }
        : {
            ...account,
            scheduledWithdrawalAmount: 0,
            scheduledWithdrawalConfirmed: false,
          };
    }),
  };
}
