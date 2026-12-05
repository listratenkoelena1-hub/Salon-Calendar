"use strict";

const os = require("node:os");
const path = require("node:path");
const {
  minutesToTime,
  parseDashAppointmentDetail,
  parseDashNotification,
  stableHash,
  timeToMinutes
} = require("./dash-sync-core");

const DASH_BASE_URL = "https://www.partnersdash.com";
const DASH_APPOINTMENTS_URL = `${DASH_BASE_URL}/appointments`;
const DEFAULT_TIMEOUT_MS = 30000;
const DASH_LOGIN_TIMEOUT_MS = 90000;
const DASH_NOTIFICATION_ROWS = ".notif-drawer.ant-drawer-open .notif-item, li.notification-item-container";
const DASH_EMAIL_SELECTORS = [
  'input[type="email"]',
  'input[name="email"]',
  'input[id*="email" i]',
  'input[autocomplete="username"]',
  'input[autocomplete="email"]',
  'input[placeholder*="email" i]'
];
const DASH_PASSWORD_SELECTORS = [
  'input[type="password"]',
  'input[name="password"]',
  'input[id*="password" i]',
  'input[autocomplete="current-password"]',
  'input[placeholder*="password" i]'
];
const DASH_READY_SELECTORS = [
  '[aria-label="bell"]',
  'button[aria-label="plus"]',
  'input[placeholder="Select date"]',
  '.react-grid-layout'
];

function toTwelveHour(value) {
  const match = String(value || "").match(/^(\d{2}):(\d{2})$/);
  if (!match) return "";
  const hour24 = Number(match[1]);
  const minute = match[2];
  if (hour24 > 23) return "";
  const meridiem = hour24 >= 12 ? "pm" : "am";
  const hour12 = hour24 % 12 || 12;
  return `${String(hour12).padStart(2, "0")}:${minute} ${meridiem}`;
}

function buildCreateBlockUrl(block) {
  const params = new URLSearchParams({
    date: block.date,
    start: block.start,
    staff: block.dashStaffId,
    createNew: "true"
  });
  return `${DASH_APPOINTMENTS_URL}/block-time?${params.toString()}`;
}

function buildEditBlockUrl(block) {
  const params = new URLSearchParams({
    createNew: "false",
    date: block.date,
    start: block.start,
    end: block.end,
    aid: block.dashBlockId,
    staff: block.dashStaffId,
    description: block.description || ""
  });
  return `${DASH_APPOINTMENTS_URL}/block-time?${params.toString()}`;
}

function buildAppointmentsDateUrl(date) {
  const params = new URLSearchParams({ date: String(date || "") });
  return `${DASH_APPOINTMENTS_URL}?${params.toString()}`;
}

function getDashBlockIdFromUrl(value) {
  try {
    return new URL(String(value || ""), DASH_BASE_URL).searchParams.get("aid") || "";
  } catch (_error) {
    return "";
  }
}

function getDashStaffIdFromUrl(value) {
  try {
    return new URL(String(value || ""), DASH_BASE_URL).searchParams.get("staff") || "";
  } catch (_error) {
    return "";
  }
}

function getStaticNotificationTime(value) {
  const match = String(value || "").match(/(?:\bat\s+|,\s*)(\d{1,2}:\d{2}\s*(?:am|pm))\s*$/i);
  return match ? match[1].replace(/\s+/g, " ").toLowerCase().padStart(8, "0") : "";
}

