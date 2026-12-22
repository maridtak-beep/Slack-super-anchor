
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

// =====================================
// 1. 기본 설정
// =====================================

const CHANNEL_ID = "C0CTLBP4XC3";

const AI = {
  claude: {
    id: process.env.CLAUDE_USER_ID || "U0CUR4FQACQ",
    name: "Claude",
    mention: "Claude",
  },

  chat: {
    id: process.env.CHAT_USER_ID || "U0CTN2DPZ6H",
    name: "Chat sir",
    mention: "Chat sir",
  },

  pickleman: {
    id: process.env.SHARED_AI_USER_ID || "U0CTLAABP35",
    name: "피클맨",
    prefix: "피클맨",
  },

  muse: {
    id: process.env.SHARED_AI_USER_ID || "U0CTLAABP35",
    name: "뮤즈스",
    prefix: "뮤즈스",
  },
};

const AI_IDS = [
  "claude",
  "chat",
  "pickleman",
  "muse",
];

const WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 3000;

const handled = new Set();
const running = new Set();

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

// =====================================
// 2. 주제 및 응답 구분
// =====================================

function cleanTopic(text = "") {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .trim();
}

function identify(message) {
  const text = (message.text || "").trimStart();

  if (message.user === AI.claude.id) {
    return "claude";
  }

  if (message.user === AI.chat.id) {
    return "chat";
  }

  if (message.user === AI.pickleman.id) {
    const match = text.match(
      /^\*{0,2}\s*\[(피클맨|뮤즈스)\]\s*\*{0,2}/
    );

    if (!match) return null;

    return match[1] === "피클맨"
      ? "pickleman"
      : "muse";
  }

  return null;
}

function cleanAnswer(text = "") {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .trim();
}

// =====================================
// 3. Slack 메시지 전송
// =====================================

async function sendMessage(
  client,
  channel,
  threadTs,
  text
) {
  return client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text,
  });
}

// =====================================
// 4. 스레드 전체 응답 가져오기
// =====================================

async function getThread(
  client,
  channel,
  rootTs
) {
  const messages = [];
  let cursor;

  do {
    const response =
      await client.conversations.replies({
        channel,
        ts: rootTs,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      });

    messages.push(...(response.messages || []));

    cursor =
      response.response_metadata?.next_cursor;

  } while (cursor);

  return messages;
}

// =====================================
// 5. AI별 전문 역할
// =====================================

const ROLE = {
  claude: {
    first:
      `수석 분석관 역할이다.
문제의 본질, 인과관계, 거시적 흐름,
구조적 변화와 장기 시나리오를 분석하라.`,

    second:
      `수석 분석관으로서 기존 분석의
인과관계와 논리적 가정을 검토하라.
가장 중요한 논리적 오류나 새로운
구조적 변수가 있을 때만 제시하라.`,
  },

  chat: {
    first:
      `팩트 검증관 역할이다.
최신 데이터, 수치, 출처와 날짜를 확인하고
사실과 추론을 구분하여 분석하라.
최신 정보는 실제 웹 검색으로 확인하라.`,

    second:
      `팩트 검증관 역할이다.
다른 AI가 제시한 주요 수치와 사실을 검증하라.
출처가 불분명하거나 잘못된 주장을 찾아내고
검증 가능한 내용만 추가하라.`,
  },

  pickleman: {
    first:
      `반대 심문관 역할이다.
다수 의견에 동조하지 말고
최악의 시나리오, 손실 가능성,
기존 판단이 틀릴 조건을 찾아라.
답변은 반드시 [피클맨]으로 시작하라.`,

    second:
      `반대 심문관 역할이다.
기존 의견의 가장 치명적인 허점을 공격하라.
실제로 판단을 뒤집을 수 있는 반론과
그 근거만 제시하라.
답변은 반드시 [피클맨]으로 시작하라.`,
  },

  muse: {
    first:
      `전략 및 대안 설계관 역할이다.
다른 AI가 놓칠 수 있는 변수,
새로운 기회, 대안과 실행 시나리오를 제시하라.
답변은 반드시 [뮤즈스]로 시작하라.`,

    second:
      `전략 및 대안 설계관 역할이다.
기존 의견에 없는 새로운 가능성이나
대응 전략을 제시하라.
기존 내용을 반복하지 마라.
답변은 반드시 [뮤즈스]로 시작하라.`,
  },
};

