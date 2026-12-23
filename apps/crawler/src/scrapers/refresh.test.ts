import type { AccountStatus } from "@mf-dashboard/db/types";
import type { Page } from "playwright";
import { afterEach, describe, expect, test, vi } from "vitest";
import { info } from "../logger.js";
import { runRefreshStage } from "./refresh-diagnostics.js";
import { compareRefresh, getRefreshWaitExclusions, refreshTargets } from "./refresh-evidence.js";
import {
  clickRefreshButton,
  getMaxWaitMinutes,
  navigateToAccountsPage,
  prepareRefreshPage,
} from "./refresh.js";
import { getRegisteredAccounts } from "./registered-accounts.js";

vi.mock("./registered-accounts.js", () => ({ getRegisteredAccounts: vi.fn() }));

function diagnosticEventMethods() {
  return { on: vi.fn<() => void>(), off: vi.fn<() => void>() };
}

function diagnostics(event: string) {
  return vi
    .mocked(info)
    .mock.calls.map(([message]) => message)
    .filter(
      (message): message is string =>
        typeof message === "string" && message.startsWith("MF_CRAWLER_DIAGNOSTIC "),
    )
    .map((message) => JSON.parse(message.slice("MF_CRAWLER_DIAGNOSTIC ".length)))
    .filter((record) => record.event === event);
}

function navigationDecisions() {
  return diagnostics("accounts_navigation_decision");
}

function preparationPage() {
  const button = {
    waitFor: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    click: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
  };
  const goto = vi.fn<Page["goto"]>().mockResolvedValue(null);
  const waitForLoadState = vi
    .fn<Page["waitForLoadState"]>()
    .mockRejectedValue(new Error("page.waitForLoadState: Timeout 30000ms exceeded"));
  const page = {
    ...diagnosticEventMethods(),
    goto,
    waitForLoadState,
    isClosed: () => false,
    locator: (selector: string) => {
      if (selector === 'a:has-text("一括更新")') return { first: () => button };
      if (selector === 'iframe[title="Modal Message"]')
        return { first: () => ({ count: async () => 0 }) };
      throw new Error(`Unexpected locator: ${selector}`);
    },
  } as unknown as Page;
  return { page, button, goto, waitForLoadState };
}

afterEach(() => {
  vi.mocked(info).mockClear();
  vi.mocked(getRegisteredAccounts).mockReset();
  vi.useRealTimers();
});

describe("getMaxWaitMinutes", () => {
  test.each([undefined, "", "0", "-1", "Infinity", "NaN"])(
    "invalid MAX_WAIT_MINUTES=%s は default 値を返す",
    (value) => {
      expect(getMaxWaitMinutes({ MAX_WAIT_MINUTES: value })).toBe(20);
    },
  );

  test("有限の正数を返す", () => {
    expect(getMaxWaitMinutes({ MAX_WAIT_MINUTES: "12.5" })).toBe(12.5);
  });
});

