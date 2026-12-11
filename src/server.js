require("dotenv").config();

const app = require("./app");
require("./bots/telegramBot");
require("./bots/adminBot");

const { createSimulators } = require("./workers/simulatorSetup");
const { startSimulatorScheduler } = require("./workers/simulatorWorker");
const { startGameScheduler } = require("./workers/matchScheduler");
const { startTournamentSetup } = require("./workers/tournamentWorker");
const { ensureBoardCatalog } = require("./services/boardCatalog");

const PORT = Number(process.env.PORT || 3000);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

app.listen(PORT, () => {
  console.log("Bingo Champions running on port " + PORT);

  // Ensure the permanent 1–200 cartela catalog exists before Play Bingo uses it.
  (async () => {
    try {
      await ensureBoardCatalog();
    } catch (error) {
      console.error("Permanent cartela catalog initialization failed:", error);
    }
  })();

  // Tournament assignment remains independent from simulator initialization.
  try {
    startTournamentSetup();
    console.log("Tournament assignment scheduler started.");
  } catch (error) {
    console.error("Tournament assignment scheduler failed to start:", error);
  }

  // Fund simulator accounts before starting their registration worker.
  (async () => {
    try {
      const simulatorSetup = await createSimulators();
      console.log("Simulator setup result:", simulatorSetup);
      startSimulatorScheduler();
      console.log("Simulator registration scheduler started.");
    } catch (error) {
      console.error("Simulator initialization failed:", error);
    }
  })();

  // Match scheduling remains independent from simulator setup.
  try {
    startGameScheduler();
    console.log("Bingo game scheduler started.");
  } catch (error) {
    console.error("Bingo game scheduler failed to start:", error);
  }
});
