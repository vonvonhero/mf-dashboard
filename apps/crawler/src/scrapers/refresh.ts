import { randomUUID } from "node:crypto";
import type { RegisteredAccounts, RefreshResult } from "@mf-dashboard/db/types";
import { mfUrls } from "@mf-dashboard/meta/urls";
import type { Page, Response } from "playwright";
import { safeErrorDetails, writeCrawlerDiagnostic } from "../auth/diagnostics.js";
import { debug, info, warn } from "../logger.js";
import { withAccountsPageDiagnostics } from "./accounts-diagnostics.js";
import { runRefreshStage } from "./refresh-diagnostics.js";
import { compareRefresh, getRefreshWaitExclusions, refreshTargets } from "./refresh-evidence.js";
import { getRegisteredAccounts } from "./registered-accounts.js";

const DEFAULT_MAX_WAIT_MINUTES = 20;
const POLL_INTERVAL_MS = 60000; // 60 seconds
const NAVIGATION_RETRY_DELAY_MS = 1000;
const NAVIGATION_TIMEOUT_MS = 60000;
const REFRESH_BUTTON_TIMEOUT_MS = 15000;
const REFRESH_ANSWER_TIMEOUT_MS = 15000;

interface NavigationOptions {
  retryDelayMs?: number;
  deadline?: number;
}

function isRetryableNavigationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("net::ERR_ABORTED") ||
    message.includes("Timeout") ||
    safeErrorDetails(error).failure_kind === "navigation_interrupted"
  );
}

function isRetryableAccountsReadError(error: unknown): boolean {
  return (
    isRetryableNavigationError(error) ||
    ["execution_context_destroyed", "frame_detached"].includes(safeErrorDetails(error).failure_kind)
  );
}

