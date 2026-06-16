import "dotenv/config";
import type { ChannelTarget } from "./types.js";

function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) throw new Error(`Missing required env var: ${name}`);
  return val;
}

function parseChannelUrls(raw: string): ChannelTarget[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((url) => {
      // Expects: https://discord.com/channels/{serverId}/{channelId}
      const match = url.match(/channels\/(\d+)\/(\d+)/);
      if (!match) throw new Error(`Invalid Discord channel URL: ${url}`);
      return { url, serverId: match[1], channelId: match[2] };
    });
}

export const config = {
  discord: {
    email: process.env.DISCORD_EMAIL,
    password: process.env.DISCORD_PASSWORD,
    channelTargets: parseChannelUrls(requireEnv("DISCORD_CHANNEL_URLS")),
    // When set, the bot kills Chrome and relaunches it with remote debugging
    // so it connects to your existing logged-in profile.
    chromeUserDataDir: process.env.CHROME_USER_DATA_DIR,
    chromeProfile: process.env.CHROME_PROFILE ?? "Default",
    chromeDebugPort: parseInt(process.env.CHROME_DEBUG_PORT ?? "9222", 10),
  },

  anthropic: {
    apiKey: requireEnv("ANTHROPIC_API_KEY"),
  },

  browserbase: {
    apiKey: process.env.BROWSERBASE_API_KEY,
    projectId: process.env.BROWSERBASE_PROJECT_ID,
    enabled: !!(process.env.BROWSERBASE_API_KEY && process.env.BROWSERBASE_PROJECT_ID),
  },

  schedule: {
    minPerDay: parseInt(process.env.SCHEDULE_MIN_PER_DAY ?? "15", 10),
    maxPerDay: parseInt(process.env.SCHEDULE_MAX_PER_DAY ?? "25", 10),
    startHour: parseInt(process.env.SCHEDULE_START_HOUR ?? "9", 10),
    endHour: parseInt(process.env.SCHEDULE_END_HOUR ?? "18", 10),
    minGapMinutes: parseInt(process.env.SCHEDULE_MIN_GAP_MINUTES ?? "15", 10),
    workingDays: [1, 2, 3, 4, 5], // Mon=1 … Fri=5
  },

  // How many recent messages to scan per channel visit
  scanLimit: 25,

  // Minimum confidence score for the classifier to consider a message
  minConfidence: 0.72,

  // Check interval (ms) — how often the scheduler polls
  checkIntervalMs: 5 * 60 * 1000,
} as const;
