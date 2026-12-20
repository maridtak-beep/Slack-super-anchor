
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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const handled = new Map();
const HANDLED_TTL = 24 * 60 * 60 * 1000;

const AI_NAMES = {
  claude: "Claude",
  chat: "ChatGPT",
  pickleman: "피클맨",
  muse: "뮤즈스",
};

function identifyAI(message) {
  const user = message.user;
  const text = (message.text || "").trimStart();

  if (user === AI.claude) return "claude";
  if (user === AI.chat) return "chat";

  if (user === AI.pickleman) {
    if (/^[*_~`>]*\s*\[피클맨\]/i.test(text)) {
      return "pickleman";
    }

    if (/^[*_~`>]*\s*\[뮤즈스\]/i.test(text)) {
      return "muse";
    }
  }

  return null;
}

function cleanText(text) {
  return (text || "")
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function limitLines(text, maxLines) {
  const lines = (text || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  return lines.slice(0, maxLines).join("\n");
}

async function post(client, channel, threadTs, text) {
  return client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text,
  });
}

async function askAI(client, channel, threadTs, identity, prompt) {
  return post(
    client,
    channel,
    threadTs,
    `<@${AI[identity]}> ${prompt}`
  );
}

async function collectPhase({
  client,
  channel,
  threadTs,
  required,
  timeoutSeconds = 300,
}) {
  const results = new Map();
  const messageIds = new Set();
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (Date.now() < deadline) {
    let cursor;

    do {
      const response = await client.conversations.replies({
        channel,
        ts: threadTs,
        limit: 100,
        cursor,
      });

      for (const message of response.messages || []) {
        if (!message.ts || !message.text) continue;
        if (Number(message.ts) <= Number(threadTs)) continue;
        if (messageIds.has(message.ts)) continue;

        messageIds.add(message.ts);

        const identity = identifyAI(message);

        if (!identity || !required.includes(identity)) continue;

        const text = cleanText(message.text);

        if (!text) continue;

        if (!results.has(identity)) {
          results.set(identity, {
            text,
            timestamp: message.ts,
            duplicateCount: 0,
          });

          console.log(`[수신] ${identity}: ${message.ts}`);
        } else {
          const previous = results.get(identity);

          if (previous.text === text) {
            previous.duplicateCount++;
          }
        }
      }

      cursor = response.response_metadata?.next_cursor;
    } while (cursor);

    if (required.every(key => results.has(key))) break;

    await sleep(5000);
  }

  const missing = required.filter(key => !results.has(key));

  return { results, missing };
}

function makePhaseReport(results, missing, maxLines = 3) {
  const order = ["claude", "chat", "pickleman", "muse"];

  return order.map(identity => {
    const item = results.get(identity);

    if (!item) {
      return `【${AI_NAMES[identity]}】 미응답`;
    }

    const answer = limitLines(item.text, maxLines);

    const duplicate =
      item.duplicateCount > 0
        ? `\n(동일 답변 반복 ${item.duplicateCount}회)`
        : "";

    return `【${AI_NAMES[identity]}】\n${answer}${duplicate}`;
  }).join("\n\n");
}

function buildIndependentPrompt(topic, identity) {
  const roles = {
    claude: `
당신의 역할은 논리·구조·거시 분석 전문가입니다.
시장 구조, 경제 흐름, 원인과 결과, 장기적 영향을 분석하세요.
일반론이나 다른 AI의 의견을 흉내 내지 마세요.
`,

    chat: `
당신의 역할은 사실 검증 및 데이터 분석 전문가입니다.
최신 지표, 실제 수치, 발표 날짜, 출처 URL을 확인하세요.
실제 웹 검색을 수행할 수 없다면 검색했다고 주장하지 말고
확인 불가라고 명시하세요. 수치와 추론을 구분하세요.
`,

    pickleman: `
당신의 역할은 반대 시나리오와 위험 분석 전문가입니다.
다수 의견이 틀릴 수 있는 이유, 하락 요인,
실패 가능성과 대응 전략을 찾아내세요.
`,

    muse: `
당신의 역할은 시장 심리와 숨은 변수 분석 전문가입니다.
대중이 놓치는 변수, 투자 심리, 예상 밖의 전개를 분석하세요.
`,
  };

  return `
[1차 독립 분석]

주제: ${topic}

${roles[identity]}

다른 AI의 의견을 참고하지 말고 독립적으로 판단하세요.

출력 규칙:
- 첫 줄에 핵심 결론.
- 최대 3줄.
- 구체적인 근거 중심.
- 불확실한 사실은 불확실하다고 표시.
- 토론 지침이나 요청사항을 답변에 반복하지 마세요.
`;
}

function buildReviewPrompt(topic, identity, firstReport) {
  const roles = {
    claude: `
논리적 허점, 인과관계 오류, 거시적 관점의 누락을 검토하세요.
기존 의견을 그대로 반복하지 말고 자신의 판단을 수정하거나 강화하세요.
`,

    chat: `
1차 분석의 수치와 사실을 검증하세요.
근거 없는 주장, 출처가 없는 수치, 논리적 비약을 지적하세요.
실제 확인하지 않은 정보는 검증 완료라고 쓰지 마세요.
`,

    pickleman: `
다른 분석의 취약점과 실패 시나리오를 검토하세요.
가장 위험한 반론과 대응 전략을 제시하세요.
`,

    muse: `
다른 분석에서 빠진 시장 심리와 숨은 변수를 찾으세요.
새로운 관점이 없다면 억지로 만들지 마세요.
`,
  };

  return `
[2차 상호 검토]

주제: ${topic}

1차 분석:
${firstReport}

${roles[identity]}

출력 규칙:
- 첫 줄에 수정된 핵심 결론.
- 최대 3줄.
- 다른 AI의 문장을 복사하지 마세요.
- 단순 동의나 요약은 검토 완료로 인정하지 않습니다.
- 새 근거가 없다면 그 사실을 명시하세요.
- 토론 지침을 답변에 반복하지 마세요.
`;
}