describe("navigateToAccountsPage", () => {
  test.each([
    "page.goto: net::ERR_ABORTED at https://moneyforward.com/accounts",
    "page.goto: Timeout 30000ms exceeded.",
    'page.goto: Navigation to "https://moneyforward.com/accounts" is interrupted by another navigation to "https://moneyforward.com/accounts"',
  ])("一時的な遷移エラーを1回だけ再試行する: %s", async (message) => {
    const goto = vi
      .fn<(...args: any[]) => any>()
      .mockRejectedValueOnce(new Error(message))
      .mockResolvedValueOnce(null);
    const isClosed = vi.fn<(...args: any[]) => any>().mockReturnValue(false);
    const retryPage = { ...diagnosticEventMethods(), goto, isClosed } as unknown as Page;

    await navigateToAccountsPage(retryPage, { retryDelayMs: 0 });

    expect(goto).toHaveBeenCalledTimes(2);
    expect(goto).toHaveBeenCalledWith(
      "https://moneyforward.com/accounts",
      expect.objectContaining({ timeout: 60000, waitUntil: "domcontentloaded" }),
    );
    expect(navigationDecisions()).toEqual([
      expect.objectContaining({
        decision: "retry",
        decision_reason: "retryable_error",
        attempt: 1,
        max_attempts: 2,
        retry_delay_ms: 0,
      }),
    ]);
  });

  test("Page crashedは再試行せず元のエラーを返す", async () => {
    const error = new Error("page.goto: Page crashed");
    const goto = vi.fn<(...args: any[]) => any>().mockRejectedValue(error);
    const page = {
      ...diagnosticEventMethods(),
      goto,
      isClosed: vi.fn<(...args: any[]) => any>().mockReturnValue(false),
    } as unknown as Page;

    await expect(navigateToAccountsPage(page, { retryDelayMs: 0 })).rejects.toBe(error);
    expect(goto).toHaveBeenCalledOnce();
    expect(navigationDecisions()).toEqual([
      expect.objectContaining({
        decision: "stop",
        decision_reason: "error_not_retryable",
        failure_kind: "page_crashed",
      }),
    ]);
  });

  test.each([
    ["Execution context was destroyed", "execution_context_destroyed"],
    ["Frame was detached", "frame_detached"],
    ["timeout 1000ms exceeded", "timeout"],
  ])("復帰対象外のエラーは再試行しない: %s", async (message, kind) => {
    const failure = new Error(message);
    const goto = vi.fn<Page["goto"]>().mockRejectedValue(failure);
    const page = { ...diagnosticEventMethods(), goto, isClosed: () => false } as unknown as Page;
    await expect(navigateToAccountsPage(page, { retryDelayMs: 0 })).rejects.toBe(failure);
    expect(goto).toHaveBeenCalledOnce();
    expect(navigationDecisions()).toEqual([
      expect.objectContaining({
        decision: "stop",
        decision_reason: "error_not_retryable",
        failure_kind: kind,
        retry_delay_ms: null,
      }),
    ]);
  });

  test.each([
    "net::ERR_ABORTED",
    "Timeout 60000ms exceeded",
    "Navigation is interrupted by another navigation",
  ])("再試行の上限と操作IDを記録する: %s", async (message) => {
    const failure = new Error(message);
    const goto = vi.fn<Page["goto"]>().mockRejectedValue(failure);
    const page = { ...diagnosticEventMethods(), goto, isClosed: () => false } as unknown as Page;
    await expect(navigateToAccountsPage(page, { retryDelayMs: 0 })).rejects.toBe(failure);
    expect(goto).toHaveBeenCalledTimes(2);
    const records = navigationDecisions();
    expect(records).toEqual([
      expect.objectContaining({
        attempt: 1,
        max_attempts: 2,
        decision: "retry",
        decision_reason: "retryable_error",
      }),
      expect.objectContaining({
        attempt: 2,
        max_attempts: 2,
        decision: "stop",
        decision_reason: "attempts_exhausted",
      }),
    ]);
    expect(records[0].operation_id).toBe(records[1].operation_id);
    expect(records[0].operation_id).toMatch(/^[a-f0-9-]{36}$/);
  });

  test("閉じたページは再試行対象のエラーでも停止理由を記録する", async () => {
    const failure = new Error("net::ERR_ABORTED");
    const goto = vi.fn<Page["goto"]>().mockRejectedValue(failure);
    const page = { ...diagnosticEventMethods(), goto, isClosed: () => true } as unknown as Page;
    await expect(navigateToAccountsPage(page, { retryDelayMs: 0 })).rejects.toBe(failure);
    expect(goto).toHaveBeenCalledOnce();
    expect(navigationDecisions()).toEqual([
      expect.objectContaining({ decision: "stop", decision_reason: "page_closed" }),
    ]);
  });
});

