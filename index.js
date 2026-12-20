
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const handled = new Set();

const CHANNEL_ID = "C0CTLBP4XC3";

// Railway 로그에서 확인한 실제 계정 ID
const AI_IDS = {
  claude: "U0CTRRHCTSA",
  chat: "U0CTN2DPZ6H"
};

// 가장 최근에 보내준 테스트 답변 링크
const REFERENCES = {
  pickleman: {
    thread_ts: "1797727771.614509",
    message_ts: "1797727871.657889"
  },
  muse: {
    thread_ts: "1797726473.403969",
    message_ts: "1797726514.406029"
  }
};

const RULES = `
토론 원칙:
1. 핵심만 최대 5개 항목으로 작성.
2. 장황한 서론과 같은 내용 반복 금지.
3. 독창적인 관점과 깊은 논리, 새로운 통찰 제시.
4. 근거와 추론을 구분하고 불확실성 명시.
5. 무조건 동의하거나 반박하지 말고 논리로 판단.
6. 깊이 있게 생각하되 쉬운 문장으로 전달.
`;

function identifySharedAccountReply(text) {
  const value = (text || "").trim();

  if (/^\[피클맨\]/i.test(value)) {
    return "pickleman";
  }

  if (/^\[뮤즈스\]/i.test(value)) {
    return "muse";
  }

  return null;
}

// 기준 메시지를 읽어 작성자와 서명 확인
async function getReferenceMessage(client, ref, expected, name) {
  const result = await client.conversations.replies({
    channel: CHANNEL_ID,
    ts: ref.thread_ts,
    limit: 100
  });

  const message = (result.messages || []).find(
    item => item.ts === ref.message_ts
  );

  if (!message || !message.user || !message.text) {
    throw new Error(`${name} 기준 메시지를 찾지 못했습니다.`);
  }

  const identity = identifySharedAccountReply(message.text);

  if (identity !== expected) {
    throw new Error(
      `${name} 서명 확인 실패. 실제 메시지 서명을 확인해 주세요.`
    );
  }

  console.log(`${name} ID: ${message.user}`);
  console.log(`${name} 서명 확인: ${identity}`);

  return message;
}

// AI 호출
async function sendMention(client, channel, threadTs, userId, prompt) {
  return client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text: `<@${userId}> ${prompt}`
  });
}

// AI 응답 수집
async function collectReplies(
  client,
  channel,
  threadTs,
  afterTs,
  timeout = 300,
  required = ["claude", "chat", "pickleman", "muse"]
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
          !message.user ||
          !message.text ||
          Number(message.ts) <= Number(afterTs)
        ) {
          continue;
        }

        let identity = null;

        if (message.user === AI_IDS.claude) {
          identity = "claude";
        } else if (message.user === AI_IDS.chat) {
          identity = "chat";
        } else {
          identity = identifySharedAccountReply(message.text);
        }

        if (!identity || !required.includes(identity)) {
          continue;
        }

        const previous = replies.get(identity) || "";

        if (!previous.includes(message.text)) {
          replies.set(
            identity,
            (previous + "\n" + message.text).trim()
          );

          console.log(
            `응답 수집: ${identity} / ${message.ts}`
          );
        }
      }

      cursor = page.response_metadata?.next_cursor;
    } while (cursor);

    if (required.every(key => replies.has(key))) {
      break;
    }

    await sleep(5000);
  }

  for (const key of required) {
    if (!replies.has(key)) {
      console.log(`응답 미수신: ${key}`);
    }
  }

  return replies;
}

// 결과 정리
function makeReport(replies, missing) {
  const order = [
    ["claude", "Claude"],
    ["chat", "ChatGPT"],
    ["pickleman", "🥒 피클맨"],
    ["muse", "🎨 뮤즈"]
  ];

  return order.map(([key, name]) => {
    const answer = replies.get(key) || missing;

    return `【${name}】\n${answer.slice(0, 1400)}`;
  }).join("\n\n");
}

