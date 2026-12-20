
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

const RULES = `
토론 원칙:
1. 핵심만 최대 5개 항목으로 작성.
2. 장황한 서론과 같은 내용 반복 금지.
3. 독창적인 관점과 깊은 논리, 새로운 통찰 제시.
4. 근거와 추론을 구분하고 불확실성 명시.
5. 무조건 동의하거나 반박하지 말고 논리로 판단.
6. 어려운 표현보다 명확하고 쉬운 문장 사용.
`;

async function getAllUsers(client) {
  const users = [];
  let cursor;

  do {
    const page = await client.users.list({
      limit: 200,
      cursor
    });

    users.push(...(page.members || []));
    cursor = page.response_metadata?.next_cursor;
  } while (cursor);

  return users;
}

function normalize(value) {
  return (value || "")
    .toLowerCase()
    .replace(/[^a-z0-9가-힣]/g, "");
}

async function findBot(client, aliases, excludedIds = new Set()) {
  const users = await getAllUsers(client);

  const candidates = users.filter(user => {
    return user.is_bot &&
      !user.deleted &&
      !excludedIds.has(user.id);
  });

  const scored = candidates.map(user => {
    const labels = [
      user.name,
      user.real_name,
      user.profile?.display_name,
      user.profile?.real_name
    ].filter(Boolean).map(normalize);

    let score = 0;

    for (const alias of aliases) {
      const target = normalize(alias);

      if (labels.includes(target)) {
        score = Math.max(score, 100);
      } else if (labels.some(label => label.includes(target))) {
        score = Math.max(score, 50);
      }
    }

    return { user, score };
  }).filter(item => item.score > 0);

  scored.sort((a, b) => b.score - a.score);

  return scored[0]?.user || null;
}

async function getReferencedUser(client, ref) {
  const result = await client.conversations.replies({
    channel: CHANNEL_ID,
    ts: ref.thread_ts,
    limit: 100
  });

  const message = (result.messages || []).find(
    item => item.ts === ref.message_ts
  );

  if (!message?.user) {
    throw new Error("피클맨 또는 Muse 계정을 확인할 수 없습니다.");
  }

  return { id: message.user };
}

async function sendMention(client, channel, threadTs, bot, prompt) {
  return client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text: `<@${bot.id}> ${prompt}`
  });
}

async function collectReplies(
  client,
  channel,
  threadTs,
  botIds,
  afterTs,
  timeout = 180
) {
  const replies = new Map();
  const end = Date.now() + timeout * 1000;

  while (Date.now() < end) {
    let cursor;

    do {
      const page = await client.conversations.replies({
        channel,
        ts: threadTs,
        limit: 100,
        cursor
      });

      for (const message of page.messages || []) {
        if (
          Number(message.ts) > Number(afterTs) &&
          message.user &&
          botIds.has(message.user) &&
          message.text
        ) {
          const previous = replies.get(message.user) || "";

          if (!previous.includes(message.text)) {
            replies.set(
              message.user,
              (previous + "\n" + message.text).trim()
            );
          }
        }
      }

      cursor = page.response_metadata?.next_cursor;
    } while (cursor);

    if ([...botIds].every(id => replies.has(id))) {
      break;
    }

    await sleep(5000);
  }

  return replies;
}