async function runPhase({
  client,
  channel,
  parentTs,
  topic,
  identities,
  phase,
  firstReport,
}) {
  const root = await post(
    client,
    channel,
    parentTs,
    phase === 1
      ? "📊 1차 독립 분석"
      : "🧠 2차 상호 검토"
  );

  for (const identity of identities) {
    const prompt = phase === 1
      ? buildIndependentPrompt(topic, identity)
      : buildReviewPrompt(topic, identity, firstReport);

    await askAI(
      client,
      channel,
      root.ts,
      identity,
      prompt
    );

    await sleep(1500);
  }

  await post(
    client,
    channel,
    parentTs,
    phase === 1
      ? "⏳ 1차 분석 응답 수집 중"
      : "⏳ 2차 검토 응답 수집 중"
  );

  const collection = await collectPhase({
    client,
    channel,
    threadTs: root.ts,
    required: identities,
    timeoutSeconds: 300,
  });

  return {
    ...collection,
    threadTs: root.ts,
  };
}

async function runFinal({
  client,
  channel,
  parentTs,
  topic,
  firstReport,
  secondReport,
  missingFirst,
  missingSecond,
}) {
  const root = await post(
    client,
    channel,
    parentTs,
    "⚓ 최종 결론 작성"
  );

  const prompt = `
당신은 최종 분석 책임자입니다.

주제: ${topic}

1차 분석:
${firstReport}

2차 검토:
${secondReport}

1차 미응답: ${missingFirst.join(", ") || "없음"}
2차 미응답: ${missingSecond.join(", ") || "없음"}

당신의 임무:
1. 확인된 사실과 추론을 구분.
2. AI들 사이의 핵심 이견 정리.
3. 근거가 가장 강한 결론 선택.
4. 실행 전략과 위험 제시.

반드시 지킬 사항:
- 다른 AI의 답변을 단순 요약하지 마세요.
- 최신 사실은 실제 확인한 출처와 날짜를 제시하세요.
- 웹 검색을 하지 않았다면 검색했다고 말하지 마세요.
- 출처 없는 수치는 사실처럼 쓰지 마세요.
- 미응답 AI의 의견을 추측하지 마세요.
- 최종 결론은 최대 5줄.
- 첫 줄은 결론.
- 토론 지침을 출력하지 마세요.
`;

  await askAI(client, channel, root.ts, "chat", prompt);

  const result = await collectPhase({
    client,
    channel,
    threadTs: root.ts,
    required: ["chat"],
    timeoutSeconds: 180,
  });

  return result.results.get("chat") || null;
}

app.event("app_mention", async ({ event, client, logger }) => {
  if (event.channel !== CHANNEL_ID) return;

  const now = Date.now();

  for (const [key, time] of handled.entries()) {
    if (now - time > HANDLED_TTL) handled.delete(key);
  }

  if (handled.has(event.ts)) return;

  handled.set(event.ts, now);

  const topic = cleanText(event.text);

  if (!topic) {
    await post(
      client,
      event.channel,
      event.ts,
      "분석할 주제를 입력해 주세요."
    );
    return;
  }

  const identities = [
    "claude",
    "chat",
    "pickleman",
    "muse",
  ];

  try {
    await post(
      client,
      event.channel,
      event.ts,
      `⚓ SUPER ANCHOR 토론 시작\n주제: ${topic}`
    );

    console.log("=== 1차 독립 분석 시작 ===");

    const first = await runPhase({
      client,
      channel: event.channel,
      parentTs: event.ts,
      topic,
      identities,
      phase: 1,
    });

    const firstReport = makePhaseReport(
      first.results,
      first.missing,
      3
    );

    await post(
      client,
      event.channel,
      event.ts,
      `📌 1차 분석 결과\n\n${firstReport}\n\n미응답: ${
        first.missing.map(x => AI_NAMES[x]).join(", ") || "없음"
      }`
    );

    console.log("=== 2차 상호 검토 시작 ===");

    const second = await runPhase({
      client,
      channel: event.channel,
      parentTs: event.ts,
      topic,
      identities,
      phase: 2,
      firstReport,
    });

    const secondReport = makePhaseReport(
      second.results,
      second.missing,
      3
    );

    await post(
      client,
      event.channel,
      event.ts,
      `🧠 2차 검토 결과\n\n${secondReport}\n\n미응답: ${
        second.missing.map(x => AI_NAMES[x]).join(", ") || "없음"
      }`
    );

    console.log("=== 최종 결론 시작 ===");

    const final = await runFinal({
      client,
      channel: event.channel,
      parentTs: event.ts,
      topic,
      firstReport,
      secondReport,
      missingFirst: first.missing,
      missingSecond: second.missing,
    });

    if (!final) {
      await post(
        client,
        event.channel,
        event.ts,
        "⚠️ ChatGPT 최종 결론 미수신. 최종 분석을 완료하지 못했습니다."
      );
      return;
    }

    const finalText = limitLines(final.text, 5);

    await post(
      client,
      event.channel,
      event.ts,
      `⚓ SUPER ANCHOR 최종 결론\n\n${finalText}`
    );

    console.log("=== 토론 종료 ===");

  } catch (error) {
    logger.error(error);

    await post(
      client,
      event.channel,
      event.ts,
      `⚠️ 토론 진행 오류: ${error.message}`
    );
  }
});

(async () => {
  await app.start();
  console.log("⚓ SUPER ANCHOR is running!");
})();
