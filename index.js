
import bolt from "@slack/bolt";
import OpenAI from "openai";
import http from "node:http";

const { App, LogLevel } = bolt;
const required = ["SLACK_BOT_TOKEN", "SLACK_APP_TOKEN", "OPENAI_API_KEY"];
const missing = required.filter((k) => !process.env[k]);
if (missing.length) {
  console.error(`Missing environment variables: ${missing.join(", ")}`);
  process.exit(1);
}

const MODEL = process.env.OPENAI_MODEL || "gpt-4o-mini";
const SYSTEM = process.env.SYSTEM_PROMPT || "You are a helpful assistant in a Slack workspace. Be concise.";
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.INFO,
});

const SEARCH_RULES = `
You have an official web_search tool. For anything time-sensitive (latest news, stock prices, exchange rates, economic data, current events), you MUST call web_search before answering; never answer such questions from memory.
Summarize the key findings concisely and mention the source names. Only claim you searched if you actually used web_search. If you did not search or the search found nothing, say so plainly. Never invent URLs or figures.
Reply in the user's language.`;

async function ask(messages) {
  const res = await openai.responses.create({
    model: MODEL,
    instructions: SYSTEM + "\n" + SEARCH_RULES,
    input: messages,
    tools: [{ type: "web_search" }],
    tool_choice: "auto",
  });
  const text = (res.output_text || "").trim() || "(no response)";
  const searched = (res.output || []).some((o) => o.type === "web_search_call");

  // Collect real source URLs from the search citations.
  const sources = new Map();
  for (const item of res.output || []) {
    if (item.type !== "message") continue;
    for (const c of item.content || []) {
      for (const an of c.annotations || []) {
        if (an.type === "url_citation" && an.url) {
          const url = an.url.replace(/[?&]utm_[^&]+/g, "");
          if (!sources.has(url)) sources.set(url, an.title || url);
        }
      }
    }
  }
  let out = text.replace(/\s*\(\[[^\]]*\]\(https?:[^)]*\)\)/g, "");
  if (sources.size) {
    out += "\n\n*출처*\n" + [...sources].slice(0, 8)
      .map(([u, t]) => `• <${u}|${t.replace(/[<>|]/g, "")}>`).join("\n");
  } else if (searched) {
    out += "\n\n_(웹 검색을 수행했지만 인용 가능한 출처 URL은 없습니다.)_";
  }
  return out;
}

const stripMention = (t = "") => t.replace(/<@[A-Z0-9]+>/g, "").trim();

// Build conversation from the thread so replies keep context.
async function threadMessages(client, channel, threadTs, botUserId) {
  const r = await client.conversations.replies({ channel, ts: threadTs, limit: 20 });
  return (r.messages || []).map((m) => ({
    role: m.user === botUserId || m.bot_id ? "assistant" : "user",
    content: stripMention(m.text),
  })).filter((m) => m.content);
}

async function respond({ event, client, say, context }) {
  try {
    const threadTs = event.thread_ts || event.ts;
    const messages = event.thread_ts
      ? await threadMessages(client, event.channel, event.thread_ts, context.botUserId)
      : [{ role: "user", content: stripMention(event.text) }];
    if (!messages.length) return;
    await say({ text: await ask(messages), thread_ts: threadTs });
  } catch (err) {
    console.error("respond failed:", err);
    await say({ text: "Sorry, something went wrong.", thread_ts: event.thread_ts || event.ts });
  }
}

app.event("app_mention", respond);

// Direct messages
app.message(async (args) => {
  const { event } = args;
  if (event.channel_type !== "im" || event.subtype || event.bot_id) return;
  await respond(args);
});

// Minimal health endpoint (Railway PORT) so the service can be health-checked.
const port = process.env.PORT || 3000;
http.createServer((_, res) => { res.end("ok"); }).listen(port, "0.0.0.0");

await app.start();
console.log(`Slack bot running in Socket Mode (model: ${MODEL})`);
