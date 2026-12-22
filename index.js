
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const CHANNEL_ID = "C0CTLBP4XC3";

// Claude ID는 Claude Railway auth.test 로그 기준
const AI = {
  claude: {
    id: "U0CUR4FQACQ",
    name: "Claude sir",
  },
  chat: {
    id: "U0CTN2DPZ6H",
    name: "Chat sir",
  },
  pickleman: {
    id: "U0CTLAABP35",
    name: "피클맨",
  },
  muse: {
    id: "U0CTLAABP35",
    name: "뮤즈스",
  },
};

const WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 3000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const handled = new Set();

function cleanTopic(text = "") {
  return text.replace(/<@[A-Z0-9]+>/g, "").trim();
}

function identify(message) {
  const text = (message.text || "").trimStart();

  if (message.user === AI.claude.id) return "claude";
  if (message.user === AI.chat.id) return "chat";

  if (message.user === AI.pickleman.id) {
    if (/^\[피클맨\]/i.test(text)) return "pickleman";
    if (/^\[뮤즈스\]/i.test(text)) return "muse";
  }

  return null;
}

async function post(client, channel, threadTs, text) {
  return client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text,
  });
}

async function getThread(client, channel, rootTs) {
  const messages = [];
  let cursor;

  do {
    const response = await client.conversations.replies({
      channel,
      ts: rootTs,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });

    messages.push(...(response.messages || []));
    cursor = response.response_metadata?.next_cursor;
  } while (cursor);

  return messages;
}

function cleanAnswer(text = "") {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .trim();
}

async function collectAll({
  client,
  channel,
  rootTs,
  sentAt,
  expected,
  label,
}) {
  const results = new Map();
  const deadline = Date.now() + WAIT_MS;

  console.log(`[수집 시작] ${label}: 최대 10분`);

  while (Date.now() < deadline) {
    try {
      const messages = await getThread(
        client,
        channel,
        rootTs
      );

      for (const message of messages) {
        if (!message.ts || !message.text) continue;

        const who = identify(message);

        if (!who || !expected.includes(who)) continue;
        if (results.has(who)) continue;

        if (
          Number(message.ts) <=
          Number(sentAt[who] || 0)
        ) {
          continue;
        }

        const answer = cleanAnswer(message.text);

        if (!answer) continue;

        results.set(who, {
          text: answer,
          ts: message.ts,
        });

        console.log(`[응답 확인] ${AI[who].name}`);
      }
    } catch (error) {
      console.error("[응답 수집 오류]", error.message);
    }

    if (expected.every(id => results.has(id))) {
      break;
    }

    await sleep(POLL_MS);
  }

  const missing = expected.filter(
    id => !results.has(id)
  );

  console.log(
    `[수집 종료] ${label}: ${results.size}/4명`
  );

  return { results, missing };
}

function makeReport(results, ids) {
  return ids.map(id => {
    const result = results.get(id);

    if (!result) {
      return `【${AI[id].name}】 응답 미수신`;
    }

    return `【${AI[id].name}】\n${result.text}`;
  }).join("\n\n");
}

function buildPrompt({
  id,
  topic,
  phase,
  firstReport,
}) {
  const roundContext = phase === 2
    ? `\n\n[1차 토론 결과]\n${firstReport}`
    : "";

  const instructions = {
    claude:
      phase === 1
        ? "거시경제와 시장 구조, 원인과 결과를 독립적으로 분석하라."
        : "1차 의견을 검토하고 동의·반대 근거와 새로운 논거를 제시하라.",

    chat:
      phase === 1
        ? "최신 사실과 수치, 데이터 신뢰성을 검증하고 독립 분석하라. 최신 정보는 실제 웹 검색과 출처 날짜를 확인하라."
        : "1차 의견의 사실과 수치를 검증하고 동의·반대 근거를 제시하라.",

    pickleman:
      phase === 1
        ? "독립적인 분석과 반대 시나리오, 위험 요인을 검토하라."
        : "1차 의견을 검토하고 동의·반대 판단과 새로운 근거를 제시하라. [피클맨]으로 시작하라.",

    muse:
      phase === 1
        ? "독립적인 관점에서 분석하고 다른 시나리오와 위험을 검토하라."
        : "1차 의견을 검토하고 독립적인 판단과 새로운 근거를 제시하라. [뮤즈스]로 시작하라.",
  };

  return `주제: ${topic}
${roundContext}

${instructions[id]}

다른 AI의 문장을 복사하지 마라.
핵심 결론과 근거를 명확하게 제시하라.
최대 3줄로 답하라.`;
}

