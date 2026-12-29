// Super Anchor: 공개 채널 스레드 하나로 4인 자동 토론을 진행한다. (CommonJS)
const { App, LogLevel } = require("@slack/bolt");
const OpenAI = require("openai");

const REQUIRED = [
  "SLACK_BOT_TOKEN",
  "SLACK_APP_TOKEN",
  "OPENAI_API_KEY",
  "CLAUDE_USER_ID",
  "CHAT_USER_ID",
  "SHARED_AI_USER_ID", // 피클맨·뮤즈스가 함께 쓰는 계정(경제 장관)
];
const missing = REQUIRED.filter((key) => !process.env[key]);
if (missing.length) {
  console.error("[STARTUP ERROR] Missing:", missing.join(", "));
  process.exit(1);
}

const PUBLIC_CHANNEL_ID = "C0CTLBP4XC3"; // #경제-장관들 — 비공개 채널 사용 안 함
const AI = {
  claude: process.env.CLAUDE_USER_ID,
  chat: process.env.CHAT_USER_ID,
  shared: process.env.SHARED_AI_USER_ID,
};
const MODEL = process.env.ANCHOR_MODEL || "gpt-4.1-mini"; // 비용 절감 기본값
const WAIT_MS = 6 * 60 * 1000; // AI 1명당 최대 6분, 초과 시 그 AI만 제외하고 계속
const POLL_MS = 5000;

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
  logLevel: LogLevel.INFO,
});
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const handled = new Set(); // 처리한 트리거 메시지 ts (중복 방지)
let botUserId = null;
let debateChain = Promise.resolve(); // 회의는 한 번에 하나씩 (공유 계정 답변 혼선 방지)

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const clean = (text = "") => text.replace(/<@[A-Z0-9]+>/g, "").trim();

function post(client, text, threadTs) {
  return client.chat.postMessage({
    channel: PUBLIC_CHANNEL_ID,
    text,
    ...(threadTs ? { thread_ts: threadTs } : {}),
  });
}

async function getThread(client, ts) {
  const result = await client.conversations.replies({
    channel: PUBLIC_CHANNEL_ID,
    ts,
    limit: 100,
  });
  return result.messages || [];
}

// 답변 작성자 판별. 공유 계정은 서명으로 구분하되,
// 클로드/Chat sir 계정에서 온 [뮤즈스]·[피클맨] 서명은 인정하지 않는다.
function identify(message) {
  const text = (message.text || "").trim();
  if (message.user === AI.claude) return "claude";
  if (message.user === AI.chat) return "chat";
  if (message.user === AI.shared) {
    if (/^\*{0,2}\s*\[피클맨\]/.test(text)) return "pickleman";
    if (/^\*{0,2}\s*\[뮤즈스\]/.test(text)) return "muse";
  }
  return null;
}

const ROLE = {
  claude: "너는 Claude, 수석 전략 분석관이다. 문제의 본질, 인과관계, 거시 흐름과 구조적 변화를 분석하고 결정적 근거를 제시하라.",
  chat: "너는 Chat sir, 팩트 검증관이다. 수치·날짜·출처를 검증하고 사실과 추론을 구분하라. 검색하지 않았다면 검색했다고 주장하지 마라.",
  pickleman: "너는 피클맨, 반대 심문관이다. 실패 가능성, 손실, 반대 근거와 핵심 위험을 검토하라. 답변은 반드시 [피클맨]으로 시작하라.",
  muse: "너는 뮤즈스, 전략 및 기회 설계관이다. 새로운 관점, 기회, 대안과 실행 전략을 제시하라. 답변은 반드시 [뮤즈스]로 시작하라.",
};