export async function navigateToAccountsPage(
  page: Page,
  options: NavigationOptions = {},
): Promise<void> {
  const MAX_RETRIES = 1;
  const retryDelayMs = options.retryDelayMs ?? NAVIGATION_RETRY_DELAY_MS;
  const operationId = randomUUID();

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const timeLeft = (options.deadline ?? Infinity) - Date.now();
    if (timeLeft <= 0) throw new Error("Accounts navigation Timeout");
    try {
      await withAccountsPageDiagnostics(
        page,
        "refresh_navigation",
        async (checkpoint, navigation) => {
          await checkpoint("navigation");
          navigation("started");
          await page.goto(mfUrls.accounts, {
            waitUntil: "domcontentloaded",
            timeout: Math.min(NAVIGATION_TIMEOUT_MS, timeLeft),
          });
          navigation("completed");
        },
        { operationId, attempt: attempt + 1, maxAttempts: MAX_RETRIES + 1 },
      );
      return;
    } catch (err) {
      const logDecision = (decision: "retry" | "stop", reason: string) =>
        writeCrawlerDiagnostic({
          event: "accounts_navigation_decision",
          operation: "refresh_navigation",
          operation_id: operationId,
          attempt: attempt + 1,
          max_attempts: MAX_RETRIES + 1,
          decision,
          decision_reason: reason,
          retry_delay_ms: decision === "retry" ? retryDelayMs : null,
          ...safeErrorDetails(err),
        });
      if (page.isClosed()) {
        logDecision("stop", "page_closed");
        throw err;
      }

      const retryable =
        isRetryableNavigationError(err) &&
        (options.deadline ?? Infinity) - Date.now() > retryDelayMs;
      if (!retryable || attempt === MAX_RETRIES) {
        logDecision("stop", retryable ? "attempts_exhausted" : "error_not_retryable");
        throw err;
      }

      logDecision("retry", "retryable_error");
      // A crashed Playwright page can reject page.waitForTimeout() and mask the
      // original navigation error. Use a process timer between attempts instead.
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

async function dismissBlockingModal(page: Page): Promise<boolean> {
  const iframeSelector = 'iframe[title="Modal Message"]';
  const iframe = page.locator(iframeSelector).first();
  if (!(await iframe.count())) {
    return false;
  }

  const modalFrame = page.frameLocator(iframeSelector);
  const closeCandidates = [
    'button[aria-label="閉じる"]',
    'button[aria-label="Close"]',
    'button:has-text("閉じる")',
    'button:has-text("×")',
    'button:has-text("✕")',
    'button:has-text("X")',
    'a:has-text("閉じる")',
    '[role="button"][aria-label="閉じる"]',
  ];

  for (const selector of closeCandidates) {
    const button = modalFrame.locator(selector).first();
    if (await button.count()) {
      try {
        await button.click({ timeout: 2000 });
        await page.waitForTimeout(500);
        info(`Dismissed blocking modal via selector: ${selector}`);
        return true;
      } catch {
        // Try next candidate
      }
    }
  }

  const programmaticClose = modalFrame.locator(".ab-programmatic-close-button").first();
  if (await programmaticClose.count()) {
    try {
      await programmaticClose.click({ timeout: 2000 });
      await page.waitForTimeout(500);
      info("Dismissed blocking modal via .ab-programmatic-close-button");
      return true;
    } catch {
      // continue fallback
    }
  }

  const frameCloseButton = modalFrame.locator(".ab-close-button").first();
  if (await frameCloseButton.count()) {
    try {
      await frameCloseButton.click({ timeout: 2000 });
      await page.waitForTimeout(500);
      info("Dismissed blocking modal via .ab-close-button in iframe");
      return true;
    } catch {
      // continue fallback
    }
  }

  try {
    const clicked = await page.evaluate((selector) => {
      const iframe = document.querySelector(selector) as HTMLIFrameElement | null;
      const doc = iframe?.contentDocument;
      if (!doc) return false;

      const button = doc.querySelector(
        ".ab-programmatic-close-button, .ab-close-button",
      ) as HTMLElement | null;
      if (button) {
        button.click();
        return true;
      }

      const body = doc.body as HTMLElement | null;
      if (body) {
        body.click();
        return true;
      }

      return false;
    }, iframeSelector);

    if (clicked) {
      await page.waitForTimeout(500);
      info("Dismissed blocking modal via iframe DOM click fallback");
      return true;
    }
  } catch {
    // ignore and continue fallback
  }

  try {
    await page.keyboard.press("Escape");
    await page.waitForTimeout(500);
    if (!(await iframe.count())) {
      info("Dismissed blocking modal via Escape");
      return true;
    }
  } catch {
    // ignore and continue fallback
  }

  try {
    const removed = await page.evaluate((selector) => {
      const iframe = document.querySelector(selector);
      if (!iframe) return false;

      const root = iframe.closest('.ab-iam-root, [role="complementary"]');
      if (root instanceof HTMLElement) {
        root.remove();
        return true;
      }

      iframe.remove();
      return true;
    }, iframeSelector);

    if (removed) {
      await page.waitForTimeout(500);
      info("Dismissed blocking modal by removing overlay from DOM");
      return true;
    }
  } catch {
    // ignore and fall through
  }

  warn("Detected blocking modal iframe, but could not dismiss it automatically");
  return false;
}

async function readRefreshBaseline(page: Page): Promise<RegisteredAccounts> {
  const read = async () => {
    await navigateToAccountsPage(page);
    return getRegisteredAccounts(page, { alreadyOnAccountsPage: true, requireLinkedRows: true });
  };
  try {
    return await read();
  } catch (error) {
    if (page.isClosed() || !isRetryableAccountsReadError(error)) throw error;
    return read();
  }
}

interface RefreshWaitProgress {
  elapsedSeconds: number;
  incompleteAccounts: string[];
  maxWaitMinutes: number;
  nextCheckSeconds: number;
  remainingCount: number;
}

interface RefreshOptions {
  maxWaitMinutes?: number;
  /** Account names not to wait for (default: REFRESH_WAIT_EXCLUDE) */
  waitExclusions?: readonly string[];
  pollIntervalMs?: number;
  startedAt?: string;
  onWaiting?: (progress: RefreshWaitProgress) => Promise<void> | void;
}

export function getMaxWaitMinutes(env: NodeJS.ProcessEnv = process.env): number {
  const configuredValue = Number(env.MAX_WAIT_MINUTES);
  return Number.isFinite(configuredValue) && configuredValue > 0
    ? configuredValue
    : DEFAULT_MAX_WAIT_MINUTES;
}

// Read-only preparation: retries never include the account-refresh click.
export async function prepareRefreshPage(
  page: Page,
  options: NavigationOptions = {},
): Promise<void> {
  const maxAttempts = 2;
  const operationId = randomUUID();
  const retryDelayMs = options.retryDelayMs ?? NAVIGATION_RETRY_DELAY_MS;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await runRefreshStage("home_navigation", () =>
        page.goto(mfUrls.home, {
          waitUntil: "domcontentloaded",
          timeout: NAVIGATION_TIMEOUT_MS,
        }),
      );
      await runRefreshStage("modal_dismiss", () => dismissBlockingModal(page));
      await runRefreshStage("button_wait", () =>
        page.locator('a:has-text("一括更新")').first().waitFor({
          state: "visible",
          timeout: REFRESH_BUTTON_TIMEOUT_MS,
        }),
      );
      return;
    } catch (failure) {
      const closed = page.isClosed();
      const retryable = isRetryableNavigationError(failure);
      const retry = !closed && retryable && attempt < maxAttempts;
      writeCrawlerDiagnostic({
        event: "refresh_preparation_decision",
        operation_id: operationId,
        attempt,
        max_attempts: maxAttempts,
        decision: retry ? "retry" : "stop",
        decision_reason: closed
          ? "page_closed"
          : !retryable
            ? "error_not_retryable"
            : retry
              ? "retryable_error"
              : "attempts_exhausted",
        retry_delay_ms: retry ? retryDelayMs : null,
        ...safeErrorDetails(failure),
      });
      if (!retry) throw failure;
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
  }
}

/**
 * Watch MoneyForward's answer to the refresh request that the button sends (an XHR to
 * /aggregation_queue). The click itself succeeds even when the request is refused, as with every
 * morning run since 2026-12-22 (HTTP 403); only the answer tells.
 */
function watchRefreshAnswer(page: Page) {
  let status: number | null = null;
  const onResponse = (response: Response) => {
    try {
      const { origin, pathname } = new URL(response.url());
      if (
        response.request().method() === "POST" &&
        origin === new URL(mfUrls.home).origin &&
        /^\/f?aggregation_queue\d*$/.test(pathname)
      ) {
        status = response.status();
        writeCrawlerDiagnostic({ event: "refresh_request_answered", http_status: status });
      }
    } catch {
      // Watching must never break the refresh.
    }
  };
  page.on("response", onResponse);
  return { status: () => status, stop: () => page.off("response", onResponse) };
}

export async function clickRefreshButton(
  page: Page,
  options: RefreshOptions = {},
): Promise<{ result: RefreshResult; registeredAccounts: RegisteredAccounts }> {
  const maxWaitMinutes = options.maxWaitMinutes ?? getMaxWaitMinutes();
  const maxWaitTimeMs = maxWaitMinutes * 60 * 1000;
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const startedAt = options.startedAt ? Date.parse(options.startedAt) : Date.now();
  debug("Looking for refresh button...");

  let registeredAccounts = await readRefreshBaseline(page);
  const observedAt = Date.now();
  if (registeredAccounts.accounts.length === 0)
    throw new Error("No registered account rows found before refresh");
  const waitExclusions = options.waitExclusions ?? getRefreshWaitExclusions();
  const targets = refreshTargets(registeredAccounts.accounts, observedAt, waitExclusions);
  if (waitExclusions.length > 0) {
    // Counts only: the evidence does not carry excluded accounts yet (follow-up).
    const excluded =
      refreshTargets(registeredAccounts.accounts, observedAt).length - targets.length;
    info(`Not waiting for ${excluded} account(s) listed in REFRESH_WAIT_EXCLUDE`);
  }
  const linkedIds = registeredAccounts.accounts
    .filter((account) => account.type === "自動連携")
    .map((account) => account.mfId);

  await prepareRefreshPage(page);

  let startTime: number;
  let result: ReturnType<typeof compareRefresh>;
  const answer = watchRefreshAnswer(page);
  try {
    const refreshButton = page.locator('a:has-text("一括更新")').first();
    try {
      await runRefreshStage("button_click", () => refreshButton.click({ timeout: 5000 }));
    } catch (error) {
      const dismissed = await runRefreshStage("modal_dismiss", () => dismissBlockingModal(page));
      if (!dismissed) {
        throw error;
      }
      await runRefreshStage("button_click_retry", () => refreshButton.click({ timeout: 5000 }));
    }
    startTime = Date.now();
    result = compareRefresh(targets, registeredAccounts.accounts, startedAt, observedAt);

    await runRefreshStage("refresh_start_wait", async () => {
      const first = Math.min(3000, maxWaitTimeMs);
      await page.waitForTimeout(first);
      // Normally answered within a second. Leaving the page would cancel a slow request.
      const limit = Math.min(REFRESH_ANSWER_TIMEOUT_MS, maxWaitTimeMs);
      for (let waited = first; answer.status() === null && waited < limit; waited += 1000)
        await page.waitForTimeout(1000);
    });
  } finally {
    answer.stop();
  }
  const refused = answer.status();
  if (refused !== null && refused >= 400) {
    // Nothing was started, so waiting cannot help. Never press again: the answer was a refusal.
    warn(`MoneyForward refused the refresh request (HTTP ${refused})`);
    return {
      result: { ...result, completed: false, refusedStatus: refused },
      registeredAccounts,
    };
  }
  if (targets.length === 0) return { result, registeredAccounts };

  info("Waiting for each account's last update to advance...");
  const deadline = startTime + maxWaitTimeMs;
  let finalCheck = false;
  while (Date.now() < deadline) {
    try {
      await navigateToAccountsPage(page, { deadline });
      const timeLeft = deadline - Date.now();
      if (timeLeft <= 0) break;
      const sample = await getRegisteredAccounts(page, {
        alreadyOnAccountsPage: true,
        deadline,
        requireLinkedRows: true,
      });
      const capturedAt = Date.now();
      if (capturedAt > deadline) break;
      const ids = new Set(sample.accounts.map((account) => account.mfId));
      if (sample.accounts.length > 0 && linkedIds.every((id) => ids.has(id))) {
        registeredAccounts = sample;
        result = compareRefresh(targets, registeredAccounts.accounts, startedAt, capturedAt);
      }
    } catch (error) {
      if (page.isClosed() || !isRetryableAccountsReadError(error)) throw error;
    }
    const remainingMs = deadline - Date.now();
    const wait = Math.min(pollIntervalMs, remainingMs);
    await options.onWaiting?.({
      elapsedSeconds: Math.round((Date.now() - startTime) / 1000),
      incompleteAccounts: result.incompleteAccounts,
      maxWaitMinutes,
      nextCheckSeconds: Math.max(0, Math.round(wait / 1000)),
      remainingCount: result.remainingCount,
    });
    if (result.completed) return { result, registeredAccounts };
    if (remainingMs <= 0 || finalCheck) break;
    finalCheck = wait === remainingMs;
    // Reserve time for a fresh observation near the deadline.
    await page.waitForTimeout(finalCheck ? Math.max(0, wait - 5000) : wait);
  }

  warn("Max wait time exceeded. " + result.remainingCount + " accounts did not confirm an update.");
  return { result, registeredAccounts };
}
