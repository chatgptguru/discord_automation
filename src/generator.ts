import Anthropic from "@anthropic-ai/sdk";
import { config } from "./config.js";
import type { ClassificationResult, DiscordMessage } from "./types.js";

const client = new Anthropic({ apiKey: config.anthropic.apiKey });

// Vary opening style so messages don't sound templated
const STYLE_HINTS = [
  "Start directly with the helpful content (no greeting).",
  "Open with a short empathetic note, then get to the solution.",
  "Open by acknowledging what they tried before explaining the fix.",
  "Lead with the direct answer, then add a brief explanation.",
  "Start with 'So the issue here is…' or similar direct framing.",
];

export async function generateReply(
  message: DiscordMessage,
  classification: ClassificationResult
): Promise<string> {
  const styleHint = STYLE_HINTS[Math.floor(Math.random() * STYLE_HINTS.length)];

  const response = await client.messages.create({
    model: "claude-sonnet-4-6",
    max_tokens: 400,
    messages: [
      {
        role: "user",
        content: `You are a knowledgeable and friendly member of a Discord community who genuinely wants to help people solve technical problems.

${message.threadTitle ? `Forum thread title: "${message.threadTitle}"\n` : ""}Original message by ${message.author}:
"${message.content}"

What the problem is: ${classification.problemSummary}
What your reply should address: ${classification.replyContext}

Write a Discord reply following these rules:
- ${styleHint}
- 2–4 sentences maximum — concise and actionable
- Sound like a real human community member, not a bot or documentation writer
- If relevant, include one concrete next step or command the person can try
- Do NOT use bullet lists unless the problem genuinely requires multiple steps
- Do NOT say "Great question!" or similar filler phrases
- Do NOT sign off with your name or "Hope that helps!"

Output ONLY the reply text, nothing else.`,
      },
    ],
  });

  const text =
    response.content[0].type === "text" ? response.content[0].text.trim() : "";

  return text;
}