// =====================================
// 6. 1차 독립 분석 / 2차 교차 검증
// =====================================

function makePrompt({
  id,
  topic,
  phase,
  firstReport,
}) {
  const roleText =
    phase === 1
      ? ROLE[id].first
      : ROLE[id].second;

  const phaseInstruction =
    phase === 1
      ? `
[1차 독립 분석]

다른 AI의 의견을 보지 않은 상태에서
독립적으로 판단하라.

핵심 판단, 근거, 불확실성을 제시하라.
`
      : `
[2차 교차 검증]

아래는 1차에 제출된 네 AI의 의견이다.

${firstReport}

이미 제시된 내용은 다시 설명하지 마라.

다음 중 새로운 내용만 제시하라.
- 사실이나 수치 오류
- 중요한 논리적 허점
- 결정적인 반론
- 새로운 변수나 대안
- 기존 판단을 바꿔야 할 근거

새로운 쟁점이 없다면
"추가 쟁점 없음"이라고만 답하라.
`;

  return `
주제: ${topic}

${roleText}

${phaseInstruction}

공통 규칙:
1. 사실과 추론을 구분하라.
2. 근거 없는 주장을 하지 마라.
3. 기존 답변을 복사하지 마라.
4. 불필요한 서론과 결론을 쓰지 마라.
5. 최대 5개 핵심 항목으로 답하라.
`;
}

// =====================================
// 7. 네 AI 동시 호출
// =====================================

async function callAll({
  client,
  channel,
  rootTs,
  topic,
  phase,
  firstReport = "",
}) {
  console.log(`[ROUND ${phase}] 동시 호출 시작`);

  const sent = await Promise.all(
    AI_IDS.map(async id => {
      const ai = AI[id];

      let mention;

      if (id === "claude" || id === "chat") {
        mention = `<@${ai.id}>`;
      } else if (id === "pickleman") {
        mention = `<@${ai.id}>`;
      } else {
        mention = `<@${ai.id}> @Muse`;
      }

      const prompt = makePrompt({
        id,
        topic,
        phase,
        firstReport,
      });

      const response = await sendMessage(
        client,
        channel,
        rootTs,
        `${mention}\n${prompt}`
      );

      console.log(`[호출 전송] ${ai.name}`);

      return {
        id,
        ts: response.ts,
      };
    })
  );

  const sentAt = {};

  for (const item of sent) {
    sentAt[item.id] = item.ts;
  }

  return waitForAll({
    client,
    channel,
    rootTs,
    sentAt,
    expected: AI_IDS,
    label: `${phase}차`,
  });
}

// =====================================
// 8. 응답 수집
// =====================================

async function waitForAll({
  client,
  channel,
  rootTs,
  sentAt,
  expected,
  label,
}) {
  const results = new Map();
  const deadline = Date.now() + WAIT_MS;

  console.log(`[대기 시작] ${label}, 최대 10분`);

  while (Date.now() < deadline) {
    try {
      const messages = await getThread(
        client,
        channel,
        rootTs
      );

      for (const message of messages) {
        if (!message.ts || !message.text) continue;

        const id = identify(message);

        if (!id || !expected.includes(id)) continue;
        if (results.has(id)) continue;

        if (
          Number(message.ts) <=
          Number(sentAt[id] || 0)
        ) {
          continue;
        }

        const answer = cleanAnswer(message.text);

        if (!answer) continue;

        results.set(id, {
          text: answer,
          ts: message.ts,
        });

        console.log(`[응답 수신] ${AI[id].name}`);
      }

    } catch (error) {
      console.error(
        `[응답 수집 오류] ${label}`,
        error.message
      );
    }

    if (expected.every(id => results.has(id))) {
      console.log(`[완료] ${label} 전원 응답`);
      return {
        results,
        missing: [],
      };
    }

    await sleep(POLL_MS);
  }

  const missing = expected.filter(
    id => !results.has(id)
  );

  console.error(
    `[중단] ${label} 미응답:`,
    missing.map(id => AI[id].name)
  );

  return {
    results,
    missing,
  };
}

// =====================================
// 9. 내부 토론 자료 구성
// Slack에 중간 결과를 게시하지 않음
// =====================================