// 토론 시작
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

    // 피클맨과 뮤즈의 실제 계정 및 서명 확인
    const [pickleMessage, museMessage] = await Promise.all([
      getReferenceMessage(
        client,
        REFERENCES.pickleman,
        "pickleman",
        "피클맨"
      ),
      getReferenceMessage(
        client,
        REFERENCES.muse,
        "muse",
        "뮤즈스"
      )
    ]);

    const picklemanId = pickleMessage.user;
    const museId = museMessage.user;

    if (picklemanId !== museId) {
      console.log("피클맨과 뮤즈는 서로 다른 Slack ID입니다.");
    } else {
      console.log("피클맨과 뮤즈는 동일 ID이며 서명으로 구분합니다.");
    }

    // 네 AI 계정 확인
    console.log("=== SUPER ANCHOR AI 계정 확인 ===");
    console.log("Claude:", AI_IDS.claude);
    console.log("ChatGPT:", AI_IDS.chat);
    console.log("피클맨:", picklemanId);
    console.log("뮤즈:", museId);

    if (
      AI_IDS.claude === AI_IDS.chat ||
      AI_IDS.claude === picklemanId ||
      AI_IDS.chat === picklemanId
    ) {
      throw new Error("Claude 또는 ChatGPT 계정 ID가 중복됩니다.");
    }

    // 1차 독립 분석
    const independentPrompt = `
1차 독립 분석입니다.

주제: ${prompt}

${RULES}

다른 AI의 의견을 추측하지 마세요.

다음 항목을 독립적으로 분석하세요.
1. 핵심 주장
2. 가장 강한 근거
3. 반대 가능성
4. 핵심 위험
5. 실행 제안

자신만의 관점으로 분석하세요.
`;

    // Claude, ChatGPT, 피클맨 호출
    // 뮤즈는 피클맨 호출에 자동 참여
    const firstStart = event.ts;

    for (const userId of [
      AI_IDS.claude,
      AI_IDS.chat,
      picklemanId
    ]) {
      await sendMention(
        client,
        event.channel,
        event.ts,
        userId,
        independentPrompt
      );

      await sleep(1500);
    }

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⏳ 1차 독립 분석 수집 중 (최대 5분)"
    });

    const first = await collectReplies(
      client,
      event.channel,
      event.ts,
      firstStart,
      300
    );

    const firstReport = makeReport(
      first,
      "1차 답변 미수신"
    );

    const firstPost = await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `📌 *1차 독립 분석*\n\n${firstReport}`
    });

    // 2차 상호 검토
    const reviewPrompt = `
2차 상호 검토입니다.

주제: ${prompt}

다른 AI들의 1차 독립 분석:
${firstReport}

${RULES}

다음 네 가지를 검토하세요.

1. 가장 타당한 주장
2. 논리적 허점과 반례
3. 다른 AI들이 놓친 핵심
4. 기존 의견보다 개선된 자신의 결론

단순 반복과 무조건적인 동의는 금지합니다.
`;

    for (const userId of [
      AI_IDS.claude,
      AI_IDS.chat,
      picklemanId
    ]) {
      await sendMention(
        client,
        event.channel,
        event.ts,
        userId,
        reviewPrompt
      );

      await sleep(1500);
    }

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: "⏳ 2차 상호 검토 수집 중 (최대 5분)"
    });

    const second = await collectReplies(
      client,
      event.channel,
      event.ts,
      firstPost.ts,
      300
    );

    const secondReport = makeReport(
      second,
      "2차 검토 미수신"
    );

    const secondPost = await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text: `🧠 *2차 상호 검토*\n\n${secondReport}`
    });

    // 최종 결론은 ChatGPT가 작성
    const finalRequest = await sendMention(
      client,
      event.channel,
      event.ts,
      AI_IDS.chat,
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
      finalRequest.ts,
      180,
      ["chat"]
    );

    const finalText =
      finalReplies.get("chat") ||
      "최종 종합 답변 미수신. 1차와 2차 결과를 확인해 주세요.";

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