function normalizeVisibleLabel(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

async function loadBrowserRuntime() {
  const [puppeteerModule, chromiumModule] = await Promise.all([
    import("puppeteer-core"),
    import("@sparticuz/chromium")
  ]);
  return {
    puppeteer: puppeteerModule.default || puppeteerModule,
    chromium: chromiumModule.default || chromiumModule
  };
}

async function launchDashBrowser({ executablePath = "" } = {}) {
  const { puppeteer, chromium } = await loadBrowserRuntime();
  if (typeof chromium.setGraphicsMode !== "undefined") chromium.setGraphicsMode = false;
  const args = typeof puppeteer.defaultArgs === "function"
    ? await puppeteer.defaultArgs({ args: chromium.args, headless: "shell" })
    : chromium.args;
  return puppeteer.launch({
    args,
    defaultViewport: { width: 1280, height: 900, deviceScaleFactor: 1 },
    executablePath: executablePath || await chromium.executablePath(),
    headless: "shell",
    // Warm Cloud Function instances can reuse the authenticated cookie without
    // putting it into Firestore or logs. The profile disappears with /tmp.
    userDataDir: path.join(os.tmpdir(), "roses-dash-browser-profile")
  });
}

async function prepareDashPage(page) {
  await page.setBypassServiceWorker(true);
  await page.setCacheEnabled(false);
  await page.setUserAgent(
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/138.0.0.0 Safari/537.36"
  );
  await page.setExtraHTTPHeaders({ "Accept-Language": "en-CA,en;q=0.9" });
}

async function firstVisible(page, selectors) {
  for (const selector of selectors) {
    const handle = await page.$(selector);
    if (!handle) continue;
    const visible = await handle.evaluate(element => {
      const style = window.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
    });
    if (visible) return handle;
  }
  return null;
}

async function clickButtonByText(page, labels) {
  const wanted = labels.map(label => String(label).trim().toLowerCase());
  const clicked = await page.evaluate(values => {
    const buttons = Array.from(document.querySelectorAll("button"));
    const button = buttons.find(item => values.includes(String(item.textContent || "").trim().toLowerCase()));
    if (!button) return false;
    button.click();
    return true;
  }, wanted);
  if (!clicked) throw new Error(`Dash button was not found: ${labels.join(" / ")}`);
}

async function getSafeDashPageState(page) {
  let parsedUrl;
  try {
    parsedUrl = new URL(page.url());
  } catch (_error) {
    parsedUrl = null;
  }
  const state = await page.evaluate(({ emailSelectors, passwordSelectors, readySelectors }) => {
    const bodyText = String(document.body?.innerText || "").toLowerCase();
    const title = String(document.title || "").toLowerCase();
    const hasAny = selectors => selectors.some(selector => Boolean(document.querySelector(selector)));
    return {
      readyState: String(document.readyState || "unknown"),
      hasEmailField: hasAny(emailSelectors),
      hasPasswordField: hasAny(passwordSelectors),
      hasDashboardMarker: hasAny(readySelectors),
      iframeCount: document.querySelectorAll("iframe").length,
      challengeDetected: /just a moment|checking your browser|verify you are human|access denied/.test(`${title} ${bodyText}`)
    };
  }, {
    emailSelectors: DASH_EMAIL_SELECTORS,
    passwordSelectors: DASH_PASSWORD_SELECTORS,
    readySelectors: DASH_READY_SELECTORS
  });
  return {
    host: parsedUrl?.hostname || "unknown",
    path: parsedUrl?.pathname || "unknown",
    ...state
  };
}

function formatSafeDashPageState(state) {
  return [
    `host=${state.host}`,
    `path=${state.path}`,
    `ready=${state.readyState}`,
    `email=${state.hasEmailField ? 1 : 0}`,
    `password=${state.hasPasswordField ? 1 : 0}`,
    `dashboard=${state.hasDashboardMarker ? 1 : 0}`,
    `iframes=${Number(state.iframeCount || 0)}`,
    `challenge=${state.challengeDetected ? 1 : 0}`
  ].join(";");
}

async function throwDashPageStateError(page, stage, originalError) {
  let state = null;
  try {
    state = await getSafeDashPageState(page);
  } catch (_stateError) {
    // Preserve the original stage when the page itself can no longer be read.
  }
  const suffix = state ? `;${formatSafeDashPageState(state)}` : "";
  const error = new Error(`Dash page was not ready;stage=${stage}${suffix}`);
  error.code = state?.challengeDetected ? "DASH_BROWSER_CHALLENGE" : "DASH_PAGE_NOT_READY";
  error.cause = originalError;
  throw error;
}

async function waitForDashDashboardReady(page) {
  await page.waitForFunction(
    ({ emailSelectors, passwordSelectors, readySelectors }) => {
      const isVisible = element => {
        if (!element) return false;
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.visibility !== "hidden" && style.display !== "none" && rect.width > 0 && rect.height > 0;
      };
      const anyVisible = selectors => selectors.some(selector => isVisible(document.querySelector(selector)));
      return (
        anyVisible(readySelectors) &&
        !anyVisible(emailSelectors) &&
        !anyVisible(passwordSelectors)
      );
    },
    { timeout: DASH_LOGIN_TIMEOUT_MS },
    {
      emailSelectors: DASH_EMAIL_SELECTORS,
      passwordSelectors: DASH_PASSWORD_SELECTORS,
      readySelectors: DASH_READY_SELECTORS
    }
  );
  try {
    await page.waitForNetworkIdle({ idleTime: 750, timeout: 10000 });
  } catch (_error) {
    // Dash keeps background requests open; the visible stable dashboard is enough.
  }
  await new Promise(resolve => setTimeout(resolve, 500));
}

async function ensureDashLogin(page, { email, password }) {
  await prepareDashPage(page);
  try {
    await page.goto(DASH_APPOINTMENTS_URL, {
      waitUntil: "domcontentloaded",
      timeout: DASH_LOGIN_TIMEOUT_MS
    });
    await page.waitForFunction(
      ({ emailSelectors, readySelectors }) => (
        emailSelectors.some(selector => Boolean(document.querySelector(selector))) ||
        readySelectors.some(selector => Boolean(document.querySelector(selector)))
      ),
      { timeout: DASH_LOGIN_TIMEOUT_MS },
      { emailSelectors: DASH_EMAIL_SELECTORS, readySelectors: DASH_READY_SELECTORS }
    );
  } catch (error) {
    await throwDashPageStateError(page, "landing", error);
  }
  const emailInput = await firstVisible(page, DASH_EMAIL_SELECTORS);
  if (!emailInput) {
    try {
      await waitForDashDashboardReady(page);
    } catch (error) {
      await throwDashPageStateError(page, "existing-session", error);
    }
    return;
  }

  const passwordInput = await firstVisible(page, DASH_PASSWORD_SELECTORS);
  if (!passwordInput) await throwDashPageStateError(page, "password-field");
  await emailInput.click({ clickCount: 3 });
  await page.keyboard.press("Backspace");
  await emailInput.type(String(email || ""));
  await passwordInput.click({ clickCount: 3 });
  await page.keyboard.press("Backspace");
  await passwordInput.type(String(password || ""));
  try {
    await clickButtonByText(page, ["log in", "login", "sign in"]);
    await waitForDashDashboardReady(page);
  } catch (error) {
    await throwDashPageStateError(page, "sign-in", error);
  }
}

async function createAuthenticatedDashPage(browser, credentials) {
  const authPage = await browser.newPage();
  try {
    await ensureDashLogin(authPage, credentials);
    return authPage;
  } catch (error) {
    if (!authPage.isClosed()) await authPage.close().catch(() => {});
    throw error;
  }
}

function isRetryableNavigationError(error) {
  return /detached frame|net::err_aborted/i.test(String(error?.message || error || ""));
}

function dashNavigationReached(actualUrl, requestedUrl) {
  try {
    const actual = new URL(String(actualUrl || ""));
    const requested = new URL(String(requestedUrl || ""));
    return (
      actual.origin === requested.origin &&
      actual.pathname === requested.pathname &&
      actual.searchParams.get("date") === requested.searchParams.get("date")
    );
  } catch (_error) {
    return false;
  }
}

async function navigateDashPage(page, url, timeout = DEFAULT_TIMEOUT_MS) {
  let lastError = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await page.goto(url, { waitUntil: "domcontentloaded", timeout });
    } catch (error) {
      lastError = error;
      if (!isRetryableNavigationError(error) || page.isClosed()) throw error;
      await new Promise(resolve => setTimeout(resolve, 500));
      if (dashNavigationReached(page.url(), url)) return null;
      if (attempt === 2) throw error;
    }
  }
  throw lastError;
}