function makeInternalReport(results) {
  return AI_IDS.map(id => {
    const answer = results.get(id);

    return `
[${AI[id].name}]
${answer.text}
`;
  }).join("\n");
}

// =====================================
// 10. 최종 결론 작성
// =====================================

async function makeFinal({
  client,
  channel,
  rootTs,
  topic,
  firstReport,
  secondReport,
}) {
  const prompt = `
너는 4개 AI 토론의 최종 의장이다.

주제: ${topic}

[1차 독립 분석]
${firstReport}

[2차 교차 검증]
${secondReport}

최종 판단 원칙:

1. AI의 이름이나 다수결로 판단하지 마라.
2. 근거의 정확성과 논리적 타당성을 우선하라.
3. 사실이 틀린 주장은 배제하라.
4. 반론이 타당하면 기존 판단을 수정하라.
5. 의견이 일치하지 않으면 불일치를 명시하라.
6. 확인되지 않은 정보는 불확실하다고 밝혀라.

최종 출력 형식:

[최종 판단]
핵심 결론

[결정적 근거]
가장 중요한 근거만 제시

[핵심 위험]
판단이 틀릴 수 있는 조건

[실행 전략]
실행 가능한 대응 방안

[신뢰도]
높음 / 보통 / 낮음
그리고 그 이유

앞선 AI 의견을 다시 길게 복사하지 마라.
최종 판단만 간결하고 명확하게 작성하라.
`;

  const response = await sendMessage(
    client,
    channel,
    rootTs,
    `<@${AI.chat.id}>\n${prompt}`
  );

  const finalResult = await waitForAll({
    client,
    channel,
    rootTs,
    sentAt: {
      chat: response.ts,
    },
    expected: ["chat"],
    label: "최종 결론",
  });

  return finalResult.results.get("chat") || null;
}

// =====================================
// 11. 전체 토론 실행
// =====================================

async function runDebate({
  client,
  channel,
  rootTs,
  topic,
}) {
  // ROUND 1
  const first = await callAll({
    client,
    channel,
    rootTs,
    topic,
    phase: 1,
  });

  if (first.missing.length > 0) {
    console.error("[토론 종료] 1차 응답 누락");
    return;
  }

  const firstReport =
    makeInternalReport(first.results);

  // ROUND 2
  const second = await callAll({
    client,
    channel,
    rootTs,
    topic,
    phase: 2,
    firstReport,
  });

  if (second.missing.length > 0) {
    console.error("[토론 종료] 2차 응답 누락");
    return;
  }

  const secondReport =
    makeInternalReport(second.results);

  // FINAL
  const final = await makeFinal({
    client,
    channel,
    rootTs,
    topic,
    firstReport,
    secondReport,
  });

  if (!final) {
    console.error("[토론 종료] 최종 결론 미수신");
    return;
  }

  // 앵커는 최종 결론만 게시
  await sendMessage(
    client,
    channel,
    rootTs,
    `⚓ SUPER ANCHOR 최종 결론\n\n${final.text}`
  );

  console.log("[토론 완료] 최종 결론 게시 성공");
}

// =====================================
// 12. 토론 시작 이벤트
// =====================================

app.event("app_mention", async ({ event, client }) => {
  if (event.channel !== CHANNEL_ID) return;

  // 다른 봇이 호출한 메시지는 무시
  if (event.bot_id) return;

  if (!event.ts || handled.has(event.ts)) return;
  if (running.has(event.ts)) return;

  handled.add(event.ts);
  running.add(event.ts);

  try {
    const topic = cleanTopic(event.text);

    if (!topic) {
      console.log("[무시] 분석 주제 없음");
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
    console.error("[SUPER ANCHOR ERROR]", error);

  } finally {
    running.delete(event.ts);
  }
});

// =====================================
// 13. 서버 시작
// =====================================

(async () => {
  try {
    await app.start();

    const auth = await app.client.auth.test();

    console.log("================================");
    console.log("SUPER ANCHOR RUNNING");
    console.log("Anchor User:", auth.user_id);
    console.log("Channel:", CHANNEL_ID);
    console.log("Wait:", "10 minutes per round");
    console.log("AI:", AI_IDS.join(", "));
    console.log("================================");

  } catch (error) {
    console.error("[STARTUP ERROR]", error);
    process.exit(1);
  }
})();
