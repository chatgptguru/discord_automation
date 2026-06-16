import { readFileSync, writeFileSync, existsSync } from "fs";
import { join } from "path";
import type { DailyState } from "./types.js";

const STATE_FILE = join(process.cwd(), "state.json");

export function todayString(): string {
  return new Date().toISOString().slice(0, 10);
}

export function loadState(): DailyState {
  const today = todayString();

  if (existsSync(STATE_FILE)) {
    const raw = JSON.parse(readFileSync(STATE_FILE, "utf-8")) as DailyState;
    if (raw.date === today) {
      // Migrate older state files that predate repliedThreadUrls
      if (!raw.repliedThreadUrls) raw.repliedThreadUrls = [];
      return raw;
    }
    // New day — reset counters/schedule but KEEP reply history so we never
    // reply twice to the same message or thread, even across days.
    return {
      date: today,
      targetMessages: 0,
      scheduledTimes: [],
      messagesSent: 0,
      lastSentAt: null,
      repliedToIds: (raw.repliedToIds ?? []).slice(-500),
      repliedThreadUrls: (raw.repliedThreadUrls ?? []).slice(-500),
    };
  }

  return {
    date: today,
    targetMessages: 0,    // set by scheduler on first run of the day
    scheduledTimes: [],   // set by scheduler on first run of the day
    messagesSent: 0,
    lastSentAt: null,
    repliedToIds: [],
    repliedThreadUrls: [],
  };
}

export function saveState(state: DailyState): void {
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), "utf-8");
}

export function recordReply(messageId: string, threadUrl?: string): void {
  const state = loadState();
  state.messagesSent += 1;
  state.lastSentAt = new Date().toISOString();
  if (!state.repliedToIds.includes(messageId)) {
    state.repliedToIds.push(messageId);
  }
  if (threadUrl && !state.repliedThreadUrls.includes(threadUrl)) {
    state.repliedThreadUrls.push(threadUrl);
  }
  saveState(state);
}
