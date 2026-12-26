
const { App, LogLevel } = require("@slack/bolt");
const OpenAI = require("openai");

const REQUIRED = [
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "OPENAI_API_KEY",
  "PRIVATE_CHANNEL_ID",
  "CLAUDE_USER_ID",
  "CHAT_USER_ID",
  "SHARED_AI_USER_ID",
];

const missing = REQUIRED.filter(
  key => !process.env[key]
);

if (missing.length) {
  console.error(
    "[STARTUP ERROR] Missing:",
    missing.join(", ")
  );
  process.exit(1);
}

const PUBLIC_CHANNEL_ID = "C0CTLBP4XC3";
const PRIVATE_CHANNEL_ID =
  process.env.PRIVATE_CHANNEL_ID;

const AI = {
  claude: process.env.CLAUDE_USER_ID,
  chat: process.env.CHAT_USER_ID,
  shared: process.env.SHARED_AI_USER_ID,
};

const MODEL =
  process.env.ANCHOR_MODEL || "gpt-4.1-mini";

const WAIT_MS = 12 * 60 * 1000;
const POLL_MS = 5000;

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.INFO,
});

const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY,
});

const handled = new Set();
const running = new Set();

const sleep = ms =>
  new Promise(resolve => setTimeout(resolve, ms));

function clean(text = "") {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .trim();
}

async function post(client, channel, text, threadTs) {
  return client.chat.postMessage({
    channel,
    text,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  });
}

async function getThread(client, channel, ts) {
  const result = await client.conversations.replies({
    channel,
    ts,
    limit: 100,
  });

  return result.messages || [];
}

function identify(message) {
  const text = (message.text || "").trim();

  if (message.user === AI.claude) return "claude";
  if (message.user === AI.chat) return "chat";

  if (message.user === AI.shared) {
    if (/^\*{0,2}\s*\[피클맨\]/.test(text)) {
      return "pickleman";
    }

    if (/^\*{0,2}\s*\[뮤즈스\]/.test(text)) {
      return "muse";
    }
  }

  return null;
}

const ROLE = {
  claude: `
너는 Claude, 수석 전략 분석관이다.
문제의 본질, 인과관계, 거시 흐름과 구조적 변화를 분석한다.
독립적인 판단과 결정적 근거를 제시한다.
최대 350자.
`,

  chat: `
너는 Chat sir, 팩트 검증관이다.
최신 정보가 필요한 경우 웹 검색과 공식 자료를 확인한다.
수치, 날짜, 출처를 검증하고 사실과 추론을 구분한다.
검색하지 않았다면 검색했다고 주장하지 않는다.
최대 350자.
`,

  pickleman: `
너는 피클맨, 반대 심문관이다.
실패 가능성, 손실, 반대 근거와 핵심 위험을 검토한다.
답변은 반드시 [피클맨]으로 시작한다.
최대 350자.
`,

  muse: `
너는 뮤즈스, 전략 및 기회 설계관이다.
새로운 관점, 기회, 대안과 실행 전략을 제시한다.
답변은 반드시 [뮤즈스]로 시작한다.
최대 350자.
`,
};

async function waitForAnswer({
  client,
  rootTs,
  id,
  sentTs,
}) {
  const deadline = Date.now() + WAIT_MS;

  while (Date.now() < deadline) {
    const messages = await getThread(
      client,
      PRIVATE_CHANNEL_ID,
      rootTs
    );

    for (const message of messages) {
      if (!message.ts || !message.text) continue;
      if (Number(message.ts) <= Number(sentTs)) continue;

      if (identify(message) !== id) continue;

      return message.text.trim();
    }

    await sleep(POLL_MS);
  }

  throw new Error(`${id} 응답 시간 초과`);
}

async function callAI({
  client,
  rootTs,
  id,
  prompt,
}) {
  const mention = id === "muse"
    ? `<@${AI.shared}> @Muse`
    : `<@${id === "claude" ? AI.claude :
        id === "chat" ? AI.chat : AI.shared}>`;

  const sent = await post(
    client,
    PRIVATE_CHANNEL_ID,
    `${mention}\n${prompt}`,
    rootTs
  );

  console.log("[AI REQUEST]", id, sent.ts);

  return waitForAnswer({
    client,
    rootTs,
    id,
    sentTs: sent.ts,
  });
}

