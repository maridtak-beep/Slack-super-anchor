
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
// AI별 역할
// -------------------------------------

const ROLE = {
  claude: {
    first: `너는 Claude다.
수석 분석관이다.
문제의 본질, 인과관계, 거시 흐름과 구조적 변화를 분석하라.
핵심 판단과 결정적 근거를 제시하라.`,

    second: `너는 Claude다.
수석 분석관이다.
1차 의견에서 놓친 구조적 변수, 논리적 오류,
인과관계의 문제만 추가로 검토하라.`,
  },

  chat: {
    first: `너는 Chat sir다.
팩트 검증관이다.
가능한 경우 최신 뉴스, 공식 자료, 시장 데이터,
수치와 출처 및 기준 날짜를 확인하라.
확인할 수 없는 정보는 확인 불가라고 밝혀라.
사실과 추론을 구분하라.
다른 AI의 역할을 대신하거나 최종 결론을 작성하지 마라.`,

    second: `너는 Chat sir다.
팩트 검증관이다.
1차 의견에 나온 핵심 사실, 수치, 날짜와 근거를 검증하라.
오류가 확인된 경우에만 수정하라.
확인할 수 없는 내용은 확인 불가라고 밝혀라.
새로운 검증 내용이 없으면 추가 쟁점 없다고 답하라.`,
  },

  pickleman: {
    first: `너는 피클맨이다.
반대 심문관이다.
최악의 시나리오, 손실 가능성,
기존 판단이 틀릴 조건과 핵심 위험을 찾아라.
답변은 반드시 [피클맨]으로 시작하라.`,

    second: `너는 피클맨이다.
기존 의견에서 실제 판단을 뒤집을 만한
치명적인 허점이나 반론만 제시하라.
무조건 반박하지 마라.
새로운 쟁점이 없으면 추가 쟁점 없다고 답하라.
답변은 반드시 [피클맨]으로 시작하라.`,
  },

  muse: {
    first: `너는 뮤즈스다.
전략 및 대안 설계관이다.
새로운 관점, 기회, 변수와 실행 가능한 대안을 제시하라.
답변은 반드시 [뮤즈스]로 시작하라.`,

    second: `너는 뮤즈스다.
기존 의견에 없는 새로운 가능성이나
실행 가능한 대안만 제시하라.
기존 내용을 반복하지 마라.
새로운 쟁점이 없으면 추가 쟁점 없다고 답하라.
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
독립적으로 판단하라.
다른 AI의 의견을 추측하거나 대신 작성하지 마라.
핵심 판단과 결정적 근거만 제시하라.
`
    : `
스레드에 있는 1차 의견을 확인하라.
1차 내용을 복사하거나 다시 설명하지 마라.
무조건 반박하지 마라.

실제로 새로운 가치가 있는 내용만 제시하라.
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
1. 최대 3개 핵심 항목.
2. 350자 이내.
3. 불필요한 서론과 맺음말 금지.
4. 사실과 추론 구분.
5. 이미 나온 내용 반복 금지.
`;
}

// -------------------------------------
// 네 AI 동시 호출
// 기존 호출 구조 유지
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
// 응답 수집
// 전원 응답 필수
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
// 내부 보고서
// -------------------------------------

function makeInternalReport(results) {
  return AI_IDS.map(id => {
    const answer = results.get(id);

    return `[${AI[id].name}]\n${answer.text}`;
  }).join("\n\n");
}

// -------------------------------------
// SUPER ANCHOR 직접 최종 판단
// -------------------------------------

async function makeFinal({
  topic,
  firstReport,
  secondReport,
}) {
  const apiKey = process.env.OPENAI_API_KEY;

  if (!apiKey) {
    throw new Error("OPENAI_API_KEY 환경변수가 없습니다.");
  }

  const prompt = `
너는 SUPER ANCHOR다.
네 AI 토론의 진행자이자 최종 판단 책임자다.

주제:
${topic}

[1차 독립 분석]
${firstReport}

[2차 교차 검증]
${secondReport}

위 의견을 종합하여 최종 판단을 직접 작성하라.

[판단 원칙]
- 다수결이 아닌 근거와 논리로 판단한다.
- 사실 오류와 근거 없는 주장은 배제한다.
- 타당한 반론은 반드시 반영한다.
- 서로 의견이 다르면 차이와 이유를 판단한다.
- 불확실한 정보는 불확실하다고 표시한다.
- AI별 답변을 복사하거나 단순 나열하지 않는다.
- 새로운 정보를 만들어내지 않는다.
- 검증되지 않은 최신 정보를 사실처럼 말하지 않는다.

[최종 출력 형식]
⚓ SUPER ANCHOR 최종 결론

1. 최종 판단
2. 결정적 근거
3. 핵심 위험
4. 실행 전략
5. 신뢰도

전체 700자 이내.
간결하고 명확하게 작성하라.
`;

  const response = await fetch(
    "https://api.openai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: process.env.ANCHOR_MODEL || "gpt-4.1-mini",
        messages: [
          {
            role: "system",
            content: "너는 SUPER ANCHOR다. 최종 판단을 직접 작성한다.",
          },
          {
            role: "user",
            content: prompt,
          },
        ],
        temperature: 0.3,
        max_tokens: 1200,
      }),
    }
  );

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`Anchor 최종 판단 API 오류: ${errorText}`);
  }

  const data = await response.json();

  const finalText = data.choices?.[0]?.message?.content?.trim();

  if (!finalText) {
    throw new Error("Anchor 최종 판단 결과가 비어 있습니다.");
  }

  return finalText;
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

  // 2차: 교차 검증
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

  // Anchor가 직접 최종 결론 작성
  const finalText = await makeFinal({
    topic,
    firstReport,
    secondReport,
  });

  // 최종 결론만 게시
  await sendMessage(
    client,
    channel,
    rootTs,
    finalText
  );

  console.log("[완료] SUPER ANCHOR 최종 결론 게시 성공");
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
    console.log("Final:", "SUPER ANCHOR");
    console.log("================================");
  } catch (error) {
    console.error("[STARTUP ERROR]", error);
    process.exit(1);
  }
})();
