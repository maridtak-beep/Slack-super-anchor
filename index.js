
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

const CHANNEL_ID = "C0CTLBP4XC3";
const SHARED_ID = "U0CTLAABP35";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const NAMES = {
  claude: "Claude sir",
  chat: "Chat sir",
  pickleman: "피클맨",
  muse: "뮤즈스",
};

const handled = new Set();
let aiIds = null;

function normalize(s = "") {
  return s.toLowerCase().replace(/[^a-z0-9가-힣]/g, "");
}

function cleanTopic(s = "") {
  return s.replace(/<@[A-Z0-9]+>/g, "").trim();
}

async function resolveAIUsers(client) {
  const users = [];
  let cursor;

  do {
    const r = await client.users.list({
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });

    users.push(...(r.members || []));
    cursor = r.response_metadata?.next_cursor;
  } while (cursor);

  function find(name) {
    const wanted = normalize(name);

    return users.find(u => {
      const p = u.profile || {};
      return [
        u.name,
        u.real_name,
        p.display_name,
        p.real_name,
      ].some(v => normalize(v || "") === wanted);
    });
  }

  const claude = find(NAMES.claude);
  const chat = find(NAMES.chat);

  if (!claude || !chat) {
    throw new Error(
      `계정 확인 실패: Claude=${!!claude}, Chat=${!!chat}`
    );
  }

  aiIds = {
    claude: claude.id,
    chat: chat.id,
    pickleman: SHARED_ID,
    muse: SHARED_ID,
  };

  console.log("[계정 확인]", aiIds);
}

function identify(message) {
  const body = (message.text || "").trimStart();

  if (message.user === aiIds.claude) return "claude";
  if (message.user === aiIds.chat) return "chat";

  if (message.user === SHARED_ID) {
    if (/^\[피클맨\]/i.test(body)) return "pickleman";
    if (/^\[뮤즈스\]/i.test(body)) return "muse";
  }

  const bp = message.bot_profile || {};
  const names = [
    message.username,
    bp.name,
    message.profile?.display_name,
  ].filter(Boolean).map(normalize);

  if (names.includes(normalize(NAMES.claude))) return "claude";
  if (names.includes(normalize(NAMES.chat))) return "chat";

  return null;
}

async function post(client, channel, thread_ts, text) {
  return client.chat.postMessage({
    channel,
    thread_ts,
    text,
  });
}

async function getThread(client, channel, ts) {
  const all = [];
  let cursor;

  do {
    const r = await client.conversations.replies({
      channel,
      ts,
      limit: 100,
      ...(cursor ? { cursor } : {}),
    });

    all.push(...(r.messages || []));
    cursor = r.response_metadata?.next_cursor;
  } while (cursor);

  return all;
}

function extractBody(text = "") {
  return text
    .replace(/<@[A-Z0-9]+>/g, "")
    .trim();
}

function shortText(text = "", maxLines = 3) {
  return text
    .split(/\r?\n/)
    .map(x => x.trim())
    .filter(Boolean)
    .slice(0, maxLines)
    .join("\n");
}

// 실제 발신자와 호출 시각으로만 응답을 판별한다.
// AI가 프롬프트의 식별 문구를 복사할 필요가 없다.
async function collect({
  client,
  channel,
  rootTs,
  sentTimes,
  expected,
  timeout = 300,
}) {
  const results = new Map();
  const deadline = Date.now() + timeout * 1000;

  while (Date.now() < deadline) {
    try {
      const messages = await getThread(client, channel, rootTs);

      for (const m of messages) {
        if (!m.ts || !m.text) continue;

        const who = identify(m);
        if (!who || !expected.includes(who)) continue;
        if (results.has(who)) continue;

        const sentAt = sentTimes[who];
        if (!sentAt || Number(m.ts) <= Number(sentAt)) continue;

        const body = extractBody(m.text);
        if (!body) continue;

        results.set(who, {
          text: body,
          ts: m.ts,
        });

        console.log(`[응답 수집] ${NAMES[who]} / ${m.ts}`);
      }
    } catch (e) {
      console.error("[수집 오류]", e.message);
    }

    if (expected.every(x => results.has(x))) break;
    await sleep(3000);
  }

  const missing = expected.filter(x => !results.has(x));
  return { results, missing };
}

