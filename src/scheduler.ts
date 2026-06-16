import { config } from "./config.js";
import { loadState, saveState } from "./state.js";

/**
 * Generate N send-times spread randomly across [startMin, endMin).
 * Each time is a wall-clock minute offset from midnight.
 * Enforces config.schedule.minGapMinutes between any two chosen times.
 */
function generateSendMinutes(count: number, startMin: number, endMin: number): number[] {
  const gap = config.schedule.minGapMinutes;
  const range = endMin - startMin;
  if (range <= 0) return [];

  const chosen: number[] = [];
  let attempts = 0;

  while (chosen.length < count && attempts < 10_000) {
    attempts++;
    const candidate = startMin + Math.floor(Math.random() * range);
    if (chosen.every((t) => Math.abs(t - candidate) >= gap)) {
      chosen.push(candidate);
    }
  }

  return chosen.sort((a, b) => a - b);
}

/**
 * Convert today's minute-offset array to ISO timestamp strings.
 */
function minutesToIso(minutes: number[]): string[] {
  return minutes.map((m) => {
    const d = new Date();
    d.setHours(Math.floor(m / 60), m % 60, 0, 0);
    return d.toISOString();
  });
}

/**
 * Ensure today's schedule exists in state — and top it up if the working
 * window was extended (e.g. SCHEDULE_END_HOUR raised mid-day) while the
 * daily quota is still unmet.
 */
export function ensureDailySchedule(): void {
  const state = loadState();
  const now = new Date();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  // Never schedule in the past: start from now (+2 min buffer) if the day already started
  const startMin = Math.max(config.schedule.startHour * 60, nowMin + 2);
  const endMin = config.schedule.endHour * 60;

  // Fresh plan for the day
  if (state.scheduledTimes.length === 0) {
    const count =
      config.schedule.minPerDay +
      Math.floor(
        Math.random() * (config.schedule.maxPerDay - config.schedule.minPerDay + 1)
      );

    state.targetMessages = count;
    state.scheduledTimes = minutesToIso(generateSendMinutes(count, startMin, endMin));
    saveState(state);

    console.log(
      `[scheduler] Today's plan: ${count} messages at`,
      state.scheduledTimes.map((t) => new Date(t).toLocaleTimeString()).join(", ")
    );
    return;
  }

  // Top-up: quota unmet, no future slots left, but still inside the window
  const remaining = state.targetMessages - state.messagesSent;
  const futureSlots = state.scheduledTimes.filter(
    (t) => new Date(t).getTime() > now.getTime()
  ).length;

  if (remaining > 0 && futureSlots === 0 && nowMin < endMin) {
    const extra = minutesToIso(generateSendMinutes(remaining, startMin, endMin));
    if (extra.length > 0) {
      state.scheduledTimes.push(...extra);
      saveState(state);
      console.log(
        `[scheduler] Window extended — added ${extra.length} slot(s):`,
        extra.map((t) => new Date(t).toLocaleTimeString()).join(", ")
      );
    }
  }
}

export interface ScheduleDecision {
  should: boolean;
  reason: string;
}

export function shouldSendNow(): ScheduleDecision {
  const now = new Date();

  // Weekend gate (0=Sun, 6=Sat; cast needed because getDay() returns number)
  const day = now.getDay() as 0 | 1 | 2 | 3 | 4 | 5 | 6;
  if (!(config.schedule.workingDays as readonly number[]).includes(day)) {
    return { should: false, reason: "Weekend — skipping" };
  }

  // Hour gate
  const hour = now.getHours();
  if (hour < config.schedule.startHour || hour >= config.schedule.endHour) {
    return { should: false, reason: "Outside working hours" };
  }

  const state = loadState();

  // Daily quota gate
  if (state.messagesSent >= state.targetMessages) {
    return {
      should: false,
      reason: `Daily quota met (${state.messagesSent}/${state.targetMessages})`,
    };
  }

  // Minimum gap gate
  if (state.lastSentAt) {
    const minsAgo = (now.getTime() - new Date(state.lastSentAt).getTime()) / 60_000;
    if (minsAgo < config.schedule.minGapMinutes) {
      return {
        should: false,
        reason: `Too soon — ${Math.round(minsAgo)}m since last reply (min ${config.schedule.minGapMinutes}m)`,
      };
    }
  }

  // Next unsent slot is at index messagesSent.
  // Slots missed by more than GRACE_MINUTES (bot was offline) are dropped so
  // the scheduler never stalls on a stale slot.
  const GRACE_MINUTES = 30;
  let dropped = false;
  while (state.messagesSent < state.scheduledTimes.length) {
    const slot = state.scheduledTimes[state.messagesSent];
    const ageMin = (now.getTime() - new Date(slot).getTime()) / 60_000;
    if (ageMin > GRACE_MINUTES) {
      state.scheduledTimes.splice(state.messagesSent, 1);
      console.log(
        `[scheduler] Dropped stale slot ${new Date(slot).toLocaleTimeString()} (missed by ${Math.round(ageMin)}m)`
      );
      dropped = true;
    } else {
      break;
    }
  }
  if (dropped) saveState(state);

  const nextTime = state.scheduledTimes[state.messagesSent];
  if (!nextTime) {
    return { should: false, reason: "No more scheduled times today" };
  }

  const diff = (now.getTime() - new Date(nextTime).getTime()) / 60_000;
  if (diff >= 0) {
    // Slot is due (and within grace, or it would have been dropped above)
    return {
      should: true,
      reason: `Scheduled slot hit (${new Date(nextTime).toLocaleTimeString()})`,
    };
  }

  return {
    should: false,
    reason: `Next slot at ${new Date(nextTime).toLocaleTimeString()} (in ${Math.round(-diff)}m)`,
  };
}
