require("dotenv").config();

const app = require("./app");
require("./bots/telegramBot");
require("./bots/adminBot");

const { db } = require("./config/firebase");
const { recoverPendingTransfers } = require("./services/p2pTransferProcessor");

const { createSimulators } = require("./workers/simulatorSetup");
const { startSimulatorScheduler } = require("./workers/simulatorWorker");
const { startGameScheduler } = require("./workers/matchScheduler");
const { startTournamentSetup } = require("./workers/tournamentWorker");

const PORT = Number(process.env.PORT || 3000);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

app.listen(PORT, () => {
  console.log("Bingo Champions running on port " + PORT);

  const recoverWalletTransfers = () => {
    recoverPendingTransfers(db).catch(error => {
      console.error("Wallet transfer recovery cycle failed:", error.message);
    });
  };
  recoverWalletTransfers();
  const walletTransferRecoveryTimer = setInterval(recoverWalletTransfers, 60 * 1000);
  walletTransferRecoveryTimer.unref();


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
