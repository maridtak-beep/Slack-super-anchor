
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const handled = new Set();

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
      findBot(client, ["pickleman", "pickle man"]),
      findBot(client, ["muse", "뮤즈"])
    ]);

    const bots = [
      { name: "Claude sir", bot: claude },
      { name: "Chat sir", bot: chat },
      { name: "Pickleman", bot: pickleman },
      { name: "Muse", bot: muse }
    ].filter(item => item.bot);

    const missing = ["Claude sir", "Chat sir", "Pickleman", "Muse"]
      .filter(name => !bots.some(item => item.name === name));

    if (!claude || !chat || !pickleman) {
      await client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: `⚠️ 봇 계정을 찾지 못했습니다: ${missing.join(", ")}\nSlack 봇 표시 이름을 확인해 주세요.`
      });
      return;
    }

    // 1차 독립 분석 요청
    await Promise.all([
      client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: `<@${claude.id}> 다음 주제를 독립적으로 분석해 주세요.\n${prompt}\n근거, 출처 링크, 전망, 위험요인을 포함해 주세요.`
      }),
      client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: `<@${chat.id}> 다음 주제를 독립적으로 분석해 주세요.\n${prompt}\n근거, 출처 링크, 전망, 위험요인을 포함해 주세요.`
      }),
      client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: `<@${pickleman.id}> 다음 주제를 독립적으로 분석해 주세요.\n${prompt}\n근거, 출처 링크, 전망, 위험요인을 포함해 주세요.`
      })
    ]);

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⏳ 1차 독립 분석을 수집합니다. 최대 3분간 기다립니다."
    });

    const firstIds = new Set(
      [claude.id, chat.id, pickleman.id, muse?.id].filter(Boolean)
    );

    const first = await collectReplies(
      client, event.channel, event.ts, firstIds
    );

    const firstReport = bots.map(item =>
      `【${item.name}】\n${first.get(item.bot.id) || "답변 미수신"}`
    ).join("\n\n");

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `📚 *1차 분석 결과*\n\n${firstReport}`
    });

    // 2차 상호 검토
    const reviewPrompt =
      `다음은 같은 주제에 대한 다른 AI들의 분석입니다.\n\n` +
      `${firstReport}\n\n` +
      `각 분석의 사실관계, 논리, 누락된 위험을 검토하고 ` +
      `동의하는 점과 반박할 점을 구분해 재검토해 주세요.`;

    await Promise.all([
      client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: `<@${claude.id}> ${reviewPrompt}`
      }),
      client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: `<@${chat.id}> ${reviewPrompt}`
      }),
      client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: `<@${pickleman.id}> ${reviewPrompt}`
      })
    ]);

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⏳ 2차 상호 검토 답변을 수집합니다."
    });

    const second = await collectReplies(
      client, event.channel, event.ts, firstIds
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
        `※ 공통 결론과 이견을 구분해 판단하고, 출처와 확인되지 않은 내용은 별도로 검증해야 합니다.`
    });

  } catch (error) {
    logger.error(error);

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⚠️ 진행 중 오류가 발생했습니다. Railway Logs를 확인해 주세요."
    });
  }
});

(async () => {
  await app.start();
  console.log("⚓ Super Anchor is running!");
})();
