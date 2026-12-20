
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const CHANNEL_ID = "C0CTLBP4XC3";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const NAMES = {
  claude: "Claude sir",
  chat: "Chat sir",
  pickleman: "피클맨",
  muse: "뮤즈스",
};

const SHARED_ID = "U0CTLAABP35";
const REQUIRED = ["claude", "chat", "pickleman", "muse"];

const handled = new Map();
const HANDLED_TTL = 24 * 60 * 60 * 1000;

let aiIds = null;

function cleanText(text = "") {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalize(value = "") {
  return value.toLowerCase().replace(/[^a-z0-9가-힣]/g, "");
}

// Slack 사용자 목록에서 Claude sir와 Chat sir를 직접 찾는다.
async function resolveAIUsers(client) {
  const users = [];
  let cursor;

  do {
    const result = await client.users.list({
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });

    users.push(...(result.members || []));
    cursor = result.response_metadata?.next_cursor;
  } while (cursor);

  function findUser(target) {
    const wanted = normalize(target);

    return users.find(user => {
      const profile = user.profile || {};
      const candidates = [
        user.name,
        user.real_name,
        profile.display_name,
        profile.real_name,
        profile.title,
      ].map(normalize);

      return candidates.includes(wanted);
    });
  }

  const claude = findUser(NAMES.claude);
  const chat = findUser(NAMES.chat);

  if (!claude || !chat) {
    throw new Error(
      `AI 계정 확인 실패: Claude sir=${!!claude}, Chat sir=${!!chat}`
    );
  }

  aiIds = {
    claude: claude.id,
    chat: chat.id,
    pickleman: SHARED_ID,
    muse: SHARED_ID,
  };

  console.log("[AI 계정 확인]", JSON.stringify(aiIds));
  return aiIds;
}

function identifyAI(message) {
  const text = (message.text || "").trimStart();

  if (message.user === aiIds?.claude) return "claude";
  if (message.user === aiIds?.chat) return "chat";

  if (message.user === SHARED_ID) {
    if (/^\[피클맨\]/i.test(text)) return "pickleman";
    if (/^\[뮤즈스\]/i.test(text)) return "muse";
  }

  // Slack 메시지에 표시된 이름도 보조적으로 확인한다.
  const profile = message.bot_profile || {};
  const names = [
    message.username,
    profile.name,
    message.profile?.display_name,
    message.profile?.real_name,
  ].filter(Boolean).map(normalize);

  if (names.includes(normalize(NAMES.claude))) return "claude";
  if (names.includes(normalize(NAMES.chat))) return "chat";

  return null;
}

async function post(client, channel, threadTs, text) {
  return client.chat.postMessage({
    channel,
    thread_ts: threadTs,
    text,
  });
}

function marker(runId, phase, identity) {
  return `[SA-${runId}-${phase}-${identity.toUpperCase()}]`;
}

function stripMarker(text = "") {
  return text
    .replace(/^\s*\[SA-[^\]]+\]\s*/i, "")
    .trim();
}

function firstPrompt(topic, identity, tag) {
  const roles = {
    claude: "시장 구조와 거시경제의 인과관계를 분석하라.",
    chat: "핵심 수치와 사실관계를 검증하라. 확인하지 못한 사실은 추측하지 마라.",
    pickleman: "반대 시나리오와 하락 위험, 실패 가능성을 분석하라.",
    muse: "시장 심리와 숨은 변수, 놓치기 쉬운 관점을 분석하라.",
  };

  return `<@${aiIds[identity]}>
${tag}
주제: ${topic}
${roles[identity]}
독립적인 결론과 핵심 근거만 최대 3줄로 답하라. 지침을 되풀이하지 마라.`;
}

function secondPrompt(topic, identity, firstReport, tag) {
  const roles = {
    claude: "다른 분석의 인과관계 오류를 찾아내고 거시적 관점에서 새로운 판단을 제시하라.",
    chat: "다른 분석의 사실과 수치를 검증하고 틀린 주장만 구체적으로 지적하라.",
    pickleman: "다른 분석이 간과한 하락 시나리오와 대응책을 제시하라.",
    muse: "다른 분석에 없는 새로운 변수나 시장 심리의 변화를 제시하라.",
  };

  return `<@${aiIds[identity]}>
${tag}
주제: ${topic}
다른 AI의 1차 분석:
${firstReport}

${roles[identity]}
기존 문장을 복사하거나 단순 동의하지 마라.
새로운 판단이 없으면 그 사실을 밝혀라.
수정된 결론과 새로운 근거만 최대 3줄로 답하라.`;
}

function finalPrompt(topic, firstReport, secondReport, tag) {
  return `<@${aiIds.chat}>
${tag}
주제: ${topic}

1차 분석:
${firstReport}

2차 검토:
${secondReport}

가장 근거가 강한 결론, 의견 차이, 핵심 위험을 종합하라.
미응답자의 의견을 추측하지 마라.
첫 줄에 결론을 쓰고 최대 5줄로 답하라.`;
}

function limitLines(text, maxLines) {
  return (text || "")
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .slice(0, maxLines)
    .join("\n");
}

async function getReplies(client, channel, rootTs) {
  const messages = [];
  let cursor;

  do {
    const result = await client.conversations.replies({
      channel,
      ts: rootTs,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });

    messages.push(...(result.messages || []));
    cursor = result.response_metadata?.next_cursor;
  } while (cursor);

  return messages;
}