describe("runRefreshStage", () => {
  test("グループ切替の開始・成功を同じIDで記録する", async () => {
    await expect(runRefreshStage("group_switch", async () => true)).resolves.toBe(true);
    const started = diagnostics("refresh_stage_started")[0];
    const done = diagnostics("refresh_stage_done")[0];
    expect(started.stage).toBe("group_switch");
    expect(done.stage_id).toBe(started.stage_id);
    expect(done.elapsed_ms).toBeGreaterThanOrEqual(0);
  });

  test("失敗段階だけを記録し、例外文を保存せず元の例外を返す", async () => {
    const failure = new Error("page.goto: Timeout 30000ms exceeded: private-test-marker");
    await expect(
      runRefreshStage("home_navigation", async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(diagnostics("refresh_stage_failed")).toEqual([
      expect.objectContaining({
        stage: "home_navigation",
        failure_kind: "timeout",
        timeout_ms: 30000,
      }),
    ]);
    expect(JSON.stringify(diagnostics("refresh_stage_failed"))).not.toContain(
      "private-test-marker",
    );
  });
});

describe("prepareRefreshPage", () => {
  test("通信終了を待たず、DOMとボタンの表示だけを確認する", async () => {
    const { page, button, goto, waitForLoadState } = preparationPage();
    await prepareRefreshPage(page, { retryDelayMs: 0 });
    expect(goto).toHaveBeenCalledExactlyOnceWith("https://moneyforward.com/", {
      waitUntil: "domcontentloaded",
      timeout: 60000,
    });
    expect(button.waitFor).toHaveBeenCalledExactlyOnceWith({ state: "visible", timeout: 15000 });
    expect(waitForLoadState).not.toHaveBeenCalled();
    expect(button.click).not.toHaveBeenCalled();
    expect(diagnostics("refresh_stage_done").map(({ stage }) => stage)).toEqual([
      "home_navigation",
      "modal_dismiss",
      "button_wait",
    ]);
  });

  test.each([
    "Timeout 60000ms exceeded",
    "Navigation is interrupted by another navigation",
    "net::ERR_ABORTED",
  ])("クリック前の一時的な失敗を1回再試行する: %s", async (message) => {
    const { page, button, goto } = preparationPage();
    goto.mockRejectedValueOnce(new Error(message));
    await prepareRefreshPage(page, { retryDelayMs: 0 });
    expect(goto).toHaveBeenCalledTimes(2);
    expect(button.waitFor).toHaveBeenCalledOnce();
    expect(button.click).not.toHaveBeenCalled();
    expect(diagnostics("refresh_preparation_decision")).toEqual([
      expect.objectContaining({ decision: "retry", attempt: 1, max_attempts: 2 }),
    ]);
  });

  test.each(["home_navigation", "button_wait"])(
    "%s のタイムアウトが続く場合は2回で止める",
    async (stage) => {
      const { page, button, goto } = preparationPage();
      const failure = new Error("Timeout 15000ms exceeded");
      if (stage === "home_navigation") goto.mockRejectedValue(failure);
      else button.waitFor.mockRejectedValue(failure);
      await expect(prepareRefreshPage(page, { retryDelayMs: 0 })).rejects.toBe(failure);
      expect(goto).toHaveBeenCalledTimes(2);
      expect(button.click).not.toHaveBeenCalled();
      expect(diagnostics("refresh_stage_failed")).toHaveLength(2);
      expect(diagnostics("refresh_stage_failed").every((record) => record.stage === stage)).toBe(
        true,
      );
      const decisions = diagnostics("refresh_preparation_decision");
      expect(decisions.map(({ decision }) => decision)).toEqual(["retry", "stop"]);
      expect(decisions[1].decision_reason).toBe("attempts_exhausted");
      expect(decisions[0].operation_id).toBe(decisions[1].operation_id);
    },
  );

  test.each([false, true])("クラッシュや閉じたページは再試行しない: closed=%s", async (closed) => {
    const { page, button, goto } = preparationPage();
    const failure = new Error(closed ? "Timeout 60000ms exceeded" : "Page crashed");
    page.isClosed = () => closed;
    goto.mockRejectedValue(failure);
    await expect(prepareRefreshPage(page, { retryDelayMs: 0 })).rejects.toBe(failure);
    expect(goto).toHaveBeenCalledOnce();
    expect(button.click).not.toHaveBeenCalled();
  });
});

describe("clickRefreshButton: MoneyForward の返事", () => {
  const account: AccountStatus = {
    mfId: "a",
    name: "Institution a",
    status: "ok",
    lastUpdated: "12/01 06:33",
    type: "自動連携",
    url: "/accounts/show/a",
    totalAssets: 0,
  };

  // The page sends the request on click; the answer arrives while the start is awaited.
  function answeringPage(
    answers: { status: number; method?: string; url?: string }[],
    afterMs = 3000,
  ) {
    let waited = 0;
    const { page, button } = preparationPage();
    const listeners = new Set<(response: unknown) => void>();
    page.on = vi.fn((event: string, listener: (response: unknown) => void) => {
      if (event === "response") listeners.add(listener);
      return page;
    }) as unknown as Page["on"];
    page.off = vi.fn((event: string, listener: (response: unknown) => void) => {
      if (event === "response") listeners.delete(listener);
      return page;
    }) as unknown as Page["off"];
    page.waitForTimeout = vi.fn(async (ms) => {
      vi.setSystemTime(Date.now() + ms);
      const before = waited;
      waited += ms;
      if (before >= afterMs || waited < afterMs) return;
      for (const { status, method = "POST", url = "/aggregation_queue" } of answers) {
        for (const listener of listeners)
          listener({
            status: () => status,
            url: () => new URL(url, "https://moneyforward.com").toString(),
            request: () => ({ method: () => method, isNavigationRequest: () => false }),
          });
      }
    });
    return { page, button, listeners };
  }

  test.each([403, 429, 503])("断られたら待たず、押し直さずに終える: HTTP %s", async (status) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T21:33:10.000Z"));
    vi.mocked(getRegisteredAccounts).mockResolvedValue({ accounts: [account] });
    const { page, button, listeners } = answeringPage([{ status }]);

    const { result, registeredAccounts } = await clickRefreshButton(page);

    expect(result).toMatchObject({
      completed: false,
      refusedStatus: status,
      remainingCount: 1,
      incompleteAccounts: ["Institution a"],
    });
    expect(registeredAccounts.accounts).toEqual([account]);
    expect(button.click).toHaveBeenCalledOnce();
    expect(getRegisteredAccounts).toHaveBeenCalledOnce();
    expect(diagnostics("refresh_request_answered")).toEqual([
      expect.objectContaining({ http_status: status }),
    ]);
    expect(listeners.size).toBe(0);
  });

  test.each([
    ["受け付けられた", [{ status: 200 }]],
    ["返事が無い", []],
    [
      "別の要求の失敗だけ",
      [
        { status: 403, method: "GET" },
        { status: 403, url: "/other" },
        { status: 403, url: "https://ads.example/aggregation_queue" },
      ],
    ],
  ])("%s ときは、今までどおり更新を待つ", async (_label, answers) => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T21:33:10.000Z"));
    vi.mocked(getRegisteredAccounts)
      .mockResolvedValueOnce({ accounts: [account] })
      .mockResolvedValue({ accounts: [{ ...account, lastUpdated: "12/02 06:35" }] });
    const { page, listeners } = answeringPage(answers);

    const { result } = await clickRefreshButton(page);

    expect(result).toMatchObject({ completed: true, remainingCount: 0 });
    expect(result.refusedStatus).toBeUndefined();
    expect(listeners.size).toBe(0);
  });

  test("返事が遅くても、断られたことに気づく", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-12-01T21:33:10.000Z");
    vi.setSystemTime(start);
    vi.mocked(getRegisteredAccounts).mockResolvedValue({ accounts: [account] });
    const { page } = answeringPage([{ status: 403 }], 12_000);
    const { result } = await clickRefreshButton(page);
    expect(result.refusedStatus).toBe(403);
    expect(Date.now() - start.getTime()).toBe(12_000);
  });

  test("待つ口座が無くても、断られたら完了にしない", async () => {
    vi.mocked(getRegisteredAccounts).mockResolvedValue({ accounts: [account] });
    const { page } = answeringPage([{ status: 403 }]);
    vi.useFakeTimers({ toFake: ["Date"] });
    const { result } = await clickRefreshButton(page, { waitExclusions: [account.name] });
    expect(result).toMatchObject({ completed: false, refusedStatus: 403, remainingCount: 0 });
  });

  test("クリックに失敗しても、監視を外す", async () => {
    vi.mocked(getRegisteredAccounts).mockResolvedValue({ accounts: [account] });
    const { page, button, listeners } = answeringPage([]);
    button.click.mockRejectedValue(new Error("Timeout 5000ms exceeded"));
    await expect(clickRefreshButton(page)).rejects.toThrow("Timeout");
    expect(listeners.size).toBe(0);
  });
});

