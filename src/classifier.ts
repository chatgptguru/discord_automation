import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import type { ClassificationResult, DiscordMessage } from "./types.js";

const client = new Anthropic({ apiKey: config.anthropic.apiKey });

interface RawClassification {
  index: number;
  isTechnicalProblem: boolean;
  confidence: number;
  problemSummary: string;
  replyContext: string;
}

/**
 * Classify a batch of messages in one LLM call.
 * Returns pairs of (message, result) for messages worth replying to.
 */
export async function classifyMessages(
  messages: DiscordMessage[]
): Promise<Array<{ message: DiscordMessage; result: ClassificationResult }>> {
  if (messages.length === 0) return [];

  const formatted = messages
    .map((m, i) => {
      const prefix = m.threadTitle ? `[${i}] [Thread: "${m.threadTitle}"] ${m.author}: ` : `[${i}] ${m.author}: `;
      return prefix + m.content;
    })
    .join("\n");

  const response = await client.messages.create({
    model: "claude-haiku-4-5-20251001",
    max_tokens: 1500,
    messages: [
      {
        role: "user",
        content: `You are screening Discord messages to find people who are genuinely struggling with a technical problem and would benefit from a helpful, knowledgeable community reply.

QUALIFY a message if it:
- Contains a specific technical error, bug, or configuration question
- Asks for help understanding how something works (code, tools, infrastructure, etc.)
- Shows genuine confusion or frustration about a technical topic
- Is a follow-up question or unanswered clarification request

DISQUALIFY a message if it:
- Is casual chit-chat, memes, or non-technical
- Is a poll, announcement, or mod message
- Already has an accepted answer in the same thread
- Is too vague to answer helpfully ("it doesn't work")
- Is asking about something you cannot help with (personal issues, politics, etc.)

Messages to evaluate:
${formatted}

Respond with ONLY a raw JSON array — no markdown, no backticks, no explanation. One object per message in the same order:
[
  {
    "index": 0,
    "isTechnicalProblem": true,
    "confidence": 0.85,
    "problemSummary": "one sentence describing the technical problem",
    "replyContext": "what a helpful reply should cover to actually solve or advance their issue"
  }
]`,
      },
    ],
  });

  const raw_text =
    response.content[0].type === "text" ? response.content[0].text.trim() : "[]";

  // Strip markdown fences if the model wrapped its response (```json ... ```)
  const text = raw_text.replace(/^```(?:json)?\s*/i, "").replace(/\s*```\s*$/, "").trim();

  let raw: RawClassification[];
  try {
    raw = JSON.parse(text) as RawClassification[];
  } catch {
    console.error("[classifier] Failed to parse JSON:", text.slice(0, 200));
    return [];
  }

  return raw
    .filter((r) => r.isTechnicalProblem && r.confidence >= config.minConfidence)
    .map((r) => ({
      message: messages[r.index],
      result: {
        isTechnicalProblem: r.isTechnicalProblem,
        confidence: r.confidence,
        problemSummary: r.problemSummary,
        replyContext: r.replyContext,
      },
    }))
    .sort((a, b) => b.result.confidence - a.result.confidence);
}