async function collect({
  client,
  channel,
  rootTs,
  promptTimes,
  phase,
  runId,
  required,
  timeoutSeconds = 300,
}) {
  const results = new Map();
  const deadline = Date.now() + timeoutSeconds * 1000;

  while (Date.now() < deadline) {
    try {
      const messages = await getReplies(client, channel, rootTs);

      for (const message of messages) {
        if (!message.ts || !message.text) continue;

        const identity = identifyAI(message);
        if (!identity || !required.includes(identity)) continue;

        const tag = marker(runId, phase, identity);
        const promptTime = promptTimes[identity];

        if (!promptTime) continue;
        if (Number(message.ts) <= Number(promptTime)) continue;

        // 해당 차수와 AI에 발급한 식별표식이 있는 응답만 수집한다.
        if (!message.text.includes(tag)) continue;

        if (results.has(identity)) continue;

        const text = stripMarker(message.text);
        if (!text) continue;

        results.set(identity, {
          text,
          timestamp: message.ts,
        });

        console.log(
          `[응답 수집] ${NAMES[identity]} / ${phase}차 / ${message.ts}`
        );
      }
    } catch (error) {
      console.error("[응답 수집 오류]", error.message);
    }

    if (required.every(id => results.has(id))) break;
    await sleep(4000);
  }

  const missing = required.filter(id => !results.has(id));
  return { results, missing };
}

function report(results, missing) {
  const lines = [];

  for (const identity of REQUIRED) {
    const result = results.get(identity);

    if (!result) {
      lines.push(`【${NAMES[identity]}】 응답 미수신`);
    } else {
      lines.push(
        `【${NAMES[identity]}】\n${limitLines(result.text, 3)}`
      );
    }
  }

  return {
    text: lines.join("\n\n"),
    missing,
  };
}

async function runPhase({
  client,
  channel,
  rootTs,
  topic,
  phase,
  firstReport = "",
  runId,
}) {
  const phaseName = phase === "1" ? "📊 1차 분석" : "🧠 2차 검토";
  await post(client, channel, rootTs, phaseName);

  const promptTimes = {};

  // 각 AI의 호출 시각을 따로 기록한다.
  for (const identity of REQUIRED) {
    const tag = marker(runId, phase, identity);

    const prompt = phase === "1"
      ? firstPrompt(topic, identity, tag)
      : secondPrompt(topic, identity, firstReport, tag);

    const sent = await post(client, channel, rootTs, prompt);
    promptTimes[identity] = sent.ts;

    console.log(
      `[호출] ${NAMES[identity]} / ${phase}차 / ${sent.ts}`
    );

    await sleep(1000);
  }

  return collect({
    client,
    channel,
    rootTs,
    promptTimes,
    phase,
    runId,
    required: REQUIRED,
    timeoutSeconds: 300,
  });
}

async function runFinal({
  client,
  channel,
  rootTs,
  topic,
  firstReport,
  secondReport,
  runId,
}) {
  await post(client, channel, rootTs, "⚓ 최종 결론");

  const tag = marker(runId, "FINAL", "chat");
  const sent = await post(
    client,
    channel,
    rootTs,
    finalPrompt(topic, firstReport, secondReport, tag)
  );

  const result = await collect({
    client,
    channel,
    rootTs,
    promptTimes: { chat: sent.ts },
    phase: "FINAL",
    runId,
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
    if (now - timestamp > HANDLED_TTL) handled.delete(key);
  }

  handled.set(event.ts, now);

  try {
    if (!aiIds) await resolveAIUsers(client);

    const topic = cleanText(event.text);

    if (!topic) {
      await post(client, event.channel, event.ts, "분석할 주제를 입력해 주세요.");
      return;
    }

    const runId = event.ts.replace(".", "");

    // Anchor는 진행 상황만 안내한다.
    await post(
      client,
      event.channel,
      event.ts,
      `⚓ 토론 시작: ${topic}`
    );

    const first = await runPhase({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      phase: "1",
      runId,
    });

    const firstData = report(first.results, first.missing);

    await post(
      client,
      event.channel,
      event.ts,
      `📊 1차 분석 수집 완료\n응답: ${REQUIRED.filter(x => first.results.has(x)).map(x => NAMES[x]).join(", ") || "없음"}\n미응답: ${first.missing.map(x => NAMES[x]).join(", ") || "없음"}`
    );

    const second = await runPhase({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      phase: "2",
      firstReport: firstData.text,
      runId,
    });

    const secondData = report(second.results, second.missing);

    await post(
      client,
      event.channel,
      event.ts,
      `🧠 2차 검토 완료\n응답: ${REQUIRED.filter(x => second.results.has(x)).map(x => NAMES[x]).join(", ") || "없음"}\n미응답: ${second.missing.map(x => NAMES[x]).join(", ") || "없음"}`
    );

    const final = await runFinal({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      firstReport: firstData.text,
      secondReport: secondData.text,
      runId,
    });

    if (!final) {
      await post(
        client,
        event.channel,
        event.ts,
        "⚠️ Chat sir 최종 결론 미수신"
      );
      return;
    }

    await post(
      client,
      event.channel,
      event.ts,
      `⚓ 최종 결론\n${limitLines(final.text, 5)}`
    );

  } catch (error) {
    logger.error(error);
    console.error("[SUPER ANCHOR 오류]", error);

    await post(
      client,
      event.channel,
      event.ts,
      "⚠️ 토론 실행 중 오류가 발생했습니다. Railway 로그를 확인해 주세요."
    );
  }
});

(async () => {
  await app.start();
  console.log("⚓ SUPER ANCHOR running");
})();