function makeReport(bots, replies, missing) {
  return bots.map(item => {
    const answer = replies.get(item.bot.id) || missing;

    return `【${item.name}】\n${answer.slice(0, 1400)}`;
  }).join("\n\n");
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
      text: `⚓ SUPER ANCHOR 토론 시작\n주제: ${prompt}`
    });

    // 피클맨과 Muse는 기존 메시지 작성자 ID로 확인
    const [pickleman, muse] = await Promise.all([
      getReferencedUser(client, REFERENCES.pickleman),
      getReferencedUser(client, REFERENCES.muse)
    ]);

    const usedIds = new Set([
      pickleman.id,
      muse.id
    ]);

    // 이미 확인한 계정은 제외하고 Claude와 ChatGPT 검색
    const claude = await findBot(
      client,
      ["claude sir", "claude"],
      usedIds
    );

    if (!claude) {
      throw new Error("Claude 계정을 찾지 못했습니다.");
    }

    usedIds.add(claude.id);

    const chat = await findBot(
      client,
      ["chat sir", "chatgpt", "openai"],
      usedIds
    );

    if (!chat) {
      throw new Error("ChatGPT 계정을 찾지 못했습니다.");
    }

    const bots = [
      { name: "Claude", bot: claude },
      { name: "ChatGPT", bot: chat },
      { name: "🥒 피클맨", bot: pickleman },
      { name: "🎨 뮤즈", bot: muse }
    ];

    // 계정 ID 확인 로그
    console.log("=== SUPER ANCHOR AI 계정 확인 ===");

    for (const item of bots) {
      console.log(`${item.name}: ${item.bot.id}`);
    }

    const botIds = new Set(bots.map(item => item.bot.id));

    if (botIds.size !== 4) {
      const details = bots.map(
        item => `${item.name}=${item.bot.id}`
      ).join(" / ");

      throw new Error(`AI 계정 ID 중복: ${details}`);
    }

    // 1차: 독립 분석
    const independentPrompt = `
1차 독립 분석입니다.
주제: ${prompt}

${RULES}

다른 AI의 의견을 추측하지 마세요.
자신만의 관점에서 다음을 제시하세요.
- 핵심 주장
- 가장 강한 근거
- 반대 가능성
- 핵심 위험
- 실행 제안
`;

    // Claude, ChatGPT, 피클맨 호출
    // Muse는 피클맨 호출 후 자동 참여하는 기존 방식 유지
    for (const item of [bots[0], bots[1], bots[2]]) {
      await sendMention(
        client,
        event.channel,
        event.ts,
        item.bot,
        independentPrompt
      );

      await sleep(1000);
    }

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⏳ 1차 독립 분석 수집 중"
    });

    const first = await collectReplies(
      client,
      event.channel,
      event.ts,
      botIds,
      event.ts,
      180
    );

    const firstReport = makeReport(
      bots,
      first,
      "1차 답변 미수신"
    );

    const firstPost = await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `📌 *1차 독립 분석*\n\n${firstReport}`
    });

    // 2차: 상호 검토와 반론
    const reviewPrompt = `
2차 상호 검토입니다.

다른 AI들의 1차 분석:
${firstReport}

${RULES}

다음 순서로 답변하세요.
1. 가장 타당한 주장
2. 논리적 허점과 반례
3. 다른 AI들이 놓친 핵심
4. 개선된 자신의 최종 의견

단순 반복과 무조건적인 동의는 금지합니다.
`;

    for (const item of [bots[0], bots[1], bots[2]]) {
      await sendMention(
        client,
        event.channel,
        event.ts,
        item.bot,
        reviewPrompt
      );

      await sleep(1000);
    }

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⏳ 2차 상호 검토 수집 중"
    });

    const second = await collectReplies(
      client,
      event.channel,
      event.ts,
      botIds,
      firstPost.ts,
      180
    );

    const secondReport = makeReport(
      bots,
      second,
      "2차 검토 미수신"
    );

    const secondPost = await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `🧠 *2차 상호 검토*\n\n${secondReport}`
    });

    // 최종 결론: ChatGPT 종합
    const finalRequest = await sendMention(
      client,
      event.channel,
      event.ts,
      chat,
      `
당신은 최종 토론 편집자입니다.

주제: ${prompt}

1차 독립 분석:
${firstReport}

2차 상호 검토:
${secondReport}

${RULES}

다음 네 항목만 작성하세요.

① 공통적으로 확인된 사실
② 끝까지 남은 핵심 이견
③ 가장 설득력 있는 최종 결론
④ 실행 전략과 주요 위험

중복을 제거하고 최선의 판단을 제시하세요.
합의되지 않은 내용을 합의된 것처럼 쓰지 마세요.
출처가 확인되지 않은 주장은 별도로 표시하세요.
`
    );

    const finalReplies = await collectReplies(
      client,
      event.channel,
      event.ts,
      new Set([chat.id]),
      finalRequest.ts,
      120
    );

    const finalText =
      finalReplies.get(chat.id) ||
      "최종 종합 답변 미수신. 위 1·2차 결과를 확인해 주세요.";

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `⚓ *SUPER ANCHOR | 최종 결론*\n\n${finalText}`
    });

  } catch (error) {
    logger.error(error);

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `⚠️ 진행 오류: ${error.message}`
    });
  }
});

(async () => {
  await app.start();
  console.log("⚓ Super Anchor is running!");
})();
