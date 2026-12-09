import type { RegisteredAccounts, AccountStatus } from "@mf-dashboard/db/types";
import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Page } from "playwright";
import { debug } from "../logger.js";
import { parseJapaneseNumber } from "../parsers.js";
import { withAccountsPageDiagnostics } from "./accounts-diagnostics.js";

export async function getRegisteredAccounts(
  page: Page,
  { alreadyOnAccountsPage = false, deadline = Infinity, requireLinkedRows = false } = {},
): Promise<RegisteredAccounts> {
  return withAccountsPageDiagnostics(page, "registered_accounts", async (checkpoint, nav) => {
    debug("Getting registered accounts from /accounts page...");
    if (!alreadyOnAccountsPage) {
      await checkpoint("navigation");
      nav("started");
      await page.goto(mfUrls.accounts, { waitUntil: "domcontentloaded" });
      nav("completed");
    }

    await checkpoint("table_wait");
    const tables = page.locator("#account-table");
    const linkedRows = tables
      .nth(1)
      .locator("tbody tr:has(td)")
      .or(tables.locator("tr:has(td.account-status)"));
    const ready = requireLinkedRows ? linkedRows.first() : tables.first();
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) throw new Error("Registered accounts Timeout");
    await ready.waitFor({ state: "visible", timeout: Math.min(10000, remainingMs) });

    await checkpoint("row_read");
    // Read the displayed table in one DOM snapshot to keep row identities, amounts,
    // and timestamps together when the service replaces the table during an update.
    const rows = await tables.evaluateAll((elements) =>
      elements.flatMap((table, index) =>
        Array.from(table.querySelectorAll("tbody tr"), (row) => {
          const cells = row.querySelectorAll("td");
          const statusCells = Array.from(row.querySelectorAll("td.account-status"));
          return {
            autoLinked: index !== 0 || statusCells.length !== 0,
            name: cells[0]?.textContent ?? "",
            amount: cells[1]?.textContent ?? "",
            date: cells[2]?.textContent ?? "",
            // Only the text a person sees. Every normal row also carries a hidden 「更新中」 span
            // (display:none) next to 「正常」, and some rows hide one of the status cells; textContent
            // read the hidden span, so finished accounts never left "updating" (2026-12-09).
            // innerText skips hidden children of a rendered cell. A cell with no boxes (itself or an
            // ancestor hidden) gives no visible text. When nothing visible is left, keep the raw text:
            // an unreadable row must stay as cautious as before (it may read as 更新中 and be waited
            // for), never become "unknown", which a moved time could count as finished.
            // No named helpers here: the function is serialized into the page.
            status:
              [...new Set([cells[3], ...statusCells])]
                .map((cell) =>
                  cell && cell.getClientRects().length > 0 ? (cell as HTMLElement).innerText : "",
                )
                .join(" ")
                .trim() ||
              [...new Set([cells[3], ...statusCells])]
                .map((cell) => cell?.textContent ?? "")
                .join(" "),
            link:
              cells[0]?.querySelector("a[href*='/accounts/show']")?.getAttribute("href") ||
              row.querySelector("a[href*='/accounts/edit/']")?.getAttribute("href") ||
              row.querySelector("form[action*='/accounts/edit/']")?.getAttribute("action") ||
              "",
          };
        }),
      ),
    );
    const accounts: AccountStatus[] = [];
    for (const row of rows) {
      const name = row.name
        .trim()
        .split(/[\n\r]/)[0]
        .trim();
      if (!name || name === "登録名" || name === "金融機関") continue;

      let status: AccountStatus["status"] = row.autoLinked ? "unknown" : "ok";
      const message = row.status.trim();
      if (/取得を停止しています|一時停止/.test(message)) status = "suspended";
      else if (/設定エラー|ワンタイムパスワード|重要なお知らせ/.test(message)) status = "error";
      else if (message.includes("更新中")) status = "updating";
      else if (message.includes("正常")) status = "ok";
      else if (message) status = "error";

      const lastUpdated = row.date.match(/\(([^)]+)\)/)?.[1] ?? row.date.trim();
      const mfId =
        row.link.match(/\/accounts\/(?:show(?:_manual)?|edit)\/([^/?]+)/)?.[1] ?? "manual-" + name;
      accounts.push({
        mfId,
        name,
        type: row.autoLinked ? "自動連携" : "手動",
        status,
        lastUpdated,
        url: row.link,
        totalAssets: parseJapaneseNumber(row.amount),
        errorMessage: status === "error" || status === "updating" ? message : undefined,
      });
    }
    return { accounts };
  });
}
