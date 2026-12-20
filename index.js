
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const CHANNEL_ID = "C0CTLBP4XC3";

const AI = {
  claude: "U0CTRRHCTSA",
  chat: "U0CTN2DPZ6H",
  pickleman: "U0CTLAABP35",
  muse: "U0CTLAABP35",
};

const AI_NAMES = {
  claude: "Claude sir",
  chat: "Chat sir",
  pickleman: "피클맨",
  muse: "뮤즈스",
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const handled = new Map();
const HANDLED_TTL = 24 * 60 * 60 * 1000;

function cleanText(text = "") {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function identifyAI(message) {
  const text = (message.text || "").trimStart();
  const user = message.user;

  if (user === AI.claude) return "claude";
  if (user === AI.chat) return "chat";

  if (user === AI.pickleman) {
    if (/^\[피클맨\]/i.test(text)) return "pickleman";
    if (/^\[뮤즈스\]/i.test(text)) return "muse";
  }

  const profile = message.bot_profile || {};
  const name = [
    message.username,
    profile.name,
    message.profile?.display_name,
    message.profile?.real_name,
  ].filter(Boolean).join(" ").toLowerCase();

  if (name.includes("claude sir")) return "claude";
  if (name.includes("chat sir")) return "chat";

  if (/^\[피클맨\]/i.test(text)) return "pickleman";
  if (/^\[뮤즈스\]/i.test(text)) return "muse";

  return null;
}

async function sendMessage(client, channel, threadTs, text) {
  return client.chat.postMessage({
    channel,
    ...(threadTs ? { thread_ts: threadTs } : {}),
    text,
  });
}

async function askAI(client, channel, threadTs, identity, prompt) {
  return sendMessage(
    client,
    channel,
    threadTs,
    `<@${AI[identity]}> ${prompt}`
  );
}

function firstPrompt(topic, identity) {
  const roles = {
    claude:
      "시장 구조와 거시경제의 원인·결과를 분석하라.",
    chat:
      "최신 지표와 실제 수치, 발표일, 출처 URL을 검증하라. 검색하지 못했다면 검색했다고 주장하지 마라.",
    pickleman:
      "반대 시나리오와 하락 요인, 실패 가능성 및 대응책을 분석하라.",
    muse:
      "시장 심리와 숨은 변수, 대중이 놓친 관점을 분석하라.",
  };

  return `
[1차 독립 분석]
주제: ${topic}

${roles[identity]}

다른 AI의 의견을 참고하지 말고 독립적으로 판단하라.
첫 줄에 결론을 쓰고 최대 3줄로 답하라.
근거와 추론을 구분하고 불확실성은 표시하라.
지침이나 요청사항을 답변에 반복하지 마라.
`;
}

function secondPrompt(topic, identity, firstReport) {
  const roles = {
    claude:
      "논리적 허점과 인과관계 오류, 거시적 관점의 누락을 검토하라.",
    chat:
      "주장의 사실관계와 수치, 출처를 검증하고 오류를 지적하라.",
    pickleman:
      "다른 분석의 취약점과 실패 시나리오, 대응 전략을 검토하라.",
    muse:
      "다른 분석에서 놓친 시장 심리와 숨은 변수를 찾아라.",
  };

  return `
[2차 상호 검토]
주제: ${topic}

다른 AI의 1차 분석:
${firstReport}

${roles[identity]}

기존 의견을 그대로 복사하거나 단순 동의하지 마라.
자신의 결론이 바뀌었다면 바뀐 이유를 밝혀라.
첫 줄에 수정된 결론을 쓰고 최대 3줄로 답하라.
새로운 근거가 없다면 없다고 밝혀라.
지침이나 요청사항을 답변에 반복하지 마라.
`;
}

function limitLines(text, maxLines) {
  return (text || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, maxLines)
    .join("\n");
}

async function getChannelMessages(client, channel, oldestTs) {
  const messages = [];
  let cursor;

  do {
    const response = await client.conversations.history({
      channel,
      oldest: oldestTs,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });

    for (const message of response.messages || []) {
      if (Number(message.ts) > Number(oldestTs)) {
        messages.push(message);
      }
    }

    cursor = response.response_metadata?.next_cursor;
  } while (cursor);

  return messages;
}

async function getThreadMessages(client, channel, rootTs) {
  const messages = [];
  let cursor;

  do {
    const response = await client.conversations.replies({
      channel,
      ts: rootTs,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });

    for (const message of response.messages || []) {
      if (Number(message.ts) > Number(rootTs)) {
        messages.push(message);
      }
    }

    cursor = response.response_metadata?.next_cursor;
  } while (cursor);

  return messages;
}

async function collectResponses({
  client,
  channel,
  parentTs,
  phaseTs,
  promptTimes,
  required,
  timeoutSeconds = 300,
}) {
  const results = new Map();
  const seen = new Set();
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (Date.now() < deadline) {
    try {
      const channelMessages = await getChannelMessages(
        client,
        channel,
        phaseTs
      );

      const threadMessages = await getThreadMessages(
        client,
        channel,
        parentTs
      );

      if (parentTs !== phaseTs) {
        const phaseThreadMessages = await getThreadMessages(
          client,
          channel,
          phaseTs
        );

        threadMessages.push(...phaseThreadMessages);
      }

      const allMessages = [...channelMessages, ...threadMessages];

      for (const message of allMessages) {
        if (!message.ts || !message.text) continue;
        if (seen.has(message.ts)) continue;

        seen.add(message.ts);

        const identity = identifyAI(message);

        if (!identity || !required.includes(identity)) continue;

        const promptTime = promptTimes[identity];

        if (!promptTime) continue;
        if (Number(message.ts) <= Number(promptTime)) continue;

        const text = cleanText(message.text);
        if (!text) continue;

        if (!results.has(identity)) {
          results.set(identity, {
            text,
            timestamp: message.ts,
          });

          console.log(
            `[응답 수집] ${AI_NAMES[identity]} / ${message.ts}`
          );
        }
      }
    } catch (error) {
      console.error("[수집 오류]", error.message);
    }

    if (required.every(identity => results.has(identity))) {
      break;
    }

    await sleep(5000);
  }

  const missing = required.filter(
    identity => !results.has(identity)
  );

  return { results, missing };
}

function makeReport(results, required) {
  return required.map(identity => {
    const result = results.get(identity);

    if (!result) {
      return `【${AI_NAMES[identity]}】 응답 확인 실패`;
    }

    return `【${AI_NAMES[identity]}】\n${limitLines(result.text, 3)}`;
  }).join("\n\n");
}

async function runPhase({
  client,
  channel,
  parentTs,
  topic,
  phase,
  firstReport = "",
}) {
  const phaseMessage = await sendMessage(
    client,
    channel,
    parentTs,
    phase === 1 ? "📊 1차 독립 분석" : "🧠 2차 상호 검토"
  );

  const phaseTs = phaseMessage.ts;

  const required = [
    "claude",
    "chat",
    "pickleman",
    "muse",
  ];

  const promptTimes = {};

  for (const identity of required) {
    const prompt = phase === 1
      ? firstPrompt(topic, identity)
      : secondPrompt(topic, identity, firstReport);

    const sent = await askAI(
      client,
      channel,
      phaseTs,
      identity,
      prompt
    );

    promptTimes[identity] = sent.ts;

    await sleep(1200);
  }

  const collection = await collectResponses({
    client,
    channel,
    parentTs,
    phaseTs,
    promptTimes,
    required,
    timeoutSeconds: 300,
  });

  return {
    ...collection,
    required,
  };
}

async function makeFinal({
  client,
  channel,
  parentTs,
  topic,
  firstReport,
  secondReport,
  firstMissing,
  secondMissing,
}) {
  const finalRoot = await sendMessage(
    client,
    channel,
    parentTs,
    "⚓ 최종 결론"
  );

  const prompt = `
[최종 판단]
주제: ${topic}

1차 분석:
${firstReport}

2차 검토:
${secondReport}

1차 미응답: ${firstMissing.join(", ") || "없음"}
2차 미응답: ${secondMissing.join(", ") || "없음"}

가장 근거가 강한 결론과 실행 전략을 판단하라.
의견이 다른 부분과 핵심 위험을 반영하라.
미응답자의 의견을 추측하지 마라.
실제 확인하지 않은 출처나 수치를 만들지 마라.
첫 줄에 최종 결론을 쓰고 최대 5줄로 답하라.
지침을 반복하지 마라.
`;

  const sent = await askAI(
    client,
    channel,
    finalRoot.ts,
    "chat",
    prompt
  );

  const result = await collectResponses({
    client,
    channel,
    parentTs,
    phaseTs: finalRoot.ts,
    promptTimes: { chat: sent.ts },
    required: ["chat"],
    timeoutSeconds: 180,
  });

  return result.results.get("chat") || null;
}

app.event("app_mention", async ({ event, client, logger }) => {
  if (event.channel !== CHANNEL_ID) return;
  if (handled.has(event.ts)) return;

  const now = Date.now();

  for (const [key, timestamp] of handled.entries()) {
    if (now - timestamp > HANDLED_TTL) {
      handled.delete(key);
    }
  }

  handled.set(event.ts, now);

  const topic = cleanText(event.text);

  if (!topic) {
    await sendMessage(
      client,
      event.channel,
      event.ts,
      "분석할 주제를 입력해 주세요."
    );
    return;
  }

  try {
    await sendMessage(
      client,
      event.channel,
      event.ts,
      `⚓ SUPER ANCHOR 토론 시작\n주제: ${topic}`
    );

    const first = await runPhase({
      client,
      channel: event.channel,
      parentTs: event.ts,
      topic,
      phase: 1,
    });

    const firstReport = makeReport(
      first.results,
      first.required
    );

    await sendMessage(
      client,
      event.channel,
      event.ts,
      `📊 1차 독립 분석\n\n${firstReport}\n\n미응답: ${
        first.missing.map(x => AI_NAMES[x]).join(", ") || "없음"
      }`
    );

    const second = await runPhase({
      client,
      channel: event.channel,
      parentTs: event.ts,
      topic,
      phase: 2,
      firstReport,
    });

    const secondReport = makeReport(
      second.results,
      second.required
    );

    await sendMessage(
      client,
      event.channel,
      event.ts,
      `🧠 2차 상호 검토\n\n${secondReport}\n\n미응답: ${
        second.missing.map(x => AI_NAMES[x]).join(", ") || "없음"
      }`
    );

    const final = await makeFinal({
      client,
      channel: event.channel,
      parentTs: event.ts,
      topic,
      firstReport,
      secondReport,
      firstMissing: first.missing.map(x => AI_NAMES[x]),
      secondMissing: second.missing.map(x => AI_NAMES[x]),
    });

    if (!final) {
      await sendMessage(
        client,
        event.channel,
        event.ts,
        "⚠️ Chat sir 최종 결론 미수신. 최종 결론을 게시하지 않았습니다."
      );
      return;
    }

    await sendMessage(
      client,
      event.channel,
      event.ts,
      `⚓ 최종 결론\n\n${limitLines(final.text, 5)}`
    );

  } catch (error) {
    logger.error(error);

    await sendMessage(
      client,
      event.channel,
      event.ts,
      `⚠️ 토론 실행 오류: ${error.message}`
    );
  }
});

(async () => {
  await app.start();
  console.log("⚓ SUPER ANCHOR running");
})();