// 요청 ts 이후에 같은 스레드에 올라온 해당 AI의 답변을 기다린다.
// 고유 태그가 붙은 답변을 우선하고, 태그 없는 서명 답변은 짧은 유예 후 폴백으로 인정한다.
// 시간 초과 시 throw 하지 않고 null을 반환해 회의가 계속되게 한다.
async function waitForAnswer(client, rootTs, id, sentTs, tag) {
  const deadline = Date.now() + WAIT_MS;
  let fallback = null;
  let fallbackAt = 0;
  while (Date.now() < deadline) {
    const messages = await getThread(client, rootTs);
    for (const message of messages) {
      if (!message.ts || !message.text) continue;
      if (Number(message.ts) <= Number(sentTs)) continue; // 요청 전 답변 무시
      if (identify(message) !== id) continue;
      if (message.text.includes(tag)) return message.text.trim(); // 태그 일치 최우선
      if (!fallback) {
        fallback = message.text.trim();
        fallbackAt = Date.now();
      }
    }
    // 태그 답변이 뒤늦게 올 수 있어 20초만 기다린 뒤 서명 답변을 인정
    if (fallback && Date.now() - fallbackAt > 20000) return fallback;
    await sleep(POLL_MS);
  }
  if (fallback) return fallback;
  console.log("[AI TIMEOUT]", id);
  return null;
}

async function callAI(client, rootTs, id, prompt, phase) {
  const mention =
    id === "muse"
      ? `<@${AI.shared}> @Muse`
      : `<@${id === "claude" ? AI.claude : id === "chat" ? AI.chat : AI.shared}>`;
  // 공유 계정(피클맨·뮤즈스) 동시 호출 시 답변 혼선을 막는 고유 태그
  const tag = `[REQ:${id}-${phase}-${Math.random().toString(36).slice(2, 8)}]`;
  const taggedPrompt = `${prompt}\n- 답변 맨 앞 서명 뒤에 이 태그를 그대로 포함하라: ${tag}`;
  const sent = await post(client, `${mention}\n${taggedPrompt}`, rootTs);
  console.log("[AI REQUEST]", id, tag, sent.ts);
  const answer = await waitForAnswer(client, rootTs, id, sent.ts, tag);
  console.log(answer ? "[AI ANSWER]" : "[AI MISSING]", id);
  return answer;
}

async function runRound(client, rootTs, topic, phase, previous) {
  const limit = phase === 1 ? 350 : 150;
  const phaseText =
    phase === 1
      ? "독립적으로 최초 분석을 수행하라."
      : `앞선 의견을 검토하고 새로운 쟁점만 제시하라. 기존 의견을 반복하지 마라. 새로운 쟁점이 없다면 추가 쟁점 없다고 답하라.\n\n앞선 의견:\n${previous}`;
  const promptFor = (id) =>
    `[STAGE:${phase === 1 ? "ANALYSIS" : "CROSSCHECK"}]\n\n주제:\n${topic}\n\n역할:\n${ROLE[id]}\n\n지시:\n${phaseText}\n\n출력 규칙:\n- 핵심 내용만 작성\n- 사실과 추론 구분\n- 근거 없는 수치 금지\n- 최대 ${limit}자`;

  // 네 명 모두 동시 호출. 공유 계정은 고유 태그로 답변을 구분한다.
  const ids = ["claude", "chat", "pickleman", "muse"];
  const answers = await Promise.all(
    ids.map((id) => callAI(client, rootTs, id, promptFor(id), phase).catch(() => null))
  );
  return Object.fromEntries(ids.map((id, i) => [id, answers[i]]));
}

const NAMES = { claude: "Claude", chat: "Chat sir", pickleman: "피클맨", muse: "뮤즈스" };