async function selectAntValue(page, selector, label, rawValue = "") {
  const current = normalizeVisibleLabel(await readSelectedAntLabel(page, selector));
  if (current === normalizeVisibleLabel(label)) return;
  await page.click(selector);
  await page.waitForSelector(".ant-select-dropdown .ant-select-item-option", { timeout: 10000 });

  // Dash uses a readonly Ant Design combobox backed by a virtual list. Text
  // entry and role=option selectors do not work here, so scan the rendered
  // option window and advance the virtual holder until the exact title is in
  // view.
  await page.evaluate(() => {
    const dropdowns = Array.from(document.querySelectorAll(".ant-select-dropdown"));
    const dropdown = dropdowns.find(element => {
      const style = window.getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden";
    });
    const holder = dropdown?.querySelector(".rc-virtual-list-holder");
    if (holder) {
      holder.scrollTop = 0;
      holder.dispatchEvent(new Event("scroll", { bubbles: true }));
    }
  });

  let selected = false;
  for (let attempt = 0; attempt < 24 && !selected; attempt += 1) {
    await new Promise(resolve => setTimeout(resolve, 40));
    const optionHandles = await page.$$(".ant-select-dropdown .ant-select-item-option");
    for (const optionHandle of optionHandles) {
      const matches = await optionHandle.evaluate((item, values) => {
        const normalized = value => String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
        const dropdown = item.closest(".ant-select-dropdown");
        const style = dropdown ? window.getComputedStyle(dropdown) : null;
        if (!style || style.display === "none" || style.visibility === "hidden") return false;
        return (
          normalized(item.getAttribute("title")) === normalized(values.labelValue) ||
          normalized(item.textContent) === normalized(values.labelValue) ||
          (values.raw && normalized(item.textContent) === normalized(values.raw))
        );
      }, { labelValue: label, raw: rawValue });
      if (!matches) continue;
      await optionHandle.click();
      selected = true;
      break;
    }
    if (selected) break;
    const canContinue = await page.evaluate(() => {
      const dropdowns = Array.from(document.querySelectorAll(".ant-select-dropdown"));
      const dropdown = dropdowns.find(element => {
        const style = window.getComputedStyle(element);
        return style.display !== "none" && style.visibility !== "hidden";
      });
      if (!dropdown) return false;
      const holder = dropdown.querySelector(".rc-virtual-list-holder");
      if (!holder) return false;
      const before = holder.scrollTop;
      const step = Math.max(Math.floor(holder.clientHeight * 0.75), 64);
      holder.scrollTop = Math.min(holder.scrollHeight - holder.clientHeight, before + step);
      holder.dispatchEvent(new Event("scroll", { bubbles: true }));
      return holder.scrollTop > before;
    });
    if (!canContinue) break;
  }

  if (!selected) throw new Error(`Dash option was not found: ${label}`);
  const chosen = normalizeVisibleLabel(await readSelectedAntLabel(page, selector));
  if (chosen !== normalizeVisibleLabel(label)) {
    throw new Error(`Dash selected ${chosen || "nothing"} instead of ${normalizeVisibleLabel(label)}.`);
  }
}

async function readSelectedAntLabel(page, selector) {
  const field = await page.$(selector);
  if (!field) return "";
  return field.evaluate(element => {
    const selected = element.closest(".ant-select")?.querySelector(".ant-select-selection-item");
    return String(selected?.getAttribute("title") || selected?.textContent || element.value || "").trim();
  });
}

async function assertSelectedDashStaff(page, block) {
  const expected = normalizeVisibleLabel(block?.dashStaffName);
  if (!expected) throw new Error("Dash staff name is missing from the requested block.");
  const actual = normalizeVisibleLabel(await readSelectedAntLabel(page, "#staff"));
  if (!actual || actual !== expected) {
    throw new Error("Dash Block Time opened with a different staff selection.");
  }
}

async function fillDescription(page, description) {
  const field = await page.$("#description");
  if (!field) throw new Error("Dash Block Time description field was not found.");
  await field.click();
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  await page.keyboard.down(modifier);
  await page.keyboard.press("A");
  await page.keyboard.up(modifier);
  await page.keyboard.press("Backspace");
  await field.type(String(description || ""));
}

async function waitForBlockForm(page, expectedHeading) {
  await page.waitForFunction(heading => (
    Array.from(document.querySelectorAll("h1,h2,h3,h4"))
      .some(item => String(item.textContent || "").trim() === heading)
  ), { timeout: DEFAULT_TIMEOUT_MS }, expectedHeading);
}

async function openExistingBlockByDescription(page, block) {
  const cards = await readDashCalendarCards(page, block.date);
  const candidates = cards.filter(card => dashBlockCardMatches(card, block));
  for (const candidate of candidates) {
    const located = await openDashBlockCard(page, candidate);
    const staffMatches = !block.dashStaffId ||
      located.dashStaffId === block.dashStaffId ||
      normalizeVisibleLabel(located.dashStaffName) === normalizeVisibleLabel(block.dashStaffName);
    if (located.dashBlockId && staffMatches) return located;
  }
  return null;
}