describe("clickRefreshButton", () => {
  const started = new Date("2026-12-01T21:33:10.000Z");
  const linked = (
    mfId: string,
    lastUpdated: string,
    status: AccountStatus["status"] = "ok",
  ): AccountStatus => ({
    mfId,
    name: "Institution " + mfId,
    status,
    lastUpdated,
    type: "自動連携",
    url: "/accounts/show/" + mfId,
    totalAssets: 0,
  });

  test("口座一覧が空でも、正常口座の更新時刻が進むまで1回のクリックで待つ", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(started);
    const before = linked("a", "12/01 06:33");
    const after = linked("a", "12/02 06:35");
    vi.mocked(getRegisteredAccounts)
      .mockResolvedValueOnce({ accounts: [before] })
      .mockResolvedValueOnce({ accounts: [] })
      .mockResolvedValueOnce({ accounts: [before] })
      .mockResolvedValueOnce({ accounts: [after] });
    const { page, button } = preparationPage();
    page.waitForTimeout = vi.fn(async (ms) => {
      vi.setSystemTime(Date.now() + ms);
    });
    const onWaiting = vi.fn();

    await expect(clickRefreshButton(page, { onWaiting })).resolves.toMatchObject({
      result: {
        completed: true,
        remainingCount: 0,
        evidence: {
          accounts: [
            {
              updated: true,
              beforeLastUpdatedAt: "2026-11-30T21:33:00.000Z",
              importLastUpdatedAt: "2026-12-01T21:35:00.000Z",
            },
          ],
        },
      },
      registeredAccounts: { accounts: [after] },
    });
    expect(onWaiting.mock.calls.map(([progress]) => progress.remainingCount)).toEqual([1, 1, 0]);
    expect(button.click).toHaveBeenCalledOnce();
  });

  test("期限を延ばさず、最後に読めた口座情報と未更新口座を返す", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(started);
    const accounts = [linked("a", "12/01 06:33"), linked("b", "12/01 06:33", "suspended")];
    vi.mocked(getRegisteredAccounts)
      .mockResolvedValueOnce({ accounts })
      .mockResolvedValue({ accounts: [] });
    const { page, button } = preparationPage();
    page.waitForTimeout = vi.fn(async (ms) => {
      vi.setSystemTime(Date.now() + ms);
    });
    const out = await clickRefreshButton(page, { maxWaitMinutes: 20, pollIntervalMs: 60000 });
    expect(Date.now() - started.getTime()).toBeLessThanOrEqual(20 * 60000);
    expect(out).toMatchObject({
      result: {
        completed: false,
        remainingCount: 1,
        incompleteAccounts: ["Institution a"],
        evidence: {
          accounts: [{ updated: false, importLastUpdatedAt: "2026-11-30T21:33:00.000Z" }],
        },
      },
      registeredAccounts: { accounts },
    });
    expect(button.click).toHaveBeenCalledOnce();
  });

  test("ログイン直後に更新中だった口座も対象にし、更新が終わるまで待つ（12/08・09 の再現）", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(started);
    // MoneyForward starts refreshing on login, so the baseline before the click already shows 更新中.
    const before = [linked("a", "12/01 06:33", "updating"), linked("b", "12/01 06:33", "updating")];
    // The clock is 06:33:10 JST at the start and moves with each wait; times must not be in the future.
    const halfway = [linked("a", "12/02 06:33"), linked("b", "12/01 06:33", "updating")];
    const done = [linked("a", "12/02 06:33"), linked("b", "12/02 06:34")];
    vi.mocked(getRegisteredAccounts)
      .mockResolvedValueOnce({ accounts: before })
      .mockResolvedValueOnce({ accounts: halfway })
      .mockResolvedValueOnce({ accounts: done });
    const { page, button } = preparationPage();
    page.waitForTimeout = vi.fn(async (ms) => {
      vi.setSystemTime(Date.now() + ms);
    });
    const onWaiting = vi.fn();
    const out = await clickRefreshButton(page, { onWaiting, pollIntervalMs: 60000 });
    expect(out.result).toMatchObject({
      completed: true,
      remainingCount: 0,
      incompleteAccounts: [],
    });
    expect(out.result.evidence?.accounts.map((a) => a.name)).toEqual([
      "Institution a",
      "Institution b",
    ]);
    expect(onWaiting.mock.calls.map(([progress]) => progress.remainingCount)).toEqual([1, 0]);
    expect(button.click).toHaveBeenCalledOnce();
  });

  test("更新中のままの口座は、時刻が進んでいても完了にしない", () => {
    const start = started.getTime();
    const targets = refreshTargets([linked("a", "12/01 06:33", "updating")], start);
    expect(targets.map((target) => target.name)).toEqual(["Institution a"]);
    const result = compareRefresh(
      targets,
      [linked("a", "12/02 06:34", "updating")],
      start,
      start + 60000,
    );
    expect(result).toMatchObject({
      completed: false,
      remainingCount: 1,
      incompleteAccounts: ["Institution a"],
    });
  });

  test.each(["error", "suspended"] as const)(
    "更新中からエラー・一時停止（%s）になった口座は、時刻が進んでも更新済みにしない",
    (status) => {
      const start = started.getTime();
      const targets = refreshTargets([linked("a", "12/01 06:33", "updating")], start);
      for (const time of ["12/02 06:34", "12/01 06:33"]) {
        const result = compareRefresh(targets, [linked("a", time, status)], start, start + 60000);
        expect(result).toMatchObject({
          completed: false,
          remainingCount: 1,
          incompleteAccounts: ["Institution a"],
        });
      }
    },
  );

  test("REFRESH_WAIT_EXCLUDE の口座は待たない。読めない表の確認は外さない", () => {
    expect(
      getRefreshWaitExclusions({ REFRESH_WAIT_EXCLUDE: " モバイルPASMO, IIJmio、x ," }),
    ).toEqual(["モバイルPASMO", "IIJmio", "x"]);
    expect(getRefreshWaitExclusions({})).toEqual([]);
    const start = started.getTime();
    const accounts = [linked("a", "12/01 06:33"), linked("b", "11/03 06:46")];
    expect(refreshTargets(accounts, start, ["Institution b"]).map((t) => t.mfId)).toEqual(["a"]);
    expect(refreshTargets(accounts, start, ["Institution a", "Institution b"])).toEqual([]);
    expect(() =>
      refreshTargets([linked("a", "12/01 06:33", "unknown")], start, ["Institution a"]),
    ).toThrow("Could not verify");
  });

  test("基準の時点で更新中かつ時刻が進んでいた口座は、正常になれば時刻が同じでも完了にする", () => {
    const start = started.getTime(); // 06:33:10 JST
    // 06:34 is read at 06:34:10 so the baseline keeps it (a future time would be dropped to null).
    for (const [time, baselineAt] of [
      ["12/02 06:34", start + 60000],
      ["12/02 06:33", start],
    ] as const) {
      const targets = refreshTargets([linked("a", time, "updating")], baselineAt);
      expect(targets[0]?.lastUpdated).not.toBeNull();
      const readAt = baselineAt + 60000;
      expect(compareRefresh(targets, [linked("a", time, "updating")], start, readAt)).toMatchObject(
        {
          completed: false,
        },
      );
      // Unreadable is not proof of finishing: only a normal (ok) row may skip the time check.
      expect(compareRefresh(targets, [linked("a", time, "unknown")], start, readAt)).toMatchObject({
        completed: false,
      });
      expect(compareRefresh(targets, [linked("a", time)], start, readAt)).toMatchObject({
        completed: true,
        incompleteAccounts: [],
      });
    }
    // An old time stays incomplete even after the status returns to normal.
    const stale = refreshTargets([linked("b", "12/01 06:33", "updating")], start);
    expect(compareRefresh(stale, [linked("b", "12/01 06:33")], start, start + 60000)).toMatchObject(
      {
        completed: false,
      },
    );
  });

  test("開始分内の更新は開始後に採った基準値から前進した場合だけ認める", () => {
    const old = linked("a", "12/01 06:33");
    const sameMinute = linked("b", "12/02 06:33");
    const blocked = linked("c", "12/01 06:33", "error");
    const start = started.getTime();
    const targets = refreshTargets([old, sameMinute, blocked], start);
    const result = compareRefresh(
      targets,
      [linked("a", "12/02 06:33"), sameMinute, blocked],
      start,
      start + 1000,
    );
    expect(result.evidence.accounts.map(({ name, updated }) => [name, updated])).toEqual([
      ["Institution a", true],
      ["Institution b", false],
    ]);
  });

  test("状態を読めない口座（unknown）も判定の対象に残し、黙って完了扱いにしない", () => {
    const start = started.getTime();
    const blocked = linked("a", "12/01 06:33", "error");
    const unreadable = linked("b", "12/01 06:33", "unknown");
    const targets = refreshTargets([blocked, unreadable], start);
    expect(targets.map((target) => target.name)).toEqual(["Institution b"]);
    const stuck = compareRefresh(targets, [blocked, unreadable], start, start + 1000);
    expect(stuck).toMatchObject({
      completed: false,
      remainingCount: 1,
      incompleteAccounts: ["Institution b"],
    });
    const mixed = refreshTargets([linked("c", "12/01 06:33"), unreadable], start);
    expect(mixed.map((target) => target.name)).toEqual(["Institution c", "Institution b"]);
  });

  test("Modal Message iframe が出ていても閉じてから更新を押せる", async () => {
    const clicks: string[] = [];
    const refreshButton = {
      waitFor: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
      click: vi.fn<() => Promise<void>>(async () => {
        clicks.push("refresh");
      }),
    };
    const closeButton = {
      count: vi.fn<() => Promise<number>>(async () => 1),
      click: vi.fn<() => Promise<void>>(async () => {
        clicks.push("close");
      }),
    };
    const iframeLocator = {
      count: vi.fn<() => Promise<number>>(async () => 1),
    };
    const page = {
      ...diagnosticEventMethods(),
      goto: vi.fn<() => Promise<void>>(async () => undefined),
      waitForLoadState: vi.fn<() => Promise<void>>(async () => undefined),
      waitForTimeout: vi.fn<() => Promise<void>>(async () => undefined),
      locator: vi.fn<(selector: string) => unknown>((selector: string) => {
        if (selector === 'a:has-text("一括更新")') return { first: () => refreshButton };
        if (selector === 'iframe[title="Modal Message"]') return { first: () => iframeLocator };
        if (selector === "#account-table tr:has(td.account-status)")
          return { count: async () => 0 };
        throw new Error(`Unexpected locator: ${selector}`);
      }),
      frameLocator: vi.fn<() => unknown>(() => ({
        locator: vi.fn<(selector: string) => unknown>((selector: string) => ({
          first: () => {
            if (selector === 'button[aria-label="閉じる"]') return closeButton;
            return { count: async () => 0, click: async () => undefined };
          },
        })),
      })),
    } as unknown as Page;

    vi.mocked(getRegisteredAccounts).mockResolvedValue({
      accounts: [linked("a", "12/01 06:33", "error")],
    });
    const { result } = await clickRefreshButton(page);

    expect(clicks).toEqual(["close", "refresh"]);
    expect(result).toMatchObject({ completed: true, incompleteAccounts: [] });
  });
});
