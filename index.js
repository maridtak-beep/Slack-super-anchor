
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const CHANNEL_ID = "C0CTLBP4XC3";

const AI = {
  claude: {
    id: process.env.CLAUDE_USER_ID || "U0CUR4FQACQ",
    name: "Claude",
  },
  chat: {
    id: process.env.CHAT_USER_ID || "U0CTN2DPZ6H",
    name: "Chat sir",
  },
  pickleman: {
    id: process.env.SHARED_AI_USER_ID || "U0CTLAABP35",
    name: "피클맨",
  },
  muse: {
    id: process.env.SHARED_AI_USER_ID || "U0CTLAABP35",
    name: "뮤즈스",
  },
};

const AI_IDS = ["claude", "chat", "pickleman", "muse"];

const WAIT_MS = 10 * 60 * 1000;
const POLL_MS = 3000;

const handled = new Set();
const running = new Set();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// -------------------------------------
// 메시지 정리 및 AI 구분
// -------------------------------------

function cleanTopic(text = "") {
  return text.replace(/<@[A-Z0-9]+>/g, "").trim();
}

function identify(message) {
  const text = (message.text || "").trimStart();

  if (message.user === AI.claude.id) return "claude";
  if (message.user === AI.chat.id) return "chat";

  if (message.user === AI.pickleman.id) {
    const match = text.match(
      /^\*{0,2}\s*\[(피클맨|뮤즈스)\]\s*\*{0,2}/
    );

    if (!match) return null;

    return match[1] === "피클맨" ? "pickleman" : "muse";
  }

  return null;
}

function cleanAnswer(text = "") {
  return text.replace(/<@[A-Z0-9]+>/g, "").trim();
}

// -------------------------------------
// Slack 전송
// -------------------------------------

async function sendMessage(client, channel, threadTs, text) {
  return client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text,
  });
}

// -------------------------------------
// 스레드 응답 조회
// -------------------------------------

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

// -------------------------------------
// AI별 전문 역할
// -------------------------------------

const ROLE = {
  claude: {
    first: `너는 Claude다.
수석 분석관으로서 문제의 본질, 인과관계,
거시 흐름과 구조적 변화를 분석하라.`,
    second: `너는 Claude다.
수석 분석관으로서 기존 판단의 논리적 오류,
인과관계의 문제 또는 새로운 구조적 변수만 검토하라.`,
  },

  chat: {
    first: `너는 Chat sir다.
팩트 검증관으로서 최신 데이터, 수치, 출처와 날짜를 확인하라.
사실과 추론을 구분하라.
절대로 피클맨, 뮤즈스 등 다른 AI의 이름으로 답변하지 마라.
답변 첫머리에 다른 AI의 이름을 쓰지 마라.`,
    second: `너는 Chat sir다.
팩트 검증관으로서 1차 의견의 핵심 사실과 수치를 검증하라.
오류가 확인될 때만 수정 의견을 제시하라.
절대로 다른 AI의 이름으로 답변하지 마라.`,
  },

  pickleman: {
    first: `너는 피클맨이다.
반대 심문관 역할이다.
최악의 시나리오, 손실 가능성,
기존 판단이 틀릴 조건을 찾아라.
답변은 반드시 [피클맨]으로 시작하라.`,
    second: `너는 피클맨이다.
기존 의견에서 실제 판단을 뒤집을 만한
치명적인 허점이나 반론만 제시하라.
반론이 없으면 추가 쟁점 없다고 답하라.
답변은 반드시 [피클맨]으로 시작하라.`,
  },

  muse: {
    first: `너는 뮤즈스다.
전략 및 대안 설계관 역할이다.
새로운 변수, 기회, 대안과 실행 전략을 제시하라.
답변은 반드시 [뮤즈스]로 시작하라.`,
    second: `너는 뮤즈스다.
기존 의견에 없는 새로운 가능성이나
실행 가능한 대안만 제시하라.
반복하지 말고 새로운 내용이 없으면
추가 쟁점 없다고 답하라.
답변은 반드시 [뮤즈스]로 시작하라.`,
  },
};

// -------------------------------------
// 1차 / 2차 프롬프트
// -------------------------------------

function makePrompt({ id, topic, phase }) {
  const role = ROLE[id][phase === 1 ? "first" : "second"];

  const instruction = phase === 1
    ? `
[1차 독립 분석]

다른 AI의 의견에 영향을 받지 말고 독립적으로 판단하라.
핵심 판단과 결정적 근거만 제시하라.
`
    : `
[2차 교차 검증]

스레드에 있는 1차 의견을 확인하라.

1차 내용을 다시 설명하거나 복사하지 마라.
다른 AI의 의견을 무조건 반박하지 마라.

아래 내용 중 실제로 새로운 가치가 있는 것만 답하라.
- 사실이나 수치 오류
- 결정적인 논리적 허점
- 판단을 바꿀 새로운 변수
- 실질적인 대안

새로운 쟁점이 없으면 추가 쟁점 없다고 답하라.
`;

  return `
주제: ${topic}

${role}

${instruction}

[출력 규칙]
1. 핵심만 작성하라.
2. 최대 3개 항목.
3. 전체 답변은 500자 이내.
4. 불필요한 서론과 맺음말 금지.
5. 이미 나온 내용을 반복하지 마라.
6. 사실과 추론을 구분하라.
`;
}