async function createBlockDirect(page, block) {
  const createUrl = buildCreateBlockUrl(block);
  await page.goto(createUrl, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
  await waitForBlockForm(page, "New Block Time");
  await assertSelectedDashStaff(page, block);
  await selectAntValue(page, "#startTime", toTwelveHour(block.start), block.start);
  await selectAntValue(page, "#endTime", toTwelveHour(block.end), block.end);
  await fillDescription(page, block.description);
  await clickButtonByText(page, ["save"]);
  await page.waitForFunction(
    () => location.pathname === "/appointments",
    { timeout: DEFAULT_TIMEOUT_MS }
  );
  const cards = await readDashCalendarCards(page, block.date);
  const created = cards.find(item => (
    item.isBlock &&
    normalizeVisibleLabel(item.dashStaffName) === normalizeVisibleLabel(block.dashStaffName) &&
    minutesToTime(item.startMinutes) === block.start &&
    minutesToTime(item.endMinutes) === block.end &&
    String(item.description || "").trim() === String(block.description || "").trim()
  ));
  if (!created) {
    throw new Error("Dash did not expose the newly created Block Time in the calendar.");
  }
  const located = await openDashBlockCard(page, created);
  return {
    dryRun: false,
    action: "created",
    observedKey: stableHash(created.cardKey),
    dashBlockId: located.dashBlockId,
    dashStaffId: located.dashStaffId || block.dashStaffId || "",
    editUrl: located.editUrl
  };
}

async function createBlock(page, block, { dryRun = false } = {}) {
  const createUrl = buildCreateBlockUrl(block);
  if (dryRun) return { dryRun: true, action: "create", createUrl, block };
  const visibleCards = await readDashCalendarCards(page, block.date);
  const visibleExisting = visibleCards.find(item => (
    item.isBlock &&
    normalizeVisibleLabel(item.dashStaffName) === normalizeVisibleLabel(block.dashStaffName) &&
    minutesToTime(item.startMinutes) === block.start &&
    minutesToTime(item.endMinutes) === block.end &&
    String(item.description || "").trim() === String(block.description || "").trim()
  ));
  if (visibleExisting) {
    const located = await openDashBlockCard(page, visibleExisting);
    return {
      dryRun: false,
      action: "adopted",
      observedKey: stableHash(visibleExisting.cardKey),
      dashBlockId: located.dashBlockId,
      dashStaffId: located.dashStaffId || block.dashStaffId || "",
      editUrl: located.editUrl
    };
  }

  const conflicts = await findDashCalendarConflicts(page, block);
  if (conflicts.appointments.length) {
    const error = new Error("Dash already has an appointment in the requested Block Time range.");
    error.code = "DASH_APPOINTMENT_OVERLAP";
    throw error;
  }
  if (conflicts.integrationBlocks.length) {
    const error = new Error("Another Rose Calendar block overlaps the requested Block Time range.");
    error.code = "DASH_INTEGRATION_BLOCK_OVERLAP";
    throw error;
  }
  if (!conflicts.manualBlocks.length) return createBlockDirect(page, block);

  // An exact manual block is converted in place to an integration-owned block.
  // A partial manual block is removed before the exact calendar interval is
  // created. If creation fails, restore every removed block from the captured
  // form values before surfacing the error.
  if (
    conflicts.manualBlocks.length === 1 &&
    conflicts.manualBlocks[0].start === block.start &&
    conflicts.manualBlocks[0].end === block.end
  ) {
    const updated = await updateBlock(page, conflicts.manualBlocks[0], block, { dryRun: false });
    return { ...updated, action: "adopted" };
  }

  for (const manual of conflicts.manualBlocks) {
    await deleteBlock(page, manual, { dryRun: false });
  }
  try {
    const created = await createBlockDirect(page, block);
    return { ...created, action: "replaced" };
  } catch (error) {
    for (const manual of conflicts.manualBlocks) {
      try {
        await createBlockDirect(page, {
          ...manual,
          description: manual.description || "Restored Block Time"
        });
      } catch (_restoreError) {
        // The original error is retained; the sync issue document will make
        // this failed replacement visible for manual recovery.
      }
    }
    throw error;
  }
}

async function updateBlock(page, link, desired, { dryRun = false } = {}) {
  const existing = {
    ...link,
    dashBlockId: link.dashBlockId,
    description: link.description || desired.description
  };
  const changedOwner = existing.date !== desired.date || Boolean(
    existing.dashStaffId &&
    desired.dashStaffId &&
    existing.dashStaffId !== desired.dashStaffId
  );
  if (changedOwner) {
    if (dryRun) return { dryRun: true, action: "recreate", existing, desired };
    const created = await createBlock(page, desired, { dryRun: false });
    await deleteBlock(page, existing, { dryRun: false });
    return { ...created, action: "recreated" };
  }

  const located = dryRun || (existing.editUrl && existing.dashBlockId)
    ? null
    : await openExistingBlockByDescription(page, existing);
  if (!dryRun && !located) {
    return createBlock(page, desired, { dryRun: false });
  }
  const effectiveExisting = located
    ? { ...existing, ...located }
    : existing;
  const editUrl = effectiveExisting.editUrl || buildEditBlockUrl(effectiveExisting);
  if (dryRun) return { dryRun: true, action: "update", editUrl, desired };
  await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
  await waitForBlockForm(page, "Edit Block Time");
  await assertSelectedDashStaff(page, desired);
  await selectAntValue(page, "#startTime", toTwelveHour(desired.start), desired.start);
  await selectAntValue(page, "#endTime", toTwelveHour(desired.end), desired.end);
  await fillDescription(page, desired.description);
  await clickButtonByText(page, ["save"]);
  await page.waitForFunction(() => location.pathname === "/appointments", { timeout: DEFAULT_TIMEOUT_MS });
  return {
    dryRun: false,
    action: "updated",
    dashBlockId: effectiveExisting.dashBlockId,
    editUrl: buildEditBlockUrl({ ...desired, dashBlockId: effectiveExisting.dashBlockId })
  };
}

async function deleteBlock(page, link, { dryRun = false } = {}) {
  const located = dryRun || (link.editUrl && link.dashBlockId)
    ? null
    : await openExistingBlockByDescription(page, link);
  if (!dryRun && !located && !(link.editUrl && link.dashBlockId)) {
    return { dryRun: false, action: "missing" };
  }
  const effectiveLink = located ? { ...link, ...located } : link;
  const editUrl = effectiveLink.editUrl || buildEditBlockUrl(effectiveLink);
  if (dryRun) return { dryRun: true, action: "delete", editUrl };
  await page.goto(editUrl, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
  await waitForBlockForm(page, "Edit Block Time");
  if (effectiveLink.dashStaffName) await assertSelectedDashStaff(page, effectiveLink);

  let nativeDialogHandled = false;
  page.once("dialog", async dialog => {
    nativeDialogHandled = true;
    if (dialog.type() !== "confirm" || !/delete|remove/i.test(dialog.message())) {
      await dialog.dismiss();
      return;
    }
    await dialog.accept();
  });
  await clickButtonByText(page, ["delete"]);

  // Current Dash builds can delete Block Time immediately without displaying
  // a second confirmation surface. Treat the verified return to the calendar
  // as the authoritative success signal in that variant.
  try {
    await page.waitForFunction(() => location.pathname === "/appointments", { timeout: 2500 });
    return { dryRun: false, action: "deleted" };
  } catch (_directDeleteWaitError) {
    // Older builds use either a native confirm or an Ant Design dialog below.
  }

  if (!nativeDialogHandled) {
    try {
      await page.waitForSelector('[role="dialog"]', { timeout: 2500 });
      const confirmed = await page.evaluate(() => {
        const dialog = document.querySelector('[role="dialog"]');
        if (!dialog) return false;
        const buttons = Array.from(dialog.querySelectorAll("button"));
        const button = buttons.find(item => /^(delete|yes|ok|confirm)$/i.test(String(item.textContent || "").trim()));
        if (!button) return false;
        button.click();
        return true;
      });
      if (!confirmed) throw new Error("Dash deletion confirmation button was not found.");
    } catch (error) {
      if (!nativeDialogHandled) throw error;
    }
  }
  await page.waitForFunction(() => location.pathname === "/appointments", { timeout: DEFAULT_TIMEOUT_MS });
  return { dryRun: false, action: "deleted" };
}

async function readNotificationSummaries(page, limit) {
  await page.goto(DASH_APPOINTMENTS_URL, { waitUntil: "domcontentloaded", timeout: DEFAULT_TIMEOUT_MS });
  await page.waitForSelector('[aria-label="bell"]', { timeout: DEFAULT_TIMEOUT_MS });
  await page.click('[aria-label="bell"]');
  try {
    await page.waitForFunction(selector =>
      Boolean(document.querySelector(selector) ||
        document.querySelector(".notif-drawer.ant-drawer-open .ant-empty")),
    { timeout: 10000 }, DASH_NOTIFICATION_ROWS);
  } catch (_error) {
    throw new Error("Dash notification list or explicit empty state did not load.");
  }
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const currentCount = await page.$$eval(DASH_NOTIFICATION_ROWS, items => items.length);
    if (currentCount >= limit) break;
    const clicked = await page.evaluate(() => {
      const buttons = Array.from(document.querySelectorAll("button"));
      const button = buttons.find(item => /^load more$/i.test(String(item.textContent || "").trim()));
      if (!button) return false;
      button.click();
      return true;
    });
    if (!clicked) break;
    try {
      await page.waitForFunction((selector, previousCount) => (
        document.querySelectorAll(selector).length > previousCount
      ), { timeout: 10000 }, DASH_NOTIFICATION_ROWS, currentCount);
    } catch (_error) {
      break;
    }
  }
  return page.$$eval(DASH_NOTIFICATION_ROWS, (items, maxItems) => items.slice(0, maxItems).map((item, index) => ({
    index,
    title: String(item.querySelector(".notif-item__title, h4")?.textContent || "").trim(),
    description: String(item.querySelector(".notif-item__message, .ant-list-item-meta-description p")?.textContent || "").trim(),
    observedLabel: String(
      Array.from(item.querySelectorAll(".notif-item__meta [title]"))
        .map(el => el.title || "").find(value => /\d{1,2}:\d{2}\s*(?:am|pm)$/i.test(value)) ||
      item.querySelector(".ant-list-item-meta-description span")?.textContent || ""
    ).trim()
  })), limit);
}

function buildNotificationCandidates(summaries) {
  const occurrenceByFingerprint = new Map();
  return (Array.isArray(summaries) ? summaries : []).map(summary => {
    const parsed = parseDashNotification(summary);
    if (!parsed) return null;
    const fingerprint = stableHash([
      parsed.title,
      parsed.description,
      getStaticNotificationTime(summary.observedLabel)
    ].join("|"));
    const occurrence = occurrenceByFingerprint.get(fingerprint) || 0;
    occurrenceByFingerprint.set(fingerprint, occurrence + 1);
    return {
      summary,
      parsed,
      fingerprint,
      occurrence,
      notificationKey: stableHash(`${fingerprint}|${occurrence}`)
    };
  }).filter(Boolean);
}

async function waitForDashAppointmentDetail(page) {
  await page.waitForFunction(
    () => location.pathname === "/appointments/view" && new URL(location.href).searchParams.has("aid"),
    { timeout: DEFAULT_TIMEOUT_MS }
  );
  await page.waitForFunction(
    () => {
      const bodyText = String(document.body?.innerText || "");
      const hasHeading = (
        bodyText.includes("Appointment Details") ||
        bodyText.includes("View Appointment")
      );
      const hasClient = (
        Boolean(document.querySelector('a[href*="/clients/details"]')) ||
        bodyText.includes("Search Client")
      );
      return hasHeading && hasClient && bodyText.includes("Dash Booking");
    },
    { timeout: DEFAULT_TIMEOUT_MS }
  );
}

async function parseDashAppointmentPage(page) {
  const visible = await page.evaluate(() => ({
    text: String(document.body?.innerText || ""),
    clientHint: String(
      document.querySelector('a[href*="/clients/details"]')?.textContent || ""
    ).replace(/\s+/g, " ").trim(),
    clientUrl: String(
      document.querySelector('a[href*="/clients/details"]')?.getAttribute("href") || ""
    ).trim()
  }));
  return parseDashAppointmentDetail({
    text: visible.text,
    clientHint: visible.clientHint,
    clientUrl: visible.clientUrl,
    url: page.url()
  });
}

async function readDashAppointmentById(page, dashBookingId) {
  const bookingId = String(dashBookingId || "").trim();
  if (!bookingId) throw new Error("A Dash appointment id is required.");
  const url = `${DASH_APPOINTMENTS_URL}/view?aid=${encodeURIComponent(bookingId)}`;
  await navigateDashPage(page, url);
  await waitForDashAppointmentDetail(page);
  return parseDashAppointmentPage(page);
}

async function readNewDashAppointments(page, { knownNotificationKeys = new Set(), limit = 20, minDate = "" } = {}) {
  const summaries = await readNotificationSummaries(page, limit);
  const candidates = buildNotificationCandidates(summaries)
    .filter(candidate => !minDate || candidate.parsed.date >= minDate);
  // Dash does not expose a notification id in the DOM. Identical bookings can
  // therefore share the same visible fingerprint. If one occurrence in such a
  // group is new, reopen the whole (normally one-item) group and let the stable
  // Dash appointment id provide the final deduplication in Firestore.
  const fingerprintsWithNewOccurrence = new Set(candidates
    .filter(candidate => !knownNotificationKeys.has(candidate.notificationKey))
    .map(candidate => candidate.fingerprint));
  const newItems = [];
  for (const candidate of candidates) {
    if (!fingerprintsWithNewOccurrence.has(candidate.fingerprint)) continue;

    // Reopen the notification panel for every item because viewing a detail
    // navigates away from the list and the DOM nodes are replaced.
    const currentSummaries = await readNotificationSummaries(
      page,
      Math.max(10, Number(candidate.summary.index) + 1)
    );
    const currentCandidate = buildNotificationCandidates(currentSummaries).find(item => (
      item.fingerprint === candidate.fingerprint &&
      item.occurrence === candidate.occurrence
    ));
    if (!currentCandidate) continue;
    const opened = await page.evaluate((selector, index) => {
      const row = document.querySelectorAll(selector)[index];
      if (!(row instanceof HTMLElement)) return { opened: false, href: "" };
      const link = row.querySelector('a[href*="/appointments/view"]');
      const href = String(link?.getAttribute("href") || "").trim();
      if (href) return { opened: true, href };
      // Dash normally attaches navigation to the list item itself. Calling the
      // DOM click method is more reliable than Puppeteer's geometric click for
      // a notification row inside an animated/scrolling dropdown.
      row.click();
      return { opened: true, href: "" };
    }, DASH_NOTIFICATION_ROWS, currentCandidate.summary.index);
    if (!opened?.opened) continue;
    if (opened.href) {
      await navigateDashPage(page, new URL(opened.href, DASH_APPOINTMENTS_URL).toString());
    }
    await waitForDashAppointmentDetail(page);
    const detail = await parseDashAppointmentPage(page);
    newItems.push({
      notificationKey: candidate.notificationKey,
      notificationFingerprint: candidate.fingerprint,
      notification: candidate.parsed,
      kind: candidate.parsed.kind,
      detail
    });
  }
  return newItems;
}

function addDateDays(dateKey, days) {
  const [year, month, day] = String(dateKey || "").split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + Number(days || 0), 12));
  if (Number.isNaN(date.getTime())) return "";
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, "0"),
    String(date.getUTCDate()).padStart(2, "0")
  ].join("-");
}