function makeReport(data, identities, maxLines = 3) {
  return identities.map(id => {
    const r = data.results.get(id);

    return r
      ? `【${NAMES[id]}】\n${shortText(r.text, maxLines)}`
      : `【${NAMES[id]}】 응답 미수신`;
  }).join("\n\n");
}

function firstPrompt(topic, role) {
  const roles = {
    claude: "시장 구조, 거시경제 흐름, 원인과 결과를 분석하라.",
    chat: "최신 사실과 수치, 데이터의 신뢰성을 검증하라.",
    pickleman: "반대 시나리오, 하락 요인과 실패 위험을 분석하라.",
  };

  return `주제: ${topic}\n${roles[role]}\n핵심 결론과 근거만 최대 3줄로 답하라.`;
}

function secondPrompt(topic, role, firstReport) {
  const roles = {
    claude: "다른 의견의 인과관계와 논리적 오류를 검토하고, 거시적 관점의 독자적인 수정 판단을 제시하라.",
    chat: "다른 의견의 수치와 사실관계를 검증하고, 오류가 있다면 근거와 함께 바로잡아라.",
    pickleman: "다른 의견이 놓친 위험과 반대 시나리오를 제시하고, 독자적인 대응 판단을 내려라.",
  };

  return `주제: ${topic}

1차 분석:
${firstReport}

${roles[role]}

다른 의견을 복사하거나 요약하지 마라.
단순 동의하지 마라.
새로운 판단과 근거만 최대 3줄로 답하라.
새로운 판단이 없다면 그 사실을 밝혀라.`;
}

async function runClaudeChat({
  client,
  channel,
  rootTs,
  topic,
  phase,
  firstReport = "",
}) {
  const sentTimes = {};

  // Claude와 Chat은 동시에 호출한다.
  const calls = ["claude", "chat"];

  await Promise.all(calls.map(async id => {
    const prompt = phase === 1
      ? firstPrompt(topic, id)
      : secondPrompt(topic, id, firstReport);

    const r = await post(
      client,
      channel,
      rootTs,
      `<@${aiIds[id]}>\n${prompt}`
    );

    sentTimes[id] = r.ts;
    console.log(`[호출] ${NAMES[id]} / ${phase}차 / ${r.ts}`);
  }));

  return collect({
    client,
    channel,
    rootTs,
    sentTimes,
    expected: calls,
    timeout: 300,
  });
}

async function runPickleMuse({
  client,
  channel,
  rootTs,
  topic,
  phase,
  firstReport = "",
}) {
  const sentTimes = {};

  const prompt = phase === 1
    ? `주제: ${topic}
반대 시나리오와 위험 요인을 독립적으로 분석하라.
핵심 결론과 근거만 최대 3줄로 답하라.`
    : `주제: ${topic}

1차 분석:
${firstReport}

다른 의견을 복사하지 마라.
놓친 위험, 반대 근거, 새로운 판단을 제시하라.
핵심만 최대 3줄로 답하라.`;

  // 피클맨을 먼저 호출한다. 기존 설정에 따라 뮤즈스가 응답한다.
  const r = await post(
    client,
    channel,
    rootTs,
    `<@${aiIds.pickleman}>\n${prompt}`
  );

  sentTimes.pickleman = r.ts;
  sentTimes.muse = r.ts;

  console.log(`[호출] 피클맨 / ${phase}차 / ${r.ts}`);
  console.log(`[대기] 뮤즈스 자동 응답 / 최대 5분`);

  return collect({
    client,
    channel,
    rootTs,
    sentTimes,
    expected: ["pickleman", "muse"],
    timeout: 300,
  });
}

