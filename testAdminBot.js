const TelegramBot = require("node-telegram-bot-api");

const TOKEN = process.env.TEST_ADMIN_BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID ? String(process.env.ADMIN_ID) : "";

if (!TOKEN || !ADMIN_ID) {
  console.log("Test admin bot not started: TEST_ADMIN_BOT_TOKEN or ADMIN_ID is missing.");
} else {
  const bot = new TelegramBot(TOKEN, { polling: true });
  bot.setMyCommands([
    { command: "testmatch", description: "Create an isolated simulator test match" }
  ]).catch(error => console.error("Test admin commands setup failed:", error.message));

  bot.onText(/^\\/testmatch(?:@\\w+)?$/, async msg => {
    if (!msg.from || String(msg.from.id) !== ADMIN_ID ||
        msg.chat.type !== "private" || String(msg.chat.id) !== ADMIN_ID) return;

    try {
      const { createIsolatedTestMatch } = require("./testMatchScheduler");
      const match = await createIsolatedTestMatch();
      const baseUrl = String(process.env.PUBLIC_APP_URL || "").replace(/\\/+$/, "");
      await bot.sendMessage(
        msg.chat.id,
        "TEST MATCH CREATED\\n\\n" +
        "ID: " + match.testId + "\\n" +
        "Players: " + match.playerCount + " simulator accounts\\n" +
        "Entry fee: 0 Br\\nPrize payout: disabled\\nWallet changes: disabled\\n\\n" +
        "Watch: " + baseUrl + "/test-watch.html?id=" + encodeURIComponent(match.testId)
      );
    } catch (error) {
      console.error("Isolated test match creation failed:", error);
      await bot.sendMessage(msg.chat.id, "Test match was not created: " + error.message);
    }
  });

  bot.on("polling_error", error => console.error("Test admin bot polling error:", error.message));
  console.log("Separate test-only admin bot started.");
}