async function waitForDashCalendar(page) {
  await page.waitForSelector('input[placeholder="Select date"]', { timeout: DEFAULT_TIMEOUT_MS });
  await page.waitForFunction(
    () => Array.from(document.querySelectorAll("h4")).some(element => {
      const rect = element.getBoundingClientRect();
      return rect.width > 100 && rect.height > 0;
    }),
    { timeout: DEFAULT_TIMEOUT_MS }
  );
  try {
    await page.waitForFunction(
      () => !document.querySelector(".ant-spin-spinning"),
      { timeout: 10000 }
    );
  } catch (_error) {
    // Some Dash releases keep an unrelated hidden spinner mounted.
  }
  await new Promise(resolve => setTimeout(resolve, 250));
}

async function collectDashCalendarCards(page, date) {
  return page.evaluate(currentDate => {
    const staffHeadings = Array.from(document.querySelectorAll("h4"))
      .map(element => ({
        name: String(element.textContent || "").replace(/\s+/g, " ").trim(),
        rect: element.getBoundingClientRect()
      }))
      .filter(item => item.name && item.rect.width > 100 && item.rect.height > 0)
      .sort((left, right) => left.rect.x - right.rect.x);
    const cards = Array.from(document.querySelectorAll(".react-grid-item"));
    return cards.map((element, index) => {
      const text = String(element.innerText || "").replace(/\r/g, "").trim();
      const style = String(element.getAttribute("style") || "");
      const transform = style.match(/translate\(\s*([\d.-]+)px\s*,\s*([\d.-]+)px\s*\)/i);
      const heightMatch = style.match(/height:\s*([\d.-]+)px/i);
      const x = Number(transform?.[1]);
      const y = Number(transform?.[2]);
      const height = Number(heightMatch?.[1]);
      const staffIndex = Number.isFinite(x) ? Math.max(0, Math.round(x / 143)) : -1;
      const startMinutes = Number.isFinite(y) ? 6 * 60 + Math.round(y / 2) : null;
      const endMinutes = Number.isFinite(height) && Number.isFinite(startMinutes)
        ? startMinutes + Math.round(height / 2)
        : null;
      const lines = text.split(/\n+/).map(line => line.trim()).filter(Boolean);
      const isBlock = /^Blocked Time$/i.test(lines[0] || "");
      return {
        index,
        cardKey: `${style}|${text}`,
        date: currentDate,
        text,
        lines,
        isBlock,
        dashStaffName: staffHeadings[staffIndex]?.name || "",
        startMinutes,
        endMinutes,
        description: isBlock ? String(lines.slice(2).join(" ") || "").trim() : ""
      };
    });
  }, date);
}