async function runFinal({
  client,
  channel,
  rootTs,
  topic,
  firstReport,
  secondReport,
}) {
  await post(client, channel, rootTs, "⚓ 최종 결론 정리 중");

  const prompt = `주제: ${topic}

1차 분석:
${firstReport}

2차 검토:
${secondReport}

가장 근거가 강한 결론을 도출하라.
의견 차이와 핵심 위험을 반영하라.
미응답자의 의견은 추측하지 마라.
첫 줄에 결론, 전체 최대 5줄.`;

  const r = await post(
    client,
    channel,
    rootTs,
    `<@${aiIds.chat}>\n${prompt}`
  );

  const data = await collect({
    client,
    channel,
    rootTs,
    sentTimes: { chat: r.ts },
    expected: ["chat"],
    timeout: 180,
  });

  return data.results.get("chat") || null;
}

app.event("app_mention", async ({ event, client, logger }) => {
  if (event.channel !== CHANNEL_ID) return;
  if (handled.has(event.ts)) return;

  handled.add(event.ts);

  try {
    if (!aiIds) await resolveAIUsers(client);

    const topic = cleanTopic(event.text);
    if (!topic) {
      await post(client, event.channel, event.ts, "분석 주제를 입력해 주세요.");
      return;
    }

    await post(
      client,
      event.channel,
      event.ts,
      `⚓ 토론 시작: ${topic}`
    );

    // 1차: Claude + Chat 동시
    await post(client, event.channel, event.ts, "📊 1차 분석");
    const firstA = await runClaudeChat({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      phase: 1,
    });

    // 피클맨 호출 후 뮤즈스 응답까지 대기
    const firstB = await runPickleMuse({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      phase: 1,
    });

    const firstResults = new Map([
      ...firstA.results,
      ...firstB.results,
    ]);

    const firstMissing = [
      ...firstA.missing,
      ...firstB.missing,
    ];

    const firstReport = makeReport(
      { results: firstResults },
      ["claude", "chat", "pickleman", "muse"]
    );

    await post(
      client,
      event.channel,
      event.ts,
      `📊 1차 분석 수집 완료\n응답: ${["claude","chat","pickleman","muse"].filter(x => firstResults.has(x)).map(x => NAMES[x]).join(", ") || "없음"}\n미응답: ${firstMissing.map(x => NAMES[x]).join(", ") || "없음"}`
    );

    // 2차: 1차 응답을 바탕으로 독립 재검토
    await post(client, event.channel, event.ts, "🧠 2차 상호 검토");
    const secondA = await runClaudeChat({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      phase: 2,
      firstReport,
    });

    const secondB = await runPickleMuse({
      client,
      channel: event.channel,
      rootTs: event.ts,
      topic,
      phase: 2,
      firstReport,
    });

    const secondResults = new Map([
      ...secondA.results,
      ...secondB.results,
    ]);

    const secondMissing = [
      ...secondA.missing,
      ...secondB.missing,
    ];

    const secondReport = makeReport(
      { results: secondResults },
      ["claude", "chat", "pickleman", "muse"]
    );

    await post(
      client,
      event.channel,
      event.ts,
      `🧠 2차 검토 완료\n응답: ${["claude","chat","pickleman","muse"].filter(x => secondResults.has(x)).map(x => NAMES[x]).join(", ") || "없음"}\n미응답: ${secondMissing.map(x => NAMES[x]).join(", ") || "없음"}`
    );

    // 최종 결론은 Chat sir가 작성하고 Anchor가 게시
    const final = await runFinal({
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
        "⚠️ 최종 결론 미수신: Chat sir 응답을 확인하지 못했습니다."
      );
      return;
    }

    await post(
      client,
      event.channel,
      event.ts,
      `⚓ 최종 결론\n${shortText(final.text, 5)}`
    );

  } catch (error) {
    logger.error(error);
    console.error("[SUPER ANCHOR 오류]", error);

    await post(
      client,
      event.channel,
      event.ts,
      "⚠️ 토론 실행 오류가 발생했습니다. Railway 로그를 확인해 주세요."
    );
  }
});

(async () => {
  await app.start();
  console.log("⚓ SUPER ANCHOR running");
})();