// 네 AI를 한꺼번에 호출
async function callAll({
  client,
  channel,
  rootTs,
  topic,
  phase,
  firstReport = "",
}) {
  const sentAt = {};

  const calls = [
    {
      id: "claude",
      text: `<@${AI.claude.id}>\n${buildPrompt({
        id: "claude",
        topic,
        phase,
        firstReport,
      })}`,
    },
    {
      id: "chat",
      text: `<@${AI.chat.id}>\n${buildPrompt({
        id: "chat",
        topic,
        phase,
        firstReport,
      })}`,
    },
    {
      id: "pickleman",
      text: `<@${AI.pickleman.id}>\n${buildPrompt({
        id: "pickleman",
        topic,
        phase,
        firstReport,
      })}`,
    },
    {
      id: "muse",
      text: `<@${AI.pickleman.id}> @Muse\n${buildPrompt({
        id: "muse",
        topic,
        phase,
        firstReport,
      })}`,
    },
  ];

  console.log(`[동시 호출] ${phase}차 토론 시작`);

  // 네 호출을 동시에 전송
  const sent = await Promise.all(
    calls.map(async call => {
      const response = await post(
        client,
        channel,
        rootTs,
        call.text
      );

      return {
        id: call.id,
        ts: response.ts,
      };
    })
  );

  for (const item of sent) {
    sentAt[item.id] = item.ts;
  }

  // 네 AI의 응답을 동시에 수집
  return collectAll({
    client,
    channel,
    rootTs,
    sentAt,
    expected: [
      "claude",
      "chat",
      "pickleman",
      "muse",
    ],
    label: `${phase}차 토론`,
  });
}

async function makeFinal({
  client,
  channel,
  rootTs,
  topic,
  firstReport,
  secondReport,
}) {
  const prompt = `너는 토론의 최종 결론 작성자다.

주제: ${topic}

[1차 독립 의견]
${firstReport}

[2차 상호 검토]
${secondReport}

네 AI의 의견을 종합해 최종 판단을 내려라.

- 가장 근거가 강한 의견을 중심으로 판단하라.
- 의견이 갈리는 쟁점과 위험을 밝혀라.
- 근거 없는 추측은 금지한다.
- 최대 5줄로 작성하라.`;

  const response = await post(
    client,
    channel,
    rootTs,
    `<@${AI.chat.id}>\n${prompt}`
  );

  const result = await collectAll({
    client,
    channel,
    rootTs,
    sentAt: { chat: response.ts },
    expected: ["chat"],
    label: "최종 결론",
  });

  return result.results.get("chat") || null;
}

async function runDebate({
  client,
  channel,
  rootTs,
  topic,
}) {
  // 1차: 네 AI 동시 호출
  const first = await callAll({
    client,
    channel,
    rootTs,
    topic,
    phase: 1,
  });

  if (first.missing.length > 0) {
    await post(
      client,
      channel,
      rootTs,
      `⚠️ 1차 응답 누락으로 토론을 중단합니다.\n미응답: ${first.missing.map(id => AI[id].name).join(", ")}`
    );
    return;
  }

  const firstReport = makeReport(
    first.results,
    ["claude", "chat", "pickleman", "muse"]
  );

  // 2차: 네 AI 동시 호출
  const second = await callAll({
    client,
    channel,
    rootTs,
    topic,
    phase: 2,
    firstReport,
  });

  if (second.missing.length > 0) {
    await post(
      client,
      channel,
      rootTs,
      `⚠️ 2차 응답 누락으로 최종 결론을 보류합니다.\n미응답: ${second.missing.map(id => AI[id].name).join(", ")}`
    );
    return;
  }

  const secondReport = makeReport(
    second.results,
    ["claude", "chat", "pickleman", "muse"]
  );

  // 모든 응답 완료 후 최종 결론
  const final = await makeFinal({
    client,
    channel,
    rootTs,
    topic,
    firstReport,
    secondReport,
  });

  if (!final) {
    await post(
      client,
      channel,
      rootTs,
      "⚠️ 최종 결론을 받지 못했습니다. Chat sir 응답을 확인해 주세요."
    );
    return;
  }

  await post(
    client,
    channel,
    rootTs,
    `⚓ SUPER ANCHOR 최종 결론\n${final.text}`
  );
}

app.event("app_mention", async ({ event, client, logger }) => {
  if (event.channel !== CHANNEL_ID) return;
  if (handled.has(event.ts)) return;

  handled.add(event.ts);

  try {
    const topic = cleanTopic(event.text);

    if (!topic) {
      await post(
        client,
        event.channel,
        event.ts,
        "분석 주제를 입력해 주세요."
      );
      return;
    }

    console.log("[토론 시작]", topic);

    await runDebate({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
    });

  } catch (error) {
    logger.error(error);
    console.error("[SUPER ANCHOR 오류]", error);

    try {
      await post(
        client,
        event.channel,
        event.ts,
        "⚠️ 실행 오류가 발생했습니다. Railway 로그를 확인해 주세요."
      );
    } catch (postError) {
      console.error(
        "[오류 메시지 전송 실패]",
        postError.message
      );
    }
  }
});

(async () => {
  await app.start();
  console.log("⚓ SUPER ANCHOR running");
})();