async function clickDashCalendarCardByKey(page, cardKey) {
  const handles = await page.$$(".react-grid-item");
  for (const handle of handles) {
    const currentKey = await handle.evaluate(element => {
      const text = String(element.innerText || "").replace(/\r/g, "").trim();
      const style = String(element.getAttribute("style") || "");
      return `${style}|${text}`;
    });
    if (currentKey !== cardKey) continue;
    await handle.click();
    return true;
  }
  return false;
}

function classifyDashCalendarConflicts(cards, block) {
  const startMinutes = timeToMinutes(block?.start);
  const endMinutes = timeToMinutes(block?.end);
  const owner = normalizeVisibleLabel(block?.dashStaffName);
  const result = { appointments: [], integrationBlocks: [], manualBlocks: [] };
  if (!Number.isInteger(startMinutes) || !Number.isInteger(endMinutes) || endMinutes <= startMinutes || !owner) {
    return result;
  }
  for (const card of Array.isArray(cards) ? cards : []) {
    if (normalizeVisibleLabel(card.dashStaffName) !== owner) continue;
    if (!Number.isInteger(card.startMinutes) || !Number.isInteger(card.endMinutes)) continue;
    if (!(startMinutes < card.endMinutes && card.startMinutes < endMinutes)) continue;
    if (!card.isBlock) {
      result.appointments.push(card);
    } else if (/^Rose Calendar\s*\|\s*(?:appt|appt-tail|off):/i.test(String(card.description || "").trim())) {
      result.integrationBlocks.push(card);
    } else {
      result.manualBlocks.push(card);
    }
  }
  return result;
}