async function makeFinal(topic, first, second) {
  const present = (obj) =>
    Object.fromEntries(
      Object.entries(obj)
        .filter(([, v]) => v)
        .map(([k, v]) => [k, v.replace(/\[REQ:[^\]]+\]/g, "").trim()])
    );
  const missingNames = Object.keys(NAMES).filter((id) => !first[id] && !second[id]);
  const prompt = `너는 SUPER ANCHOR, 최종 판단을 내리는 총괄 의장이다.

[주제]
${topic}

[1차 독립 분석]
${JSON.stringify(present(first))}

[2차 교차 검증]
${JSON.stringify(present(second))}

다수결이 아니라 근거와 논리로 판단하라. 확인되지 않은 내용을 사실처럼 쓰지 마라.
AI별 의견을 나열하지 마라. 아래 형식으로 500자 이내, 결론만 임팩트 있게 작성하라.
${missingNames.length ? `미참여: ${missingNames.map((id) => NAMES[id]).join(", ")} — 신뢰도에 반영하라.` : ""}

⚓ 최종 결론: (한 문장)
근거: 1) … 2) … 3) …
리스크: …
실행: …
신뢰도: 높음/보통/낮음 (이유 한 줄)`;

  const response = await openai.responses.create({
    model: MODEL,
    input: prompt,
    max_output_tokens: 600, // 비용·길이 상한
  });
  const answer = response.output_text?.trim();
  if (!answer) throw new Error("Anchor final answer is empty");
  return answer;
}

async function runDebate(client, rootTs, topic) {
  await post(client, `⚓ 회의 시작 — ${topic}`, rootTs);
  const first = await runRound(client, rootTs, topic, 1);
  const second = await runRound(
    client,
    rootTs,
    topic,
    2,
    JSON.stringify(Object.fromEntries(Object.entries(first).filter(([, v]) => v)))
  );
  const finalText = await makeFinal(topic, first, second);
  await post(client, finalText, rootTs);
  console.log("[DEBATE COMPLETE]", rootTs);
}

// 트리거 공통 처리: 중복 방지 + 회의 직렬화
function enqueueDebate(client, event, topic) {
  if (!event.ts || handled.has(event.ts) || !topic) return;
  handled.add(event.ts);
  const rootTs = event.thread_ts || event.ts;
  debateChain = debateChain.then(async () => {
    try {
      await runDebate(client, rootTs, topic);
    } catch (error) {
      console.error("[DEBATE ERROR]", error);
      await post(client, `⚠️ 회의 중 오류가 발생했습니다.\n${error.message}`, rootTs).catch(() => {});
    }
  });
}

// 1) 사용자 질문: 공개 채널에서 Anchor를 멘션
app.event("app_mention", async ({ event, client }) => {
  if (event.channel !== PUBLIC_CHANNEL_ID) return;
  if (event.bot_id || event.subtype) return; // 봇 멘션으로는 회의 시작 안 함
  enqueueDebate(client, event, clean(event.text));
});

// 2) 자율회의: "[자율회의] 주제" 형식 메시지 (사용자 또는 뮤즈스 cron이 게시)
//    예) [자율회의] 내일 코스피 방향과 핵심 변수
app.event("message", async ({ event, client }) => {
  if (event.channel !== PUBLIC_CHANNEL_ID) return;
  if (event.subtype) return;
  if (botUserId && event.user === botUserId) return; // 자기 메시지 무시
  const text = (event.text || "").trim();
  const match = text.match(/^(?:\*{0,2}\s*\[뮤즈스\]\s*)?\[자율회의\]\s*(.+)$/s);
  if (!match) return;
  // 자율회의 트리거는 사용자 본인 또는 공유 계정(뮤즈스 cron)만 허용
  if (event.user !== AI.shared && event.bot_id) return;
  enqueueDebate(client, event, clean(match[1]));
});

(async () => {
  try {
    await app.start();
    const auth = await app.client.auth.test();
    botUserId = auth.user_id;
    console.log("================================");
    console.log("SUPER ANCHOR RUNNING (public thread mode)");
    console.log("Anchor:", botUserId);
    console.log("Channel:", PUBLIC_CHANNEL_ID);
    console.log("Model:", MODEL);
    console.log("================================");
  } catch (error) {
    console.error("[STARTUP ERROR]", error);
    process.exit(1);
  }
})();
