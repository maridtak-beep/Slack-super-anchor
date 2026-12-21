
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const CHANNEL_ID = "C0CTLBP4XC3";

const AI = {
  claude: {
    id: "U0CTRRHCTSA",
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

const WAIT_MS = 5 * 60 * 1000;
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

  const botName = [
    message.username,
    message.bot_profile?.name,
    message.profile?.display_name,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (botName.includes("claude")) return "claude";
  if (botName.includes("chat sir")) return "chat";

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

function trimLines(text = "", maxLines = 3) {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, maxLines)
    .join("\n");
}

async function collect({
  client,
  channel,
  rootTs,
  sentAt,
  expected,
  label,
  timeout = WAIT_MS,
}) {
  const results = new Map();
  const deadline = Date.now() + timeout;

  console.log(`[수집 시작] ${label}`);

  while (Date.now() < deadline) {
    try {
      const messages = await getThread(client, channel, rootTs);

      for (const message of messages) {
        if (!message.ts || !message.text) continue;

        const who = identify(message);

        if (!who || !expected.includes(who)) continue;
        if (results.has(who)) continue;

        if (Number(message.ts) <= Number(sentAt[who] || 0)) continue;

        const body = message.text
          .replace(/<@[A-Z0-9]+>/g, "")
          .trim();

        if (!body) continue;

        results.set(who, {
          text: body,
          ts: message.ts,
        });

        console.log(`[응답 확인] ${AI[who].name}`);
      }
    } catch (error) {
      console.error(`[수집 오류] ${label}:`, error.message);
    }

    if (expected.every(id => results.has(id))) break;

    await sleep(POLL_MS);
  }

  const missing = expected.filter(id => !results.has(id));

  console.log(
    `[수집 종료] ${label} / 수신 ${results.size}명 / 누락 ${missing.length}명`
  );

  return { results, missing };
}

function makeReport(results, ids, maxLines = 3) {
  return ids.map(id => {
    const result = results.get(id);

    if (!result) {
      return `【${AI[id].name}】 응답 미수신`;
    }

    return `【${AI[id].name}】\n${trimLines(result.text, maxLines)}`;
  }).join("\n\n");
}

async function callClaudeAndChat({
  client,
  channel,
  rootTs,
  topic,
  phase,
  firstReport = "",
}) {
  const sentAt = {};

  const instructions = {
    claude: phase === 1
      ? "거시경제와 시장 구조, 원인과 결과를 독립적으로 분석하라."
      : "다른 세 의견 중 동의하는 판단과 반대하는 판단을 구분하라. 새로운 논거를 제시하라.",

    chat: phase === 1
      ? "최신 사실과 수치, 데이터의 신뢰성을 검증해 독립적으로 분석하라. 최신 정보가 필요한 내용은 실제 웹 검색을 수행하고 출처 URL과 자료 날짜를 확인하라."
      : "다른 세 의견의 사실과 수치를 검증하라. 동의·반대 판단과 새로운 근거를 제시하라. 최신 정보가 필요하면 실제 웹 검색을 수행하라.",
  };

  const calls = ["claude", "chat"];

  await Promise.all(calls.map(async id => {
    const context = phase === 2
      ? `\n\n1차 의견:\n${firstReport}`
      : "";

    const prompt = `주제: ${topic}${context}

${instructions[id]}

다른 AI의 문장을 복사하지 마라.
핵심 결론과 근거만 최대 3줄로 답하라.`;

    const response = await post(
      client,
      channel,
      rootTs,
      `<@${AI[id].id}>\n${prompt}`
    );

    sentAt[id] = response.ts;
  }));

  return collect({
    client,
    channel,
    rootTs,
    sentAt,
    expected: calls,
    label: `${phase}차 Claude·Chat`,
  });
}

async function callPickleAndMuse({
  client,
  channel,
  rootTs,
  topic,
  phase,
  firstReport = "",
}) {
  const response = await post(
    client,
    channel,
    rootTs,
    `<@${AI.pickleman.id}> @Muse

주제: ${topic}

${phase === 1
  ? "독립적으로 분석하라. 반대 시나리오와 위험 요인도 검토하라."
  : `1차 의견:\n${firstReport}

다른 의견 중 동의하는 점과 반대하는 점을 구분하라.
새로운 근거와 판단을 제시하고 기존 의견을 복사하지 마라.`}

피클맨과 뮤즈스는 각각 독립된 의견을 최대 3줄로 답하라.
피클맨은 [피클맨], 뮤즈스는 [뮤즈스]로 시작하라.`
  );

  return collect({
    client,
    channel,
    rootTs,
    sentAt: {
      pickleman: response.ts,
      muse: response.ts,
    },
    expected: ["pickleman", "muse"],
    label: `${phase}차 피클맨·뮤즈스`,
  });
}

function mergeResults(a, b) {
  return new Map([
    ...a.results,
    ...b.results,
  ]);
}

function missingNames(a, b) {
  return [...a.missing, ...b.missing]
    .map(id => AI[id].name);
}

async function runRound({
  client,
  channel,
  rootTs,
  topic,
  phase,
  firstReport = "",
}) {
  const heading = phase === 1
    ? "📊 1차 독립 의견"
    : "🧠 2차 상호 검토";

  await post(client, channel, rootTs, heading);

  // 1단계: Claude와 Chat 동시 호출 및 응답 대기
  const pair = await callClaudeAndChat({
    client,
    channel,
    rootTs,
    topic,
    phase,
    firstReport,
  });

  // Claude와 Chat 응답을 모두 받은 다음 피클맨·뮤즈스 호출
  if (pair.missing.length > 0) {
    return {
      results: pair.results,
      missing: pair.missing,
    };
  }

  // 2단계: 피클맨 호출 후 뮤즈스까지 대기
  const duo = await callPickleAndMuse({
    client,
    channel,
    rootTs,
    topic,
    phase,
    firstReport,
  });

  const results = mergeResults(pair, duo);
  const missing = missingNames(pair, duo);

  return { results, missing };
}

async function makeFinal({
  client,
  channel,
  rootTs,
  topic,
  firstReport,
  secondReport,
}) {
  await post(client, channel, rootTs, "⚓ 최종 결론 정리");

  const prompt = `너는 이번 토론의 최종 결론 작성자다.

주제: ${topic}

[1차 독립 의견]
${firstReport}

[2차 상호 검토]
${secondReport}

네 AI의 의견을 종합해 최종 판단을 내려라.

기준:
- 가장 근거가 강한 의견을 중심으로 결론을 내려라.
- 의견이 갈리는 쟁점과 핵심 위험을 밝혀라.
- 근거 없는 확신이나 추측은 금지한다.
- 미응답자의 의견을 만들어내지 마라.
- 첫 줄에 결론을 제시하라.
- 최대 5줄로 작성하라.`;

  const response = await post(
    client,
    channel,
    rootTs,
    `<@${AI.chat.id}>\n${prompt}`
  );

  const finalResult = await collect({
    client,
    channel,
    rootTs,
    sentAt: { chat: response.ts },
    expected: ["chat"],
    label: "최종 결론",
  });

  return finalResult.results.get("chat") || null;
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

    await post(
      client,
      event.channel,
      event.ts,
      `⚓ SUPER ANCHOR 토론 시작\n주제: ${topic}`
    );

    // 1차 독립 의견
    const first = await runRound({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      phase: 1,
    });

    const firstReport = makeReport(
      first.results,
      ["claude", "chat", "pickleman", "muse"]
    );

    if (first.missing.length > 0) {
      await post(
        client,
        event.channel,
        event.ts,
        `⚠️ 1차 응답 누락으로 토론을 중단합니다.\n미응답: ${first.missing.join(", ")}\n응답 혼선을 막기 위해 2차로 진행하지 않았습니다.\n\n${firstReport}`
      );
      return;
    }

    await post(
      client,
      event.channel,
      event.ts,
      `📊 1차 의견 수집 완료\n\n${firstReport}`
    );

    // 2차 상호 검토
    const second = await runRound({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      phase: 2,
      firstReport,
    });

    const secondReport = makeReport(
      second.results,
      ["claude", "chat", "pickleman", "muse"]
    );

    if (second.missing.length > 0) {
      await post(
        client,
        event.channel,
        event.ts,
        `⚠️ 2차 응답 누락으로 최종 결론을 보류합니다.\n미응답: ${second.missing.join(", ")}\n\n${secondReport}`
      );
      return;
    }

    await post(
      client,
      event.channel,
      event.ts,
      `🧠 2차 검토 수집 완료\n\n${secondReport}`
    );

    // 최종 결론은 Chat sir가 작성
    const final = await makeFinal({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      firstReport,
      secondReport,
    });

    if (!final) {
      await post(
        client,
        event.channel,
        event.ts,
        "⚠️ 최종 결론을 받지 못했습니다. Chat sir 응답을 확인해 주세요."
      );
      return;
    }

    await post(
      client,
      event.channel,
      event.ts,
      `⚓ SUPER ANCHOR 최종 결론\n${trimLines(final.text, 5)}`
    );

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
      console.error("[오류 메시지 전송 실패]", postError.message);
    }
  }
});

(async () => {
  await app.start();
  console.log("⚓ SUPER ANCHOR running");
})();