function dashBlockCardMatches(card, block) {
  if (!card?.isBlock || !block) return false;
  if (String(card.description || "").trim() !== String(block.description || "").trim()) return false;
  if (
    block.dashStaffName &&
    normalizeVisibleLabel(card.dashStaffName) !== normalizeVisibleLabel(block.dashStaffName)
  ) return false;
  if (block.start && minutesToTime(card.startMinutes) !== block.start) return false;
  if (block.end && minutesToTime(card.endMinutes) !== block.end) return false;
  return true;
}

async function openDashBlockCard(page, card) {
  await navigateDashPage(page, buildAppointmentsDateUrl(card.date));
  await waitForDashCalendar(page);
  const opened = await clickDashCalendarCardByKey(page, card.cardKey);
  if (!opened) throw new Error("The overlapping Dash Block Time could not be reopened safely.");
  await page.waitForFunction(
    () => location.pathname.endsWith("/appointments/block-time") && new URL(location.href).searchParams.has("aid"),
    { timeout: DEFAULT_TIMEOUT_MS }
  );
  const editUrl = page.url();
  const dashBlockId = getDashBlockIdFromUrl(editUrl);
  if (!dashBlockId) throw new Error("The overlapping Dash Block Time has no stable id.");
  return {
    ...card,
    start: minutesToTime(card.startMinutes),
    end: minutesToTime(card.endMinutes),
    dashBlockId,
    dashStaffId: getDashStaffIdFromUrl(editUrl) || "",
    editUrl
  };
}

async function findDashCalendarConflicts(page, block) {
  const cards = await readDashCalendarCards(page, block.date);
  const classified = classifyDashCalendarConflicts(cards, block);
  const integrationBlocks = [];
  const manualBlocks = [];
  for (const card of classified.integrationBlocks) {
    integrationBlocks.push(await openDashBlockCard(page, card));
  }
  for (const card of classified.manualBlocks) {
    manualBlocks.push(await openDashBlockCard(page, card));
  }
  return {
    appointments: classified.appointments,
    integrationBlocks,
    manualBlocks
  };
}

async function readDashCalendarCards(page, date) {
  await navigateDashPage(page, buildAppointmentsDateUrl(date));
  await waitForDashCalendar(page);
  return collectDashCalendarCards(page, date);
}

async function openDashCalendarCard(page, date, cardKey) {
  const cards = await readDashCalendarCards(page, date);
  const candidate = cards.find(item => item.cardKey === cardKey);
  if (!candidate) return null;
  const clicked = await clickDashCalendarCardByKey(page, cardKey);
  if (!clicked) return null;
  await waitForDashAppointmentDetail(page);
  return parseDashAppointmentPage(page);
}

async function readDashCalendarDay(page, date) {
  const cards = await readDashCalendarCards(page, date);
  const workingStaffNames = await page.evaluate(() => Array.from(document.querySelectorAll("h4"))
    .map(element => ({
      name: String(element.textContent || "").replace(/\s+/g, " ").trim(),
      rect: element.getBoundingClientRect()
    }))
    .filter(item => item.name && item.rect.width > 100 && item.rect.height > 0)
    .sort((left, right) => left.rect.x - right.rect.x)
    .map(item => item.name));
  const blocks = cards.filter(item => item.isBlock).map(item => ({
    date,
    start: minutesToTime(item.startMinutes),
    end: minutesToTime(item.endMinutes),
    dashStaffName: item.dashStaffName,
    description: item.description,
    observedKey: stableHash(item.cardKey)
  })).filter(item => item.start && item.end && item.dashStaffName);
  const appointments = [];
  const seen = new Set();
  for (const card of cards.filter(item => !item.isBlock)) {
    const detail = await openDashCalendarCard(page, date, card.cardKey);
    if (!detail?.dashBookingId || seen.has(detail.dashBookingId)) continue;
    seen.add(detail.dashBookingId);
    appointments.push(detail);
  }
  return { date, appointments, blocks, cardCount: cards.length, workingStaffNames };
}

async function readDashCalendarRange(page, { startDate, endDate } = {}) {
  const appointments = [];
  const blocks = [];
  const days = [];
  let date = String(startDate || "");
  const last = String(endDate || "");
  for (let guard = 0; date && last && date <= last && guard < 62; guard += 1) {
    const day = await readDashCalendarDay(page, date);
    appointments.push(...day.appointments);
    blocks.push(...day.blocks);
    days.push({
      date,
      appointments: day.appointments.length,
      blocks: day.blocks.length,
      cards: day.cardCount,
      workingStaffNames: day.workingStaffNames
    });
    date = addDateDays(date, 1);
  }
  return { startDate, endDate, appointments, blocks, days };
}

