import { Stagehand } from "@browserbasehq/stagehand";
import { z } from "zod";
import { existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { spawn, execSync } from "child_process";
import { config } from "./config.js";
import { loadState } from "./state.js";
import type { ChannelTarget, DiscordMessage } from "./types.js";

const SESSION_FILE = join(process.cwd(), "discord-session.json");

const CHROME_EXE = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";

// ── Zod schemas ───────────────────────────────────────────────────────────────

const MessagesSchema = z.object({
  messages: z.array(
    z.object({
      id: z.string().describe("The unique message ID (data-id or similar attribute)"),
      author: z.string().describe("The username of the message author"),
      content: z.string().describe("The full text content of the message"),
      timestamp: z.string().describe("The message timestamp string"),
    })
  ),
});


// ── System Chrome launcher (uses existing logged-in profile) ──────────────────

// Use explicit IPv4 — on Windows, "localhost" can resolve to ::1 (IPv6)
// but Chrome's remote debugging only binds to 127.0.0.1 (IPv4).
function cdpUrl(port: number) {
  return `http://127.0.0.1:${port}`;
}

async function isChromeDebugging(port: number): Promise<boolean> {
  try {
    const res = await fetch(`${cdpUrl(port)}/json/version`);
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureChromeDebugging(): Promise<void> {
  const port = config.discord.chromeDebugPort;

  // Reuse if already running with debug port
  if (await isChromeDebugging(port)) {
    console.log(`[discord] Chrome already on debug port ${port} — reusing`);
    return;
  }

  // Kill every chrome.exe so the profile lock is released
  try {
    execSync("taskkill /F /IM chrome.exe", { stdio: "pipe" });
    console.log("[discord] Killed existing Chrome processes");
  } catch {
    // Chrome wasn't running
  }

  // Poll until all chrome.exe are gone (up to 5 s)
  const killDeadline = Date.now() + 5_000;
  while (Date.now() < killDeadline) {
    try {
      const out = execSync("tasklist /FI \"IMAGENAME eq chrome.exe\" /NH", {
        encoding: "utf-8",
      });
      if (!out.includes("chrome.exe")) break;
    } catch {
      break;
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  // Extra buffer for Windows file-lock release
  await new Promise((r) => setTimeout(r, 1000));

  // Relaunch Chrome with remote debugging + existing profile
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${config.discord.chromeUserDataDir}`,
    `--profile-directory=${config.discord.chromeProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-mode",      // prevent Chrome from merging into bg instance
    "--disable-background-networking",
    "about:blank",
  ];

  console.log(`[discord] Launching Chrome: ${CHROME_EXE}`);
  console.log(`[discord] Args: ${args.join(" ")}`);

  const proc = spawn(CHROME_EXE, args, { detached: true, stdio: "ignore" });
  proc.unref();

  // Wait up to 20 seconds for the debug endpoint (IPv4 explicit)
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (await isChromeDebugging(port)) {
      console.log(`[discord] Chrome debug port ${port} ready ✓`);
      return;
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  throw new Error(
    `Chrome failed to expose debug port ${port} within 20 seconds.\n` +
      `Try running manually to check: "${CHROME_EXE}" --remote-debugging-port=${port} about:blank`
  );
}

// ── Stagehand factory (async — handles Chrome launch if needed) ───────────────

export async function createAndInitStagehand(): Promise<Stagehand> {
  if (config.browserbase.enabled) {
    const sh = new Stagehand({
      env: "BROWSERBASE",
      apiKey: config.browserbase.apiKey,
      model: "anthropic/claude-haiku-4-5",
      browserbaseSessionCreateParams: {
        browserSettings: { solveCaptchas: true, advancedStealth: true, recordSession: false },
      },
    } as ConstructorParameters<typeof Stagehand>[0]);
    await sh.init();
    return sh;
  }

  if (config.discord.chromeUserDataDir) {
    // Use the user's existing Chrome profile (Discord already logged in)
    await ensureChromeDebugging();
    const sh = new Stagehand({
      env: "LOCAL",
      model: "anthropic/claude-haiku-4-5",
      localBrowserLaunchOptions: {
        cdpUrl: cdpUrl(config.discord.chromeDebugPort),
      },
    } as ConstructorParameters<typeof Stagehand>[0]);
    await sh.init();
    // Give Chrome's tab registry a moment to settle after CDP connect
    await new Promise((r) => setTimeout(r, 2000));
    return sh;
  }

  // Fallback: fresh Playwright Chromium + cookie-based session
  const sh = new Stagehand({
    env: "LOCAL",
    model: "anthropic/claude-haiku-4-5",
    localBrowserLaunchOptions: { headless: false },
  } as ConstructorParameters<typeof Stagehand>[0]);
  await sh.init();
  return sh;
}

// ── Cookie-based session (used in Playwright fallback mode only) ──────────────

async function saveSession(stagehand: Stagehand): Promise<void> {
  const cookies = await stagehand.context.cookies("https://discord.com");
  writeFileSync(SESSION_FILE, JSON.stringify(cookies, null, 2), "utf-8");
  console.log(`[discord] Session saved → ${SESSION_FILE}`);
}

async function injectSavedSession(stagehand: Stagehand): Promise<boolean> {
  if (!existsSync(SESSION_FILE)) return false;
  try {
    const cookies = JSON.parse(readFileSync(SESSION_FILE, "utf-8"));
    await stagehand.context.addCookies(cookies);
    return true;
  } catch {
    return false;
  }
}

// ── Login / session check ─────────────────────────────────────────────────────

async function waitForActivePage(stagehand: Stagehand, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const page = stagehand.context.activePage();
    if (page) return page;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error("Timed out waiting for an active browser page");
}

async function waitForUrlContains(
  stagehand: Stagehand,
  substr: string,
  timeoutMs = 30_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const url = stagehand.context.activePage()?.url() ?? "";
    if (url.includes(substr)) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

export async function loginIfNeeded(stagehand: Stagehand): Promise<void> {
  const page = await waitForActivePage(stagehand);

  // Try saved session first
  const hadSession = await injectSavedSession(stagehand);
  if (hadSession) console.log("[discord] Injecting saved session cookies…");

  await page.goto("https://discord.com/login", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(2000);

  console.log(`[discord] URL after /login load: ${page.url()}`);

  if (!page.url().includes("/login")) {
    console.log("[discord] Already logged in ✓");
    return;
  }

  // Auto-login with credentials using focus + type (triggers real keyboard events
  // that React handles — unlike setting .value programmatically)
  if (config.discord.email && config.discord.password) {
    console.log("[discord] Waiting for login form…");

    // Poll for email input with multiple fallback selectors
    const SELECTORS = ['input[name="email"]', 'input[type="email"]', 'input[type="text"]'];
    let emailSel = "";
    const formDeadline = Date.now() + 15_000;
    while (Date.now() < formDeadline) {
      for (const sel of SELECTORS) {
        const found = await page.evaluate(`!!document.querySelector('${sel}')`);
        if (found) { emailSel = sel; break; }
      }
      if (emailSel) break;
      await page.waitForTimeout(400);
    }

    if (!emailSel) {
      console.warn("[discord] Login form not found after 15s");
    } else {
      console.log(`[discord] Form found (${emailSel}) — typing credentials…`);

      // Focus email field then type (React sees keyboard events)
      await page.evaluate(`document.querySelector('${emailSel}').focus()`);
      await page.waitForTimeout(300);
      await page.type(config.discord.email, { delay: 40 });

      // Focus password field then type
      await page.evaluate(`document.querySelector('input[type="password"]').focus()`);
      await page.waitForTimeout(300);
      await page.type(config.discord.password, { delay: 40 });

      await page.waitForTimeout(500);

      // Submit — press Enter on password field (most reliable)
      await page.evaluate(`
        const btn = document.querySelector('button[type="submit"]');
        const pwd  = document.querySelector('input[type="password"]');
        if (btn) btn.click();
        else if (pwd) pwd.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      `);

      console.log("[discord] Submitted — waiting for redirect…");
      const ok = await waitForUrlContains(stagehand, "/channels/", 30_000);
      if (ok) {
        await saveSession(stagehand);
        console.log("[discord] Logged in ✓");
        return;
      }
      console.warn("[discord] No redirect after 30s — check the browser (2FA?)");
    }
  }

  // Manual fallback — browser is visible, user completes login
  console.log("\n[discord] ⚠ Please log in manually in the browser window.\n");
  const ok = await waitForUrlContains(stagehand, "/channels/", 120_000);
  if (!ok) throw new Error("Discord login timed out (2 minutes)");
  await saveSession(stagehand);
  console.log("[discord] Logged in ✓");
}

// ── Navigate to a Discord channel and verify we arrived ──────────────────────

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function navigateTo(page: any, url: string, label: string): Promise<boolean> {
  // For thread URLs (/channels/S/F/threads/T) verify we landed on the right thread ID.
  // For forum/channel URLs (/channels/S/C) verify the channel ID is present.
  const threadId = url.match(/\/threads\/(\d+)/)?.[1];
  const channelId = url.match(/\/channels\/\d+\/(\d+)/)?.[1] ?? "";
  const needle = threadId ?? channelId;

  console.log(`[discord] → goto ${label}: ${url}`);
  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(3500);
  const landed = page.url() as string;
  console.log(`[discord]   landed: ${landed}`);

  if (needle && !landed.includes(needle)) {
    console.warn(`[discord]   ⚠ Discord redirected away! Expected "${needle}" in URL. Retrying…`);
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(4000);
    const retry = page.url() as string;
    console.log(`[discord]   retry landed: ${retry}`);
    return retry.includes(needle);
  }
  return true;
}


// ── Channel scanning (regular chat channels) ──────────────────────────────────

export async function scanChannel(
  stagehand: Stagehand,
  target: ChannelTarget
): Promise<DiscordMessage[]> {
  const page = stagehand.context.activePage();
  if (!page) throw new Error("No active page");

  await navigateTo(page, target.url, "channel");

  const result = await stagehand.extract(
    `Extract the last ${config.scanLimit} visible chat messages. ` +
      "For each message capture: the message's unique ID attribute (look for data-id, id, or aria attributes), " +
      "the author's username (not display name or discriminator), " +
      "the full text content of the message body, " +
      "and the timestamp string shown on hover or in the message header. " +
      "Skip system messages, join notifications, and pinned-message banners.",
    MessagesSchema
  );

  const msgs = result.messages ?? [];
  console.log(`[discord] scanChannel extracted ${msgs.length} messages`);
  // Namespace IDs by channel URL so they can't collide across channels
  return msgs.map((m) => ({ ...m, id: `${target.url}#${m.id}`, channelUrl: target.url }));
}

// ── Forum/thread channel scanning ────────────────────────────────────────────
//
// Discord forum posts are React <div> cards, NOT <a href> links — there are no
// thread URLs in the DOM to read. The only reliable way to get a real thread
// URL is to CLICK a card and read the URL Discord navigates to:
//   forum:  /channels/SERVER/FORUM_CHANNEL
//   thread: /channels/SERVER/FORUM_CHANNEL/threads/THREAD_ID

const FORUM_THREAD_LIMIT = 8;

interface ThreadCard {
  x: number;
  y: number;
  title: string;
}

// Find clickable forum post cards and their screen coordinates
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getThreadCards(page: any): Promise<ThreadCard[]> {
  const cards: ThreadCard[] = await page.evaluate(`
    (() => {
      // Forum post cards: try data-item-id first (Discord's list items),
      // then class-based fallbacks for the post card containers
      let els = Array.from(document.querySelectorAll('div[data-item-id]'));
      if (els.length === 0) els = Array.from(document.querySelectorAll('li[class*="card"]'));
      if (els.length === 0) els = Array.from(document.querySelectorAll('div[class*="card_"]'));
      if (els.length === 0) els = Array.from(document.querySelectorAll('div[role="button"][class*="container"]'));

      const out = [];
      const seenTitles = new Set();
      for (const el of els) {
        const r = el.getBoundingClientRect();
        // Must be visible, reasonably sized, and in the main content area
        // (right of the server bar + channel sidebar, ~310px)
        if (r.width < 200 || r.height < 40 || r.x < 310 || r.y < 0) continue;
        if (r.y + r.height > window.innerHeight) continue;
        const title = (
          el.querySelector('h3, h2, [class*="title"], [class*="Title"]')?.textContent ||
          el.textContent || ''
        ).trim().slice(0, 80);
        if (!title || seenTitles.has(title)) continue;
        seenTitles.add(title);
        out.push({
          x: Math.round(r.x + r.width / 2),
          y: Math.round(r.y + Math.min(30, r.height / 2)),
          title,
        });
      }
      return out;
    })()
  `);
  return cards;
}

// Scroll the forum's thread list down one step to reveal older threads
// (Discord virtualizes the list — older cards only render when scrolled to)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function scrollForumList(page: any): Promise<boolean> {
  return await page.evaluate(`
    (() => {
      let el = document.querySelector('div[data-item-id]')
        || document.querySelector('li[class*="card"]')
        || document.querySelector('div[class*="card_"]');
      // Walk up to the scrollable container
      while (el && el.scrollHeight <= el.clientHeight + 10) el = el.parentElement;
      if (!el) return false;
      const before = el.scrollTop;
      el.scrollTop += el.clientHeight * 0.8;
      return el.scrollTop > before;
    })()
  `);
}

const MAX_SCROLLS = 5; // how deep to dig for older threads per pass

export async function scanForumChannel(
  stagehand: Stagehand,
  target: ChannelTarget,
  repliedToIds: string[],
  repliedThreadUrls: string[] = []
): Promise<DiscordMessage[]> {
  const page = stagehand.context.activePage();
  if (!page) throw new Error("No active page");

  const arrived = await navigateTo(page, target.url, "forum channel");
  if (!arrived) {
    console.warn("[discord] Could not navigate to forum channel — skipping forum scan");
    return [];
  }

  const allMessages: DiscordMessage[] = [];
  const visitedThreadUrls = new Set<string>();
  const processedTitles = new Set<string>(); // cards handled this scan

  for (let i = 0; i < FORUM_THREAD_LIMIT; i++) {
    try {
      // Re-navigate to the forum so the card list is fresh (DOM rebuilds each time)
      if (i > 0) {
        const back = await navigateTo(page, target.url, "forum channel (back)");
        if (!back) break;
      }

      // Find the next unhandled card — scroll down to reveal older threads if
      // everything visible has already been processed
      let card: ThreadCard | null = null;
      for (let s = 0; s <= MAX_SCROLLS && !card; s++) {
        const cards = await getThreadCards(page);
        card = cards.find((c) => !processedTitles.has(c.title)) ?? null;
        if (!card && s < MAX_SCROLLS) {
          const scrolled = await scrollForumList(page);
          if (!scrolled) break; // reached the bottom of the list
          await page.waitForTimeout(1200);
        }
      }

      if (!card) {
        console.log("[discord] No more unhandled threads (including older ones) — stopping");
        break;
      }
      processedTitles.add(card.title);

      // CLICK the card — real mouse click, lets Discord do its own navigation
      console.log(`[discord] Clicking card ${i + 1}: "${card.title}" @ (${card.x},${card.y})`);
      await page.click(card.x, card.y);

      // Wait for the URL to become a thread URL: .../threads/THREAD_ID
      let threadUrl = "";
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const u = page.url();
        if (/\/threads\/\d+/.test(u)) {
          threadUrl = u;
          break;
        }
        await page.waitForTimeout(400);
      }

      if (!threadUrl) {
        console.warn(`[discord] Click did not open a thread (URL stayed: ${page.url()}) — skipping`);
        continue;
      }

      console.log(`[discord] ✓ Thread opened: ${threadUrl}`);

      if (visitedThreadUrls.has(threadUrl)) {
        console.log("[discord] Already visited this thread — skipping");
        continue;
      }
      visitedThreadUrls.add(threadUrl);

      // Never harvest from a thread we already replied in — replying twice
      // in the same thread looks like bot behavior
      if (repliedThreadUrls.includes(threadUrl)) {
        console.log("[discord] Already replied in this thread before — skipping");
        continue;
      }

      // Let the thread content render, then extract messages
      await page.waitForTimeout(2500);

      const result = await stagehand.extract(
        `Extract all visible messages in this Discord thread titled "${card.title}". ` +
          "For each message: the unique message ID (data-id or id attribute on the message element), " +
          "the author username, the full message text content, and the timestamp. " +
          "Skip system messages and pinned-message banners.",
        MessagesSchema
      );

      // Namespace IDs by thread URL — raw extracted IDs ("2265", "1") are not
      // unique across threads/channels and would collide
      const msgs = (result.messages ?? [])
        .map((m) => ({ ...m, id: `${threadUrl}#${m.id}`, channelUrl: threadUrl, threadTitle: card.title }))
        .filter((m) => !repliedToIds.includes(m.id));

      console.log(`[discord] Thread "${card.title}": ${result.messages?.length ?? 0} msgs, ${msgs.length} fresh`);
      allMessages.push(...msgs);
    } catch (err) {
      console.error(`[discord] Failed on card ${i + 1}:`, err);
    }
  }

  return allMessages;
}

// ── Reply action ──────────────────────────────────────────────────────────────
// Sends the reply as a regular message in the thread (proven working flow):
// navigate → AI-click the input box → type → Enter on the focused element.

export async function replyToMessage(
  stagehand: Stagehand,
  message: DiscordMessage,
  replyText: string
): Promise<boolean> {
  try {
    const page = stagehand.context.activePage();
    if (!page) throw new Error("No active page");

    const arrived = await navigateTo(page, message.channelUrl, "reply thread");
    if (!arrived) {
      console.error("[discord] Could not navigate to the reply thread");
      return false;
    }

    // Click the message input box (real click via stagehand — focuses the editor)
    console.log("[discord] Clicking message input box…");
    await stagehand.act("Click on the message text input box at the bottom of the chat to focus it");
    await page.waitForTimeout(500);

    console.log(`[discord] Typing reply (${replyText.length} chars)…`);
    await page.type(replyText, { delay: 35 });
    await page.waitForTimeout(400);

    // Send with Enter on the focused React textbox
    const sent: boolean = await page.evaluate(`
      (() => {
        const el = document.activeElement;
        if (!el) return false;
        el.dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', code: 'Enter', keyCode: 13, which: 13,
          bubbles: true, cancelable: true
        }));
        return true;
      })()
    `);

    if (!sent) {
      console.error("[discord] Enter key dispatch returned false — no active element");
      return false;
    }

    await page.waitForTimeout(1500);
    console.log("[discord] ✓ Message sent");
    return true;
  } catch (err) {
    console.error("[discord] replyToMessage failed:", err);
    return false;
  }
}

// ── Collect fresh messages across all channels ────────────────────────────────

export async function collectFreshMessages(stagehand: Stagehand): Promise<DiscordMessage[]> {
  const state = loadState();
  const allFresh: DiscordMessage[] = [];

  // Shuffle channel order each cycle so replies spread across all channels
  // instead of always favoring the first one in the env var
  const targets = [...config.discord.channelTargets].sort(() => Math.random() - 0.5);

  for (const target of targets) {
    try {
      let messages: DiscordMessage[] = await scanForumChannel(
        stagehand,
        target,
        state.repliedToIds,
        state.repliedThreadUrls
      );

      if (messages.length === 0) {
        console.log("[discord] Forum scan returned nothing — falling back to regular scan");
        const all = await scanChannel(stagehand, target);
        messages = all.filter((m) => !state.repliedToIds.includes(m.id));
      }

      console.log(`[discord] ${messages.length} fresh message(s) from ${target.channelId}`);
      allFresh.push(...messages);
    } catch (err) {
      console.error(`[discord] Failed to scan ${target.url}:`, err);
    }
  }

  return allFresh;
}
