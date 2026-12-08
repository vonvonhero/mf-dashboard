import { describe, expect, it } from "vitest";
import {
  applyScheduledWithdrawals,
  parseScheduledWithdrawalSummary,
  parseWithdrawalRows,
  scheduledWithdrawalEntries,
} from "./scheduled-withdrawals.js";

describe("parseScheduledWithdrawalSummary", () => {
  it.each([
    ["引き落とし予定額：42,000円", { amount: 42_000, confirmed: true }],
    [" 引き落とし予定額： １２，０００円 ", { amount: 12_000, confirmed: true }],
    ["引き落とし予定額：未定", { amount: 0, confirmed: false }],
    ["引き落とし予定額合計：42,000円", { amount: 42_000, confirmed: true }],
    ["利用残高：42,000円", undefined],
  ])("合計見出し %s を解析する", (text, expected) => {
    expect(parseScheduledWithdrawalSummary(text)).toEqual(expected);
  });
});

describe("scheduledWithdrawalEntries", () => {
  it("見出しだけで行が無い表は、予定なしの観測にする", () => {
    expect(scheduledWithdrawalEntries({ rows: [], otherRows: 0 })).toEqual([]);
    expect(
      scheduledWithdrawalEntries({ rows: [], otherRows: 0 }, { amount: 0, confirmed: true }),
    ).toEqual([]);
    expect(
      scheduledWithdrawalEntries({ rows: [], otherRows: 0 }, { amount: 0, confirmed: false }),
    ).toEqual([]);
  });

  it("予定額の表が見つからないときは観測なしにする", () => {
    expect(scheduledWithdrawalEntries(null)).toBeUndefined();
  });

  it("明細を読めない行が残る表や、合計額と矛盾する空表では前回の予定を残す", () => {
    // 明細が thead・tfoot に移った、または TH だけの行になった
    expect(scheduledWithdrawalEntries({ rows: [], otherRows: 2 })).toBeUndefined();
    // 合計見出しは確定した正の額なのに、明細が無い
    expect(
      scheduledWithdrawalEntries({ rows: [], otherRows: 0 }, { amount: 42_000, confirmed: true }),
    ).toBeUndefined();
  });

  it("明細が全部「-」なら予定なしにし、読めない行や確定した正の合計額があれば前回の予定を残す", () => {
    const dashes = { rows: [{ amount: "-", date: null }], otherRows: 1 };
    expect(scheduledWithdrawalEntries(dashes)).toEqual([]);
    expect(scheduledWithdrawalEntries(dashes, { amount: 0, confirmed: true })).toEqual([]);
    expect(scheduledWithdrawalEntries({ ...dashes, otherRows: 2 })).toBeUndefined();
    expect(scheduledWithdrawalEntries(dashes, { amount: 42_000, confirmed: true })).toBeUndefined();
  });

  it("明細があれば従来どおり解析する", () => {
    expect(
      scheduledWithdrawalEntries({
        rows: [{ amount: "-1,000円", date: "2026/12/27" }],
        otherRows: 2,
      }),
    ).toEqual([{ due_date: "2026-12-27", amount_jpy: -1_000 }]);
  });
});

describe("parseWithdrawalRows", () => {
  it("カード行ごとの引き落とし日と円額を組にする", () => {
    expect(
      parseWithdrawalRows([
        { amount: "－１２，３４５円 （2026/12/9）", date: null },
        { amount: "−3,400円", date: "2026年12月21日" },
        { amount: "-", date: null },
      ]),
    ).toEqual([
      { due_date: "2026-12-09", amount_jpy: -12_345 },
      { due_date: "2026-12-21", amount_jpy: -3_400 },
    ]);
  });

  it("予定がない行と、金額・日付の組を読めない行を区別する", () => {
    expect(parseWithdrawalRows([{ amount: "未定", date: null }])).toEqual([]);
    for (const amount of [null, "-2,000円", "-2,000円 (2026/02/30)"]) {
      expect(parseWithdrawalRows([{ amount, date: null }])).toBeUndefined();
    }
  });
});

it("取得した予定額を対応する口座だけに反映する", () => {
  const account = {
    mfId: "account-a",
    name: "Institution A",
    type: "自動連携",
    status: "ok" as const,
    lastUpdated: "",
    url: "/accounts/show/account-a",
    totalAssets: 0,
  };

  expect(
    applyScheduledWithdrawals(
      { accounts: [account, { ...account, mfId: "account-b" }] },
      new Map([["account-a", { amount: 20_000, confirmed: true }]]),
    ),
  ).toEqual({
    accounts: [
      { ...account, scheduledWithdrawalAmount: 20_000, scheduledWithdrawalConfirmed: true },
      {
        ...account,
        mfId: "account-b",
        scheduledWithdrawalAmount: 0,
        scheduledWithdrawalConfirmed: false,
      },
    ],
  });
});

it("今回確認できなかった古い予定額を未確定へ戻す", () => {
  const account = {
    mfId: "account-a",
    name: "Institution A",
    type: "自動連携",
    status: "ok" as const,
    lastUpdated: "",
    url: "/accounts/show/account-a",
    totalAssets: 0,
    scheduledWithdrawalAmount: 42_000,
    scheduledWithdrawalConfirmed: true,
  };

  expect(applyScheduledWithdrawals({ accounts: [account] }, new Map()).accounts[0]).toMatchObject({
    scheduledWithdrawalAmount: 0,
    scheduledWithdrawalConfirmed: false,
  });
});