// -------------------------------------
// 네 AI 동시 호출
// -------------------------------------

async function callAll({
  client,
  channel,
  rootTs,
  topic,
  phase,
}) {
  console.log(`[${phase}차] 네 AI 동시 호출`);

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

// -------------------------------------
// 응답 수집: 전원 응답 필수
// -------------------------------------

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
      const messages = await getThread(client, channel, rootTs);

      for (const message of messages) {
        if (!message.ts || !message.text) continue;

        const id = identify(message);

        if (!id || !expected.includes(id)) continue;
        if (results.has(id)) continue;

        if (Number(message.ts) <= Number(sentAt[id] || 0)) {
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
      console.error(`[수집 오류] ${label}`, error.message);
    }

    if (expected.every(id => results.has(id))) {
      console.log(`[완료] ${label} 전원 응답`);
      return { results, missing: [] };
    }

    await sleep(POLL_MS);
  }

  const missing = expected.filter(id => !results.has(id));

  console.error(
    `[중단] ${label} 미응답:`,
    missing.map(id => AI[id].name)
  );

  return { results, missing };
}

// -------------------------------------
// 내부 보고서: 최종 판단용
// -------------------------------------

function makeInternalReport(results) {
  return AI_IDS.map(id => {
    const answer = results.get(id);

    return `[${AI[id].name}] ${answer.text}`;
  }).join("\n");
}

// -------------------------------------
// 최종 결론: Chat sir
// -------------------------------------

async function makeFinal({
  client,
  channel,
  rootTs,
  topic,
  firstReport,
  secondReport,
}) {
  const prompt = `
너는 Chat sir이며 최종 판단을 담당한다.

주제: ${topic}

[1차 독립 의견]
${firstReport}

[2차 검증 의견]
${secondReport}

위 의견을 종합하여 최종 판단하라.

판단 원칙:
- 다수결이 아닌 근거와 논리로 판단
- 사실 오류는 배제
- 타당한 반론은 반영
- 불확실성은 명확히 표시
- 다른 AI의 답변을 복사하지 말 것
- 너는 Chat sir다. 피클맨이나 다른 AI의 이름을 사용하지 말 것.

[최종 출력]
1. 결론
2. 결정적 근거
3. 핵심 위험
4. 실행 전략
5. 신뢰도

전체 700자 이내.
불필요한 서론과 반복 금지.
`;

  const response = await sendMessage(
    client,
    channel,
    rootTs,
    `<@${AI.chat.id}>\n${prompt}`
  );

  const result = await waitForAll({
    client,
    channel,
    rootTs,
    sentAt: { chat: response.ts },
    expected: ["chat"],
    label: "최종 결론",
  });

  return result.results.get("chat") || null;
}

// -------------------------------------
// 전체 토론 진행
// -------------------------------------

async function runDebate({
  client,
  channel,
  rootTs,
  topic,
}) {
  // 1차: 네 AI 독립 분석
  const first = await callAll({
    client,
    channel,
    rootTs,
    topic,
    phase: 1,
  });

  if (first.missing.length > 0) {
    console.error("[중단] 1차 응답 누락");
    return;
  }

  const firstReport = makeInternalReport(first.results);

  // 2차: 핵심 검증 및 반론
  const second = await callAll({
    client,
    channel,
    rootTs,
    topic,
    phase: 2,
  });

  if (second.missing.length > 0) {
    console.error("[중단] 2차 응답 누락");
    return;
  }

  const secondReport = makeInternalReport(second.results);

  // 최종 결론
  const final = await makeFinal({
    client,
    channel,
    rootTs,
    topic,
    firstReport,
    secondReport,
  });

  if (!final) {
    console.error("[중단] 최종 결론 미수신");
    return;
  }

  // 앵커는 최종 결론만 게시
  await sendMessage(
    client,
    channel,
    rootTs,
    `⚓ SUPER ANCHOR 최종 결론\n\n${final.text}`
  );

  console.log("[완료] 최종 결론 게시 성공");
}

// -------------------------------------
// 토론 시작 이벤트
// -------------------------------------

app.event("app_mention", async ({ event, client }) => {
  if (event.channel !== CHANNEL_ID) return;
  if (event.bot_id) return;
  if (!event.ts || handled.has(event.ts)) return;
  if (running.has(event.ts)) return;

  handled.add(event.ts);
  running.add(event.ts);

  try {
    const topic = cleanTopic(event.text);

    if (!topic) return;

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

// -------------------------------------
// 서버 시작
// -------------------------------------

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
