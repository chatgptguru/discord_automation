export interface DiscordMessage {
  id: string;
  author: string;
  content: string;
  timestamp: string;
  channelUrl: string;       // URL of the thread/channel the message lives in
  threadTitle?: string;     // set when message is from a forum thread
}

export interface ChannelTarget {
  url: string;       // full discord.com/channels/... URL
  serverId: string;
  channelId: string;
}

export interface ClassificationResult {
  isTechnicalProblem: boolean;
  confidence: number;       // 0.0 – 1.0
  problemSummary: string;
  replyContext: string;     // what a helpful reply should address
}

export interface DailyState {
  date: string;                  // YYYY-MM-DD
  targetMessages: number;        // fixed random target for the day
  scheduledTimes: string[];      // ISO strings for each planned send time
  messagesSent: number;
  lastSentAt: string | null;
  repliedToIds: string[];        // message IDs already replied to
  repliedThreadUrls: string[];   // thread URLs already replied in (never reply twice per thread)
}
