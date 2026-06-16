import "dotenv/config";
import { config } from "./config.js";
import { ensureDailySchedule, shouldSendNow } from "./scheduler.js";
import {
  createAndInitStagehand,
  loginIfNeeded,
  collectFreshMessages,
  replyToMessage,
} from "./discord.js";
import { classifyMessages } from "./classifier.js";
import { generateReply } from "./generator.js";
import { recordReply } from "./state.js";

const TEST_MODE = process.env.TEST_MODE === "true";
const TEST_COUNT = Math.min(parseInt(process.env.TEST_COUNT ?? "3", 10), 5);

// ── Single reply cycle ────────────────────────────────────────────────────────

async function runCycle(forceRun = false): Promise<void> {
  if (!forceRun) {
    ensureDailySchedule();
    const { should, reason } = shouldSendNow();
    console.log(`[${new Date().toISOString()}] ${reason}`);
    if (!should) return;
  }

  console.log("[cycle] Launching browser…");
  const stagehand = await createAndInitStagehand();

  try {
    await loginIfNeeded(stagehand);

    // Collect fresh messages across all configured channels
    const messages = await collectFreshMessages(stagehand);
    console.log(`[cycle] ${messages.length} fresh message(s) found`);

    if (messages.length === 0) {
      console.log("[cycle] Nothing new to reply to — closing");
      return;
    }

    // Classify with Claude Haiku — find real technical problems
    const candidates = await classifyMessages(messages);
    console.log(`[cycle] ${candidates.length} technical problem(s) found by classifier`);

    if (candidates.length === 0) {
      console.log("[cycle] No qualifying messages — closing");
      return;
    }

    const best = candidates[0];
    const { result } = best;
    const targetMessage = best.message;

    console.log(
      `[cycle] Best candidate (${(result.confidence * 100).toFixed(0)}%): ` +
        `${targetMessage.author} — "${targetMessage.content.slice(0, 80)}"`
    );
    if (targetMessage.threadTitle) {
      console.log(`[cycle]   in thread: "${targetMessage.threadTitle}"`);
    }
    console.log(`[cycle] Problem: ${result.problemSummary}`);

    // Generate the reply with Claude Sonnet
    const replyText = await generateReply(targetMessage, result);
    console.log(`[cycle] Reply: "${replyText}"`);

    const sent = await replyToMessage(stagehand, targetMessage, replyText);

    if (sent) {
      recordReply(targetMessage.id, targetMessage.channelUrl);
      console.log(`[cycle] ✓ Replied to ${targetMessage.author}`);
    } else {
      console.warn("[cycle] Reply action failed — will retry next cycle");
    }
  } catch (err) {
    console.error("[cycle] Unexpected error:", err);
  } finally {
    await stagehand.close();
  }
}

// ── Test mode — bypass scheduler, fire N replies immediately ─────────────────

async function runTestMode(): Promise<void> {
  console.log(`\n[TEST MODE] Firing ${TEST_COUNT} replies immediately, no scheduler.\n`);

  for (let i = 1; i <= TEST_COUNT; i++) {
    console.log(`\n── Test reply ${i}/${TEST_COUNT} ──`);
    await runCycle(true);

    if (i < TEST_COUNT) {
      // Brief pause between test replies (5 seconds)
      console.log("[test] Waiting 5s before next reply…");
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  console.log(`\n[TEST MODE] Done — sent up to ${TEST_COUNT} replies. Check Discord!`);
  process.exit(0);
}

// ── Daemon loop ───────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  console.log("╔══════════════════════════════════════════════╗");
  console.log("║   Discord Reply Bot — powered by Stagehand   ║");
  console.log("╚══════════════════════════════════════════════╝");
  console.log(
    `Monitoring ${config.discord.channelTargets.length} channel(s): ` +
      config.discord.channelTargets.map((t) => t.channelId).join(", ")
  );
  console.log(`Browser: ${config.browserbase.enabled ? "Browserbase cloud" : "local Chrome"}`);

  if (TEST_MODE) {
    await runTestMode();
    return;
  }

  console.log(
    `Targeting ${config.schedule.minPerDay}–${config.schedule.maxPerDay} replies/day ` +
      `(Mon–Fri, ${config.schedule.startHour}:00–${config.schedule.endHour}:00)`
  );
  console.log(`Check interval: every ${config.checkIntervalMs / 60_000} minutes\n`);

  // Ensure today's schedule is generated before the first tick
  ensureDailySchedule();

  // Run immediately, then poll on interval
  await runCycle();
  setInterval(() => {
    runCycle().catch((err) => console.error("[main] Cycle error:", err));
  }, config.checkIntervalMs);
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