async function runRound({
  client,
  rootTs,
  topic,
  phase,
  previous,
}) {
  const results = {};

  const phaseText = phase === 1
    ? "독립적으로 최초 분석을 수행하라."
    : `앞선 의견을 검토하고 새로운 쟁점만 제시하라.
기존 의견을 반복하지 마라.
새로운 쟁점이 없다면 추가 쟁점 없다고 답하라.

앞선 의견:
${previous}`;

  // 공유 계정의 피클맨과 뮤즈는 순차 호출한다.
  // 같은 계정으로 동시에 요청하지 않는다.
  const order = [
    "claude",
    "chat",
    "pickleman",
    "muse",
  ];

  for (const id of order) {
    const prompt = `
[STAGE:${phase === 1 ? "ANALYSIS" : "CROSSCHECK"}]

주제:
${topic}

역할:
${ROLE[id]}

지시:
${phaseText}

출력 규칙:
- 핵심 내용만 작성
- 사실과 추론 구분
- 근거 없는 수치 금지
- 최대 ${phase === 1 ? "350" : "150"}자
`;

    results[id] = await callAI({
      client,
      rootTs,
      id,
      prompt,
    });

    console.log("[AI ANSWER]", id);
  }

  return results;
}

async function makeFinal(topic, first, second) {
  const prompt = `
너는 SUPER ANCHOR다.
최종 판단을 내리는 총괄 의장이다.

[주제]
${topic}

[1차 독립 분석]
${JSON.stringify(first)}

[2차 교차 검증]
${JSON.stringify(second)}

다수결이 아니라 근거와 논리로 판단하라.
확인되지 않은 내용을 사실처럼 쓰지 마라.
AI별 의견을 단순 나열하지 마라.

다음 형식으로 700자 이내 작성하라.

⚓ SUPER ANCHOR 최종 결론

1. 최종 판단
2. 결정적 근거
3. 핵심 위험
4. 실행 전략
5. 신뢰도
`;

  const response = await openai.responses.create({
    model: MODEL,
    input: prompt,
  });

  const answer = response.output_text?.trim();

  if (!answer) {
    throw new Error("Anchor final answer is empty");
  }

  return answer;
}

async function runDebate({
  client,
  publicTs,
  topic,
}) {
  const privateRoot = await post(
    client,
    PRIVATE_CHANNEL_ID,
    `⚓ SUPER ANCHOR 회의 시작\n주제: ${topic}`
  );

  const rootTs = privateRoot.ts;

  console.log("[PRIVATE MEETING]", rootTs);

  const first = await runRound({
    client,
    rootTs,
    topic,
    phase: 1,
  });

  const second = await runRound({
    client,
    rootTs,
    topic,
    phase: 2,
    previous: JSON.stringify(first),
  });

  const finalText = await makeFinal(
    topic,
    first,
    second
  );

  await post(
    client,
    PUBLIC_CHANNEL_ID,
    finalText,
    publicTs
  );

  console.log("[DEBATE COMPLETE]");
}

app.event("app_mention", async ({ event, client }) => {
  if (event.channel !== PUBLIC_CHANNEL_ID) return;
  if (event.bot_id || event.subtype) return;
  if (!event.ts || handled.has(event.ts)) return;
  if (running.has(event.ts)) return;

  handled.add(event.ts);
  running.add(event.ts);

  try {
    const topic = clean(event.text);

    if (!topic) return;

    await runDebate({
      client,
      publicTs: event.ts,
      topic,
    });

  } catch (error) {
    console.error("[DEBATE ERROR]", error);

    await post(
      client,
      PUBLIC_CHANNEL_ID,
      `⚠️ 회의 중 오류가 발생했습니다.\n${error.message}`,
      event.ts
    );

  } finally {
    running.delete(event.ts);
  }
});

(async () => {
  try {
    await app.start();

    const auth = await app.client.auth.test();

    console.log("================================");
    console.log("SUPER ANCHOR RUNNING");
    console.log("Anchor:", auth.user_id);
    console.log("Public:", PUBLIC_CHANNEL_ID);
    console.log("Private:", PRIVATE_CHANNEL_ID);
    console.log("Model:", MODEL);
    console.log("================================");

  } catch (error) {
    console.error("[STARTUP ERROR]", error);
    process.exit(1);
  }
})();
