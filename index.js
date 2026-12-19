
const { App } = require("@slack/bolt");

const app = new App({
  token: process.env.SLACK_BOT_TOKEN,
  appToken: process.env.SLACK_APP_TOKEN,
  socketMode: true,
});

// 슈퍼 앵커가 직접 호출된 경우에만 응답
app.event("app_mention", async ({ event, client }) => {
  try {
    const prompt = event.text
      .replace(/<@[A-Z0-9]+>/g, "")
      .trim();

    if (!prompt) {
      await client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.ts,
        text: "분석할 주제를 함께 입력해 주세요."
      });
      return;
    }

    await client.chat.postMessage({
      channel: event.channel,
      thread_ts: event.ts,
      text:
        "⚓ 슈퍼 앵커가 주제를 접수했습니다.\n\n" +
        "📌 주제: " + prompt + "\n\n" +
        "다음 단계에서 Claude sir, Chat sir, Pickleman, Muse의 분석을 연결하겠습니다."
    });
  } catch (error) {
    console.error("Slack 오류:", error);
  }
});

(async () => {
  await app.start();
  console.log("⚓ Super Anchor is running!");
})();