// The new calendar clears a date supplied on initial navigation. Select the
// day through its calendar picker and verify it before reading booking IDs.
async function selectDashMonitorDate(page, date) {
  const calendarButton = 'main button:has([aria-label="calendar"])';
  const picker = ".ant-picker-dropdown:not(.ant-picker-dropdown-hidden)";
  const cells = `${picker} td[title]`;
  const targetCell = `${cells}[title="${date}"]`;
  await page.waitForSelector(calendarButton, { visible: true, timeout: DEFAULT_TIMEOUT_MS });
  await page.click(calendarButton);
  let selected = false;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await page.waitForSelector(cells, { visible: true, timeout: DEFAULT_TIMEOUT_MS });
    const dates = await page.$$eval(cells, elements => elements
      .filter(el => el.getBoundingClientRect().width > 0 && /^\d{4}-\d{2}-\d{2}$/.test(el.title))
      .map(el => el.title).sort());
    if (dates.includes(date)) {
      await page.click(targetCell);
      selected = true;
      break;
    }
    if (!dates.length) throw new Error("Dash date picker did not expose its date cells.");
    const direction = date < dates[0] ? "Previous" : "Next";
    await page.click(`${picker} button[title^="${direction} month"]`);
    await page.waitForFunction((selector, previous) =>
      !Array.from(document.querySelectorAll(selector)).some(el => el.title === previous),
    { timeout: DEFAULT_TIMEOUT_MS }, cells, dates[0]);
  }
  if (!selected) throw new Error("Dash date picker could not reach the requested date.");
  await page.waitForFunction(expected => (
    location.pathname === "/appointments" &&
    new URL(location.href).searchParams.get("date") === expected &&
    !document.querySelector(".ant-picker-dropdown:not(.ant-picker-dropdown-hidden)")
  ), { timeout: DEFAULT_TIMEOUT_MS }, date);
}

function getDashMonitorBookingIds(cardIds) {
  return [...new Set(cardIds.map(value =>
    /^([a-f\d]{24})(?:_\d+)?$/i.exec(String(value || ""))?.[1]
  ).filter(Boolean))];
}

async function readDashMonitorCalendarRange(page, { startDate, endDate, skipKnownBookingIds } = {}) {
  const appointments = [];
  const days = [];
  const seen = new Set();
  for (let date = startDate, guard = 0; date && endDate && date <= endDate && guard < 62;
    date = addDateDays(date, 1), guard += 1) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid Dash monitor date.");
    await navigateDashPage(page, DASH_APPOINTMENTS_URL);
    let cardIds;
    try {
      await selectDashMonitorDate(page, date);
      await page.waitForSelector(".dash-cal-scroll [data-staff-_id]", { timeout: DEFAULT_TIMEOUT_MS });
      await page.waitForFunction(() =>
        !Array.from(document.querySelectorAll("main .ant-spin-spinning")).some(el =>
          el.getBoundingClientRect().height > 0
        ), { timeout: DEFAULT_TIMEOUT_MS });
      cardIds = await page.$$eval(".dash-cal-scroll [data-appt-_id]", elements =>
        elements.map(el => el.getAttribute("data-appt-_id")));
    } catch (error) {
      await throwDashPageStateError(page, "monitor-calendar-grid", error);
    }
    const bookingIds = getDashMonitorBookingIds(cardIds);
    if (cardIds.length && !bookingIds.length) throw new Error("Dash booking card IDs were not recognized.");
    const known = new Set(skipKnownBookingIds && bookingIds.length ? await skipKnownBookingIds(bookingIds) : []);
    const before = appointments.length;
    for (const bookingId of bookingIds) {
      if (seen.has(bookingId) || known.has(bookingId)) continue;
      let detail;
      try {
        detail = await readDashAppointmentById(page, bookingId);
      } catch (error) {
        await throwDashPageStateError(page, "monitor-calendar-detail", error);
      }
      if (detail?.dashBookingId !== bookingId || detail?.date !== date) continue;
      seen.add(bookingId);
      appointments.push(detail);
    }
    days.push({ date, appointments: appointments.length - before, cards: cardIds.length });
  }
  return { startDate, endDate, appointments, blocks: [], days };
}

function createDashBrowserClient(page, options = {}) {
  const dryRun = options.dryRun === true;
  return {
    createBlock: block => createBlock(page, block, { dryRun }),
    updateBlock: (link, block) => updateBlock(page, link, block, { dryRun }),
    deleteBlock: link => deleteBlock(page, link, { dryRun }),
    readNewDashAppointments: input => readNewDashAppointments(page, input),
    readDashEvents: input => readNewDashAppointments(page, input),
    readMonitorCalendarRange: input => readDashMonitorCalendarRange(page, input),
    readCalendarRange: input => readDashCalendarRange(page, input)
  };
}

module.exports = {
  DASH_APPOINTMENTS_URL,
  DASH_BASE_URL,
  buildNotificationCandidates,
  buildCreateBlockUrl,
  buildEditBlockUrl,
  buildAppointmentsDateUrl,
  classifyDashCalendarConflicts,
  dashBlockCardMatches,
  createBlock,
  createAuthenticatedDashPage,
  createDashBrowserClient,
  dashNavigationReached,
  deleteBlock,
  ensureDashLogin,
  formatSafeDashPageState,
  findDashCalendarConflicts,
  getSafeDashPageState,
  getDashBlockIdFromUrl,
  getDashMonitorBookingIds,
  getDashStaffIdFromUrl,
  getStaticNotificationTime,
  isRetryableNavigationError,
  launchDashBrowser,
  navigateDashPage,
  prepareDashPage,
  readDashCalendarCards,
  readDashCalendarDay,
  readDashCalendarRange,
  readDashAppointmentById,
  readNewDashAppointments,
  readSelectedAntLabel,
  selectAntValue,
  toTwelveHour,
  updateBlock
};
