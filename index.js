
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const handled = new Set();

const CHANNEL_ID = "C0CTLBP4XC3";

const REFERENCES = {
  pickleman: {
    thread_ts: "1797673513.936989",
    message_ts: "1797674535.768339"
  },
  muse: {
    thread_ts: "1797680613.945249",
    message_ts: "1797680821.212779"
  }
};

async function findBot(client, names) {
  let cursor;

  do {
    const page = await client.users.list({ limit: 200, cursor });
    const members = page.members || [];

    const bot = members.find(user => {
      if (!user.is_bot || user.deleted) return false;

      const label = [
        user.name,
        user.real_name,
        user.profile?.display_name,
        user.profile?.real_name
      ].filter(Boolean).join(" ").toLowerCase();

      return names.some(name => label.includes(name));
    });

    if (bot) return bot;
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);

  return null;
}

async function getReferencedUser(client, reference) {
  const result = await client.conversations.replies({
    channel: CHANNEL_ID,
    ts: reference.thread_ts,
    limit: 100
  });

  const message = (result.messages || []).find(
    item => item.ts === reference.message_ts
  );

  if (!message || !message.user) {
    throw new Error("참조 메시지 작성자 ID를 찾을 수 없습니다.");
  }

  return { id: message.user };
}

async function collectReplies(client, channel, ts, ids, timeout = 180) {
  const replies = new Map();
  const end = Date.now() + timeout * 1000;

  while (Date.now() < end) {
    const result = await client.conversations.replies({
      channel,
      ts,
      limit: 100
    });

    for (const message of result.messages || []) {
      if (
        message.ts !== ts &&
        message.user &&
        ids.has(message.user) &&
        message.text
      ) {
        replies.set(message.user, message.text);
      }
    }

    if (replies.size >= ids.size) break;
    await sleep(5000);
  }

  return replies;
}

app.event("app_mention", async ({ event, client, logger }) => {
  if (handled.has(event.ts)) return;
  handled.add(event.ts);

  const prompt = (event.text || "")
    .replace(/<@[A-Z0-9]+>/g, "")
    .trim();

  if (!prompt) {
    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "분석할 주제를 입력해 주세요."
    });
    return;
  }

  try {
    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `⚓ 슈퍼 앵커가 토론을 시작합니다.\n주제: ${prompt}`
    });

    const [claude, chat, pickleman, muse] = await Promise.all([
      findBot(client, ["claude sir", "claude"]),
      findBot(client, ["chat sir", "chatgpt", "openai"]),
      getReferencedUser(client, REFERENCES.pickleman),
      getReferencedUser(client, REFERENCES.muse)
    ]);

    if (!claude || !chat) {
      throw new Error("Claude sir 또는 Chat sir 계정을 찾지 못했습니다.");
    }

    const bots = [
      { name: "Claude sir", bot: claude },
      { name: "Chat sir", bot: chat },
      { name: "피클맨", bot: pickleman },
      { name: "Muse", bot: muse }
    ];

    // 1차 독립 분석 요청
    for (const item of bots) {
      await client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text:
          `<@${item.bot.id}> 독립 분석 요청입니다.\n` +
          `주제: ${prompt}\n` +
          "근거, 출처 링크, 전망, 반대 논거와 위험요인을 포함해 주세요."
      });
      await sleep(1000);
    }

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⏳ 네 AI의 1차 분석을 기다립니다. 최대 3분간 수집합니다."
    });

    const ids = new Set(bots.map(item => item.bot.id));

    const first = await collectReplies(
      client, event.channel, event.ts, ids
    );

    const firstReport = bots.map(item =>
      `【${item.name}】\n${first.get(item.bot.id) || "답변 미수신"}`
    ).join("\n\n");

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `📚 *1차 독립 분석 결과*\n\n${firstReport}`
    });

    // 2차 상호 검토
    const reviewPrompt =
      `다른 AI들의 1차 분석입니다.\n\n${firstReport}\n\n` +
      "각 분석의 사실관계와 논리를 검토하고 동의점, 반박점, " +
      "누락된 위험을 구분해 2차 의견을 제시해 주세요.";

    for (const item of bots) {
      await client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: `<@${item.bot.id}> ${reviewPrompt}`
      });
      await sleep(1000);
    }

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⏳ 2차 상호 검토를 기다립니다."
    });

    const second = await collectReplies(
      client, event.channel, event.ts, ids
    );

    const secondReport = bots.map(item =>
      `【${item.name}】\n${second.get(item.bot.id) || "2차 답변 미수신"}`
    ).join("\n\n");

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text:
        `⚓ *슈퍼 앵커 최종 토론 보고서*\n\n` +
        `📌 주제: ${prompt}\n\n` +
        `*1차 독립 분석*\n${firstReport}\n\n` +
        `*2차 상호 검토*\n${secondReport}\n\n` +
        "※ 답변 미수신 여부와 출처 확인 여부를 구분해 판단하세요."
    });

  } catch (error) {
    logger.error(error);

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `⚠️ 오류가 발생했습니다: ${error.message}`
    });
  }
});

(async () => {
  await app.start();
  console.log("⚓ Super Anchor is running!");
})();
