const { createApp } = require("./app");
const { startTournamentLifecycle } = require("./domain/tournament/tournamentLifecycle");
const { startMatchScheduler } = require("./domain/matches/matchScheduler");
const { startGameEngineScheduler } = require("./domain/matches/gameEngineScheduler");

const PORT = Number(process.env.PORT || 3000);

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error("PORT must be a valid TCP port.");
}

const app = createApp();

app.listen(PORT, () => {
  console.log("Bingo Champions clean server listening on port " + PORT);
  startTournamentLifecycle();
  startMatchScheduler();
  startGameEngineScheduler();
});
