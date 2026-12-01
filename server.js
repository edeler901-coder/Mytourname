require("dotenv").config();

const express = require("express");
const cors = require("cors");
const path = require("path");

const { db } = require("./firebase");
const { getPlayerDisplayName } = require("./playerNames");
const { router: registrationRouter } = require("./registration");
const { requireTelegramAuth } = require("./telegramAuth");

const { createSimulators } = require("./createSimulators");

const {
  startSimulatorScheduler
} = require("./simulatorScheduler");

const {
  startGameScheduler
} = require("./gameScheduler");

const {
  getMatchState,
  getBoardSelectionState,
  selectBoard,
  getPlayerCard,
  setPlayerMark,
  claimWinner
} = require("./gameEngine");

const {
  startTournamentSetup
} = require("./tournamentSetup");

require("./bot");
require("./adminBot");

const {
  ENTRY_FEE,
  TOTAL_GROUPS,
  PRIZE_SPLIT
} = require("./tournament");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Frontend
app.use(express.static(path.join(__dirname, "public")));

// Tournament registration
app.use("/api/tournament", registrationRouter);

// Health check
app.get("/api/health", (req, res) => {
  res.json({
    status: "online",
    server: "Bingo Champions",
    time: new Date().toISOString()
  });
});

// Tournament settings and live registration statistics
app.get("/api/tournament/settings", async (req, res) => {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Addis_Ababa",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());

    const date = {};
    parts.forEach(part => {
      date[part.type] = part.value;
    });

    const today = `${date.year}-${date.month}-${date.day}`;
    const [year, month, day] = today.split("-").map(Number);
    const tournamentDate = new Date(
      Date.UTC(year, month - 1, day + 1)
    ).toISOString().slice(0, 10);

    const registrationsSnapshot = await db
      .ref(`tournaments/${tournamentDate}/registrations`)
      .once("value");

    const registrations = registrationsSnapshot.val() || {};
    const confirmedRegistrations = Object.values(registrations).filter(
      registration => registration && registration.status === "registered"
    );
    const registeredPlayers = confirmedRegistrations.length;
    const entryFee = Number(
      (await db.ref(`tournaments/${tournamentDate}/entryFee`).once("value")).val() || ENTRY_FEE
    );
    const grossContributions = confirmedRegistrations.reduce(
      (total, registration) => total + Number(registration.entryFee || entryFee),
      0
    );
    const simulatorPlayers = confirmedRegistrations.filter(
      registration => registration.isSimulator === true
    ).length;
    // Public prize pool displays 100% of all collected entry fees.
    // The house commission is handled separately and is not deducted here.
    const prizePool = grossContributions;

    return res.json({
      entryFee,
      totalGroups: TOTAL_GROUPS,
      prizeSplit: PRIZE_SPLIT,
      tournamentDate,
      registeredPlayers,
      simulatorPlayers,
      humanPlayers: registeredPlayers - simulatorPlayers,
      grossContributions,
      prizePool
    });
  } catch (error) {
    console.error("Tournament stats error:", error);
    return res.status(500).json({
      error: "Unable to load tournament statistics."
    });
  }
});


 
// Public daily winners archive. Only confirmed Grand Final and third-place results are shown.
app.get("/api/tournament/daily-winners", async (req, res) => {
  try {
    const tournamentsSnapshot = await db.ref("tournaments")
      .orderByKey().limitToLast(60).once("value");
    const tournaments = tournamentsSnapshot.val() || {};
    const dates = Object.keys(tournaments).sort().reverse();
    const results = [];

    async function resolveName(player) {
      return getPlayerDisplayName(player);
    }

    for (const date of dates) {
      const tournament = tournaments[date] || {};
      const rounds = tournament.bracket && tournament.bracket.rounds || {};
      const finalEntry = rounds.final && Object.values(rounds.final.matches || {})[0];
      const thirdEntry = rounds.thirdPlace && Object.values(rounds.thirdPlace.matches || {})[0];
      if (!finalEntry || !thirdEntry || !finalEntry.matchId || !thirdEntry.matchId) continue;

      const [finalSnap, thirdSnap] = await Promise.all([
        db.ref("tournaments/" + date + "/matches/" + finalEntry.matchId).once("value"),
        db.ref("tournaments/" + date + "/matches/" + thirdEntry.matchId).once("value")
      ]);
      const finalMatch = finalSnap.val();
      const thirdMatch = thirdSnap.val();
      if (!finalMatch || finalMatch.status !== "completed" || !finalMatch.winner ||
          !thirdMatch || thirdMatch.status !== "completed" || !thirdMatch.winner) continue;

      const finalPlayers = finalEntry.players || [];
      const thirdPlayers = thirdEntry.players || [];
      const firstId = String(finalMatch.winner.telegramId);
      const thirdId = String(thirdMatch.winner.telegramId);
      const first = finalPlayers.find(p => String(p.telegramId) === firstId);
      const second = finalPlayers.find(p => String(p.telegramId) !== firstId);
      const third = thirdPlayers.find(p => String(p.telegramId) === thirdId);
      const fourth = thirdPlayers.find(p => String(p.telegramId) !== thirdId);
      if (!first || !second || !third || !fourth) continue;

      const registrations = Object.values(tournament.registrations || {})
        .filter(entry => entry && entry.status === "registered");
      const grossPot = Number(tournament.settlement && tournament.settlement.grossPot) ||
        registrations.reduce((sum, entry) =>
          sum + Number(entry.entryFee || tournament.entryFee || ENTRY_FEE), 0);
      const savedAmounts = tournament.settlement && tournament.settlement.amounts || {};
      const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
      const amounts = {
        first: Number.isFinite(Number(savedAmounts.first)) ? Number(savedAmounts.first) : money(grossPot * 0.50),
        second: Number.isFinite(Number(savedAmounts.second)) ? Number(savedAmounts.second) : money(grossPot * 0.30),
        third: Number.isFinite(Number(savedAmounts.third)) ? Number(savedAmounts.third) : money(grossPot * 0.10),
        fourth: 0
      };
      const [firstName, secondName, thirdName, fourthName] = await Promise.all([
        resolveName(first), resolveName(second), resolveName(third), resolveName(fourth)
      ]);
      results.push({
        tournamentDate: date,
        places: [
          { place: 1, name: firstName, amount: amounts.first },
          { place: 2, name: secondName, amount: amounts.second },
          { place: 3, name: thirdName, amount: amounts.third },
          { place: 4, name: fourthName, amount: amounts.fourth }
        ]
      });
      if (results.length >= 30) break;
    }

    return res.json({ success: true, winners: results });
  } catch (error) {
    console.error("Daily winners lookup failed:", error);
    return res.status(500).json({ success: false, error: "Unable to load daily winners." });
  }
});

// Public live bracket data for the Mini App.
app.get("/api/tournament/brackets", async (req, res) => {
  try {
    let tournamentDate = getCurrentTournamentDate();
    let snapshot = await db.ref("tournaments/" + tournamentDate).once("value");
    let tournament = snapshot.val();

    // Before today's tournament has been assigned, show tomorrow's registration.
    if (!tournament || !tournament.groups) {
      const [year, month, day] = tournamentDate.split("-").map(Number);
      tournamentDate = new Date(Date.UTC(year, month - 1, day + 1))
        .toISOString().slice(0, 10);
      snapshot = await db.ref("tournaments/" + tournamentDate).once("value");
      tournament = snapshot.val();
    }

    if (!tournament) {
      return res.json({
        success: true,
        tournamentDate,
        status: "not_created",
        groups: [],
        rounds: {}
      });
    }

    // Read all match states together instead of issuing one Firebase read per match.
    const matchesSnapshot = await db.ref(
      "tournaments/" + tournamentDate + "/matches"
    ).once("value");
    const matchesById = matchesSnapshot.val() || {};

    // Resolve each player's display name once per request, even if they appear
    // in more than one bracket entry. Bracket reads must never mutate accounts.
    const displayNameCache = new Map();
    async function getBracketPlayerName(player) {
      if (!player) return "Player";
      const playerId = String(
        player.telegramId || player.playerId || player.id || ""
      );

      if (!playerId) {
        return String(
          player.displayName || player.firstName || player.first_name || "Player"
        );
      }

      if (!displayNameCache.has(playerId)) {
        const lookup = (async () => {
          if (player.isSimulator === true) {
            const accountSnapshot = await db.ref(
              "simulators/" + playerId
            ).once("value");
            const account = accountSnapshot.val() || {};
            const number = Number(account.simulatorNumber);
            const baseName = String(
              account.displayName || account.username ||
              player.displayName || player.username || "Simulator"
            ).trim();
            return Number.isInteger(number) && number >= 1000 && number <= 9999
              ? baseName + " " + String(number).padStart(4, "0")
              : baseName;
          }

          const profileSnapshot = await db.ref(
            "players/" + playerId
          ).once("value");
          const profile = profileSnapshot.val() || {};
          const registeredName = String(
            profile.displayName || player.displayName ||
            (profile.username ? "@" + String(profile.username).replace(/^@/, "") : null) ||
            (player.username ? "@" + String(player.username).replace(/^@/, "") : null) ||
            profile.firstName || profile.first_name ||
            player.firstName || player.first_name || "Player"
          ).trim();
          const phoneNumber = String(profile.phoneNumber || "").replace(/\D/g, "");
          if (profile.phoneVerified === true && phoneNumber.length >= 4) {
            return registeredName.replace(/\s+\d{4}$/, "").trim() +
              " " + phoneNumber.slice(-4);
          }
          return registeredName;
        })();
        displayNameCache.set(playerId, lookup);
      }

      return displayNameCache.get(playerId);
    }

    async function summarize(entry, defaultLabel) {
      const match = matchesById[entry.matchId] || {};
      const entryPlayers = entry.players || [];
      const players = await Promise.all(entryPlayers.map(async player => ({
        name: await getBracketPlayerName(player),
        isSimulator: player.isSimulator === true
      })));
      const winnerId = match.winner
        ? String(match.winner.telegramId)
        : null;
      const winnerIndex = winnerId
        ? entryPlayers.findIndex(player =>
            String(player.telegramId || player.playerId || player.id || "") === winnerId)
        : -1;

      return {
        matchId: entry.matchId,
        label: entry.roundLabel || defaultLabel,
        matchNumber: entry.matchNumber || null,
        scheduledAt: entry.scheduledAt || null,
        status: match.status || entry.status || "scheduled",
        players,
        winner: winnerIndex >= 0
          ? (players[winnerIndex] || {}).name ||
            (entryPlayers[winnerIndex].isSimulator ? "Simulator" : "Player")
          : null
      };
    }

    const groups = await Promise.all(
      Object.values(tournament.groups || {}).map(async group => {
        const summary = await summarize(group, "GROUP " + group.groupNumber);
        return {
          groupNumber: group.groupNumber,
          matchId: summary.matchId,
          status: summary.status,
          playerCount: summary.players.length,
          players: summary.players,
          winner: summary.winner,
          scheduledAt: summary.scheduledAt
        };
      })
    );

    const rounds = {};
    const savedRounds = tournament.bracket?.rounds || {};
    for (const [key, stage] of Object.entries(savedRounds)) {
      // Firebase object keys are not match-order keys. Always return
      // knockout matches in their explicit 1, 2, 3... matchNumber order.
      const orderedMatches = Object.values(stage.matches || {}).sort(
        (a, b) => Number(a.matchNumber || 0) - Number(b.matchNumber || 0)
      );

      rounds[key] = {
        label: stage.label,
        status: stage.status || "scheduled",
        matches: await Promise.all(
          orderedMatches.map(entry => summarize(entry, stage.label))
        )
      };
    }

    return res.json({
      success: true,
      tournamentDate,
      status: tournament.status || "scheduled",
      groups,
      rounds
    });
  } catch (error) {
    console.error("Tournament bracket lookup failed:", error);
    return res.status(500).json({
      success: false,
      error: "Unable to load tournament brackets."
    });
  }
});

app.get("/api/tournament/matches/:matchId/live", async (req, res) => {
  try {
    const matchId = String(req.params.matchId || "");
    if (!matchId || matchId.length > 200) {
      return res.status(400).json({ success: false, error: "Invalid match ID." });
    }

    const tournamentDate = getCurrentTournamentDate();
    const matchSnapshot = await db
      .ref("tournaments/" + tournamentDate + "/matches/" + matchId)
      .once("value");
    const state = matchSnapshot.val();

    if (!state) {
      return res.status(404).json({ success: false, error: "Match not found." });
    }

    const drawnNumbers = Array.isArray(state.drawnNumbers) ? state.drawnNumbers : [];
    const playerBoards = state.boardSelection?.playerBoards || {};
    const participants = Array.isArray(state.players) ? state.players : [];

    // WATCH LIVE is read-only. Resolve names with ordinary reads only:
    // getPlayerDisplayName() may run a transaction to initialize simulator IDs,
    // which must never happen on a frequently refreshed spectator endpoint.
    const nameReads = new Map();
    const boardReads = new Map();

    function readPlayerName(player) {
      const playerId = String(player.telegramId || player.playerId || player.id || "");
      if (!playerId) {
        return Promise.resolve(String(
          player.displayName || player.firstName || player.first_name || "Player"
        ));
      }
      if (!nameReads.has(playerId)) {
        const lookup = (async () => {
          if (player.isSimulator === true) {
            const accountSnapshot = await db.ref("simulators/" + playerId).once("value");
            const account = accountSnapshot.val() || {};
            const number = Number(account.simulatorNumber);
            const baseName = String(
              account.displayName || account.username ||
              player.displayName || player.username || "Simulator"
            ).trim();
            return Number.isInteger(number) && number >= 1000 && number <= 9999
              ? baseName + " " + String(number).padStart(4, "0")
              : baseName;
          }

          const profileSnapshot = await db.ref("players/" + playerId).once("value");
          const profile = profileSnapshot.val() || {};
          const registeredName = String(
            profile.displayName || player.displayName ||
            (profile.username ? "@" + String(profile.username).replace(/^@/, "") : null) ||
            (player.username ? "@" + String(player.username).replace(/^@/, "") : null) ||
            profile.firstName || profile.first_name ||
            player.firstName || player.first_name || "Player"
          ).trim();
          const phoneNumber = String(profile.phoneNumber || "").replace(/\D/g, "");
          return profile.phoneVerified === true && phoneNumber.length >= 4
            ? registeredName.replace(/\s+\d{4}$/, "").trim() + " " + phoneNumber.slice(-4)
            : registeredName;
        })();
        nameReads.set(playerId, lookup);
      }
      return nameReads.get(playerId);
    }

    function readBoard(boardNumber) {
      const key = String(boardNumber);
      if (!boardReads.has(key)) {
        boardReads.set(key, db.ref("gameConfig/boardCatalog/" + key).once("value")
          .then(snapshot => snapshot.val()?.card || null));
      }
      return boardReads.get(key);
    }

    const players = await Promise.all(participants.map(async player => {
      const telegramId = String(player.telegramId || "");
      const boardNumber = Number(playerBoards[telegramId]) || null;
      const [name, card] = await Promise.all([
        readPlayerName(player),
        boardNumber ? readBoard(boardNumber) : Promise.resolve(null)
      ]);
      return {
        name,
        isSimulator: player.isSimulator === true,
        boardNumber,
        card
      };
    }));

    const winnerId = state.winner ? String(state.winner.telegramId || "") : "";
    const winnerIndex = winnerId
      ? participants.findIndex(player => String(player.telegramId || "") === winnerId)
      : -1;
    const winnerBoardNumber = winnerId
      ? Number(playerBoards[winnerId] || state.winner.boardNumber || 0)
      : 0;
    let winner = null;

    if (state.winner) {
      const winnerCard = state.winner.card || (
        winnerBoardNumber ? await readBoard(winnerBoardNumber) : null
      );
      winner = {
        name: winnerIndex >= 0 ? players[winnerIndex].name : (state.winner.displayName || "Winner"),
        boardNumber: winnerBoardNumber || null,
        card: winnerCard
      };
    }

    return res.json({
      success: true,
      match: {
        matchId: state.matchId,
        groupNumber: state.groupNumber,
        roundKey: state.roundKey || null,
        roundLabel: state.roundLabel || null,
        matchNumber: state.matchNumber || null,
        scheduledAt: state.scheduledAt || null,
        status: state.status,
        selectionStartedAt: state.selectionStartedAt || null,
        selectionEndsAt: state.selectionEndsAt || null,
        playerCount: players.length,
        players,
        selectedBoardCount: Object.keys(playerBoards).length,
        drawnNumbers,
        lastCalledNumber: state.lastCalledNumber || null,
        remainingNumbers: state.remainingNumbers,
        winner
      }
    });
  } catch (error) {
    console.error("Public live match lookup failed:", error);
    return res.status(500).json({
      success: false,
      error: "Unable to load this live match."
    });
  }
});


// Authenticated player's profile details.
app.get("/api/player/profile", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);
    const snapshot = await db.ref("players/" + telegramId).once("value");
    const account = snapshot.val();
    if (!account) return res.status(404).json({ success:false, error:"Player account not found." });

    const displayName = await getPlayerDisplayName({
      telegramId,
      displayName: account.displayName,
      username: account.username,
      firstName: req.telegramUser.first_name
    });
    const phone = String(account.phoneNumber || "").replace(/\D/g, "");
    const phoneVerified = account.phoneVerified === true && phone.length >= 4;
    const changedAt = Number(account.displayNameChangedAt || 0);
    return res.json({
      success:true,
      telegramId,
      displayName,
      phoneVerified,
      maskedPhone: phone.length >= 4 ? "•••• " + phone.slice(-4) : "",
      balance: Number(account.balance || 0),
      gamesPlayed: Number(account.gamesPlayed || 0),
      gamesWon: Number(account.gamesWon || 0),
      canChangeNameAt: changedAt ? changedAt + 48 * 60 * 60 * 1000 : 0
    });
  } catch (error) {
    console.error("Player profile lookup failed:", error);
    return res.status(500).json({ success:false, error:"Unable to load profile." });
  }
});

// Update display name; successful changes are limited to once every 48 hours.
app.post("/api/player/profile/name", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);
    const displayName = String(req.body && req.body.displayName || "").trim();
    if (displayName.length < 3 || displayName.length > 7 || /[\u0000-\u001f\u007f]/.test(displayName)) {
      return res.status(400).json({ success:false, error:"Display name must be 3–7 characters." });
    }

    const accountRef = db.ref("players/" + telegramId);
    let rejection = null;
    const now = Date.now();
    const result = await accountRef.transaction(account => {
      rejection = null;
      if (!account) {
        rejection = "Player account not found.";
        return;
      }
      const previousName = String(account.displayName || "").trim();
      if (previousName.replace(/\s+\d{4}$/, "") === displayName) return account;
      const changedAt = Number(account.displayNameChangedAt || 0);
      if (changedAt && now < changedAt + 48 * 60 * 60 * 1000) {
        rejection = "You can change your display name once every 48 hours.";
        return;
      }
      account.displayName = displayName;
      account.displayNameChangedAt = now;
      return account;
    });

    if (rejection) {
      return res.status(rejection === "Player account not found." ? 404 : 429)
        .json({ success:false, error:rejection });
    }
    if (!result.committed && !result.snapshot.exists()) {
      return res.status(404).json({ success:false, error:"Player account not found." });
    }
    const updated = result.snapshot.val() || {};
    const fullName = await getPlayerDisplayName({
      telegramId,
      displayName: updated.displayName,
      username: updated.username
    });
    return res.json({ success:true, displayName:fullName });
  } catch (error) {
    console.error("Player display name update failed:", error);
    return res.status(500).json({ success:false, error:"Unable to update display name." });
  }
});

// Player wallet
app.get("/api/player/balance", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);

    const snapshot = await db
      .ref(`players/${telegramId}/balance`)
      .once("value");

    const balance = snapshot.val();

    res.json({
      success: true,
      balance: Number.isFinite(balance) ? balance : 0
    });

  } catch (error) {
    console.error("Wallet error:", error);

    res.status(500).json({
      error: "Unable to load wallet balance."
    });
  }
});

// Authenticated player's completed match history.
app.get("/api/player/history", requireTelegramAuth, async (req, res) => {
  try {
    const playerId = String(req.telegramUser.id);
    const accountSnapshot = await db.ref("players/" + playerId).once("value");
    const account = accountSnapshot.val();
    if (!account) return res.status(404).json({ success: false, error: "Player account not found." });

    const results = Object.values(account.matchResults || {})
      .filter(item => item && item.matchId && item.tournamentDate)
      .sort((a, b) => Number(b.completedAt || 0) - Number(a.completedAt || 0))
      .slice(0, 50);

    const history = await Promise.all(results.map(async item => {
      const matchSnapshot = await db.ref(
        "tournaments/" + item.tournamentDate + "/matches/" + item.matchId
      ).once("value");
      const match = matchSnapshot.val() || {};
      const winnerId = match.winner ? String(match.winner.telegramId) : null;
      return {
        tournamentDate: item.tournamentDate,
        matchId: item.matchId,
        roundLabel: match.roundLabel || (match.groupNumber ? "GROUP " + match.groupNumber : "Tournament Match"),
        matchNumber: match.matchNumber || match.groupNumber || null,
        result: item.result,
        status: match.status || "completed",
        isWinner: winnerId === playerId,
        completedAt: Number(item.completedAt || match.completedAt || 0)
      };
    }));

    return res.json({
      success: true,
      gamesPlayed: Number(account.gamesPlayed || 0),
      gamesWon: Number(account.gamesWon || 0),
      history
    });
  } catch (error) {
    console.error("Player history lookup failed:", error);
    return res.status(500).json({ success: false, error: "Unable to load match history." });
  }
});

// Get the authenticated player's tournament assignment
app.get("/api/player/assignment", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);

    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Addis_Ababa",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }).formatToParts(new Date());

    const date = {};
    parts.forEach(part => {
      date[part.type] = part.value;
    });

    const tournamentDate =
      `${date.year}-${date.month}-${date.day}`;

    const snapshot = await db
      .ref(`tournaments/${tournamentDate}/playerAssignments/${telegramId}`)
      .once("value");

    if (!snapshot.exists()) {
      return res.json({
        success: true,
        assigned: false,
        message: "No group assignment found yet."
      });
    }

    const assignment = snapshot.val();
    const matchSnapshot = assignment.matchId
      ? await db.ref(
          `tournaments/${tournamentDate}/matches/${assignment.matchId}`
        ).once("value")
      : null;
    const match = matchSnapshot ? matchSnapshot.val() : null;

    return res.json({
      success: true,
      assigned: true,
      assignment,
      matchStatus: match ? match.status : "scheduled"
    });

  } catch (error) {
    console.error("Assignment lookup error:", error);

    return res.status(500).json({
      error: "Unable to load tournament assignment."
    });
  }
});


/* =====================================
   BINGO GAME ROOM API
===================================== */

function getCurrentTournamentDate() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const date = {};

  parts.forEach(part => {
    date[part.type] = part.value;
  });

  return `${date.year}-${date.month}-${date.day}`;
}

async function getPlayerMatch(telegramId) {
  const tournamentDate = getCurrentTournamentDate();
  const playerId = String(telegramId);

  // Read only this player's assignment instead of downloading the full
  // tournament (groups, brackets, registrations, and player records).
  const assignmentSnapshot = await db
    .ref(`tournaments/${tournamentDate}/playerAssignments/${playerId}`)
    .once("value");

  const assignment = assignmentSnapshot.val();

  if (!assignment || !assignment.matchId) {
    throw new Error("Your match assignment was not found.");
  }

  // The assignment is updated whenever the player advances to a new round.
  // Match state is stored separately under /matches/{matchId}.
  const matchSnapshot = await db
    .ref(`tournaments/${tournamentDate}/matches/${assignment.matchId}`)
    .once("value");

  const group = matchSnapshot.val();

  if (!group || !Array.isArray(group.players) ||
      !group.players.some(player =>
        String(player.telegramId) === playerId
      )) {
    throw new Error("Your assigned match could not be found.");
  }

  return { tournamentDate, group };
}

// Find the player's latest completed match when they have no active assignment.
async function getLatestCompletedPlayerMatch(playerId) {
  const accountSnapshot = await db.ref("players/" + playerId).once("value");
  const account = accountSnapshot.val() || {};
  const results = Object.values(account.matchResults || {})
    .filter(item => item && item.matchId && item.tournamentDate)
    .sort((a, b) => Number(b.completedAt || 0) - Number(a.completedAt || 0));

  for (const item of results) {
    const matchSnapshot = await db
      .ref("tournaments/" + item.tournamentDate + "/matches/" + item.matchId)
      .once("value");
    const match = matchSnapshot.val();
    if (!match || !Array.isArray(match.players) ||
        !match.players.some(player => String(player.telegramId) === playerId)) {
      continue;
    }

    const winnerId = match.winner ? String(match.winner.telegramId || "") : "";
    const winnerPlayer = winnerId
      ? match.players.find(player => String(player.telegramId) === winnerId)
      : null;
    const winnerName = winnerPlayer
      ? await getPlayerDisplayName(winnerPlayer)
      : (match.winner ? match.winner.displayName || "Winner" : null);

    const isWinner = winnerId === playerId;
    return {
      matchId: match.matchId || item.matchId,
      tournamentDate: item.tournamentDate,
      stage: match.roundKey || "preliminary",
      roundLabel: match.roundLabel ||
        (match.groupNumber ? "Preliminary Group " + match.groupNumber : "Tournament Match"),
      groupNumber: match.groupNumber || null,
      matchNumber: match.matchNumber || match.groupNumber || null,
      status: "completed",
      result: isWinner ? "won" : "lost",
      scheduledAt: match.scheduledAt ? new Date(match.scheduledAt).getTime() : null,
      boardNumber: null,
      winner: winnerId ? {
        displayName: winnerName || "Winner",
        boardNumber: match.winner.boardNumber || null,
        isYou: isWinner
      } : null,
      drawnNumbers: Array.isArray(match.drawnNumbers) ? match.drawnNumbers : [],
      countdown: { phase: null, targetAt: null, remainingMs: null }
    };
  }

  return null;
}

// Authenticated My Matches endpoint for the active Render server.
app.get("/api/matches/my", requireTelegramAuth, async (req, res) => {
  try {
    const playerId = String(req.telegramUser.id);
    const tournamentDate = getCurrentTournamentDate();
    const assignmentSnapshot = await db
      .ref("tournaments/" + tournamentDate + "/playerAssignments/" + playerId)
      .once("value");
    const assignment = assignmentSnapshot.val();

    if (!assignment || !assignment.matchId) {
      const completedMatch = await getLatestCompletedPlayerMatch(playerId);
      return res.json({
        success: true,
        tournamentDate,
        serverNow: Date.now(),
        matches: completedMatch ? [completedMatch] : []
      });
    }

    const matchSnapshot = await db
      .ref("tournaments/" + tournamentDate + "/matches/" + assignment.matchId)
      .once("value");
    const match = matchSnapshot.val();

    if (!match || !Array.isArray(match.players) ||
        !match.players.some(player => String(player.telegramId) === playerId)) {
      const completedMatch = await getLatestCompletedPlayerMatch(playerId);
      return res.json({
        success: true,
        tournamentDate,
        serverNow: Date.now(),
        matches: completedMatch ? [completedMatch] : []
      });
    }

    const status = String(match.status || "scheduled").toLowerCase();
    const scheduledAt = match.scheduledAt
      ? new Date(match.scheduledAt).getTime()
      : null;
    const boardSelectionEndsAt = Number(match.selectionEndsAt || 0) || null;
    const lastCalledAt = Number(match.lastCalledNumber && match.lastCalledNumber.calledAt || 0);
    const nextDrawAt = status === "in_progress"
      ? (lastCalledAt || Number(match.startedAt || match.boardsLockedAt || 0) || Date.now()) + 5000
      : null;
    const playerBoard = match.boardSelection &&
      match.boardSelection.playerBoards
      ? match.boardSelection.playerBoards[playerId] || null
      : null;

    let countdownPhase = null;
    let countdownTargetAt = null;
    if (status === "scheduled" && Number.isFinite(scheduledAt)) {
      countdownPhase = "match_starts";
      countdownTargetAt = scheduledAt;
    } else if (status === "board_selection" && boardSelectionEndsAt) {
      countdownPhase = "board_selection_ends";
      countdownTargetAt = boardSelectionEndsAt;
    } else if (status === "in_progress" && nextDrawAt) {
      countdownPhase = "next_number";
      countdownTargetAt = nextDrawAt;
    }

    const winnerPlayer = match.winner
      ? match.players.find(player =>
          String(player.telegramId) === String(match.winner.telegramId)
        )
      : null;
    const winnerName = match.winner
      ? (winnerPlayer ? await getPlayerDisplayName(winnerPlayer) : "Winner")
      : null;
    const winnerBoardNumber = match.winner
      ? Number(match.winner.boardNumber || match.boardSelection?.playerBoards?.[String(match.winner.telegramId)] || 0)
      : 0;
    let winnerCard = match.winner && match.winner.card ? match.winner.card : null;
    if (!winnerCard && winnerBoardNumber) {
      const winnerBoardSnapshot = await db
        .ref("gameConfig/boardCatalog/" + winnerBoardNumber)
        .once("value");
      winnerCard = winnerBoardSnapshot.val()?.card || null;
    }

    const now = Date.now();
    const isWinner = Boolean(match.winner && String(match.winner.telegramId) === playerId);
    const playerMatch = {
      matchId: match.matchId,
      tournamentDate,
      stage: match.roundKey || "preliminary",
      roundLabel: match.roundLabel ||
        (match.groupNumber ? "Preliminary Group " + match.groupNumber : "Tournament Match"),
      groupNumber: match.groupNumber || null,
      matchNumber: match.matchNumber || null,
      status,
      result: status === "completed" ? (isWinner ? "won" : "lost") : null,
      scheduledAt: Number.isFinite(scheduledAt) ? scheduledAt : null,
      boardSelectionEndsAt,
      nextDrawAt,
      boardNumber: playerBoard,
      winner: winnerName ? {
        displayName: winnerName,
        boardNumber: winnerBoardNumber || null,
        card: winnerCard,
        isYou: isWinner
      } : null,
      drawnNumbers: Array.isArray(match.drawnNumbers) ? match.drawnNumbers : [],
      countdown: {
        phase: countdownPhase,
        targetAt: countdownTargetAt,
        remainingMs: countdownTargetAt
          ? Math.max(0, countdownTargetAt - now)
          : null
      }
    };

    return res.json({
      success: true,
      tournamentDate,
      serverNow: now,
      matches: [playerMatch]
    });
  } catch (error) {
    console.error("My matches lookup failed:", error);
    return res.status(500).json({
      success: false,
      error: "Unable to load your matches."
    });
  }
});

// Load player's game room
app.get("/api/player/match", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);

    const { tournamentDate, group } =
      await getPlayerMatch(telegramId);

    const state = await getMatchState(
      tournamentDate,
      group.matchId
    );

    if (!state) {
      return res.json({
        success: true,
        ready: false,
        message: "Your match is being prepared."
      });
    }

    const selection = await getBoardSelectionState(
      tournamentDate,
      group.matchId,
      telegramId
    );

    let card = null;

    if (selection.selectedBoardNumber) {
      card = await getPlayerCard(
        tournamentDate,
        group.matchId,
        telegramId
      );
    }

    return res.json({
      success: true,
      ready: true,
      playerName: await getPlayerDisplayName({
        telegramId,
        isSimulator: false,
        firstName: req.telegramUser.first_name,
        username: req.telegramUser.username
      }),
      match: {
        matchId: state.matchId,
        groupNumber: state.groupNumber,
        roundKey: state.roundKey,
        roundLabel: state.roundLabel,
        matchNumber: state.matchNumber,
        scheduledAt: state.scheduledAt,
        status: state.status,
        selectionStartedAt: state.selectionStartedAt,
        selectionEndsAt: state.selectionEndsAt,
        playerCount: Array.isArray(state.players)
          ? state.players.length
          : 0,
        selectedBoardCount: state.selectedBoardCount,
        drawnNumbers: state.drawnNumbers,
        lastCalledNumber: state.lastCalledNumber,
        remainingNumbers: state.remainingNumbers,
        winner: state.winner
      },
      selection,
      card
    });

  } catch (error) {
    console.error("Game room error:", error);

    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// Select or change player's board
app.post("/api/player/select-board", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);
    const boardNumber = Number(req.body.boardNumber);

    const { tournamentDate, group } =
      await getPlayerMatch(telegramId);

    await selectBoard(
      tournamentDate,
      group.matchId,
      telegramId,
      boardNumber
    );

    const selection = await getBoardSelectionState(
      tournamentDate,
      group.matchId,
      telegramId
    );

    return res.json({
      success: true,
      selection
    });

  } catch (error) {
    console.error("Board selection error:", error);

    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});

// Save a real player's manual board mark. Spectators cannot access this route.
app.post("/api/player/mark", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);
    const number = Number(req.body.number);
    const marked = req.body.marked === true;
    const { tournamentDate, group } = await getPlayerMatch(telegramId);
    const markedNumbers = await setPlayerMark(
      tournamentDate, group.matchId, telegramId, number, marked
    );
    return res.json({ success: true, markedNumbers });
  } catch (error) {
    console.error("Player mark error:", error);
    return res.status(400).json({ success: false, error: error.message });
  }
});

// Claim Bingo
app.post("/api/player/claim-bingo", requireTelegramAuth, async (req, res) => {
  try {
    const telegramId = String(req.telegramUser.id);

    const { tournamentDate, group } =
      await getPlayerMatch(telegramId);

    const winner = await claimWinner(
      tournamentDate,
      group.matchId,
      telegramId
    );

    return res.json({
      success: true,
      winner
    });

  } catch (error) {
    console.error("Bingo claim error:", error);

    return res.status(400).json({
      success: false,
      error: error.message
    });
  }
});


// Secure SMS forwarder endpoint. The phone app must send JSON with { "message": "full SMS text" }
// and the header x-forwarder-secret matching SMS_FORWARDER_SECRET in Render.
function parseIncomingPaymentSms(message) {
  const text = String(message || "").trim();
  if (!text || text.length > 5000) return null;

  const idMatches = [...text.matchAll(/\b(?:[A-Z0-9]{8,24})\b/gi)].filter(match => {
    const token = match[0];
    return /[A-Z]/i.test(token) && /\d/.test(token) || /^\d{10,24}$/.test(token);
  });
  if (!idMatches.length) return null;
  const transactionId = idMatches[idMatches.length - 1][0].toUpperCase();

  // Prefer the final monetary-looking number before the transaction date.
  // This avoids interpreting the later account-balance figure as the payment amount.
  const dateMatch = text.match(/(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/);
  const beforeDate = dateMatch ? text.slice(0, dateMatch.index) : text;
  const numberMatches = [...beforeDate.matchAll(/(?:^|[^\d*])([0-9]{1,3}(?:,[0-9]{3})*(?:\.[0-9]{1,2})?|[0-9]+(?:\.[0-9]{1,2})?)(?![\d*])/g)];
  if (!numberMatches.length) return null;
  const amount = Number(numberMatches[numberMatches.length - 1][1].replace(/,/g, ""));
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) return null;

  let transactionTime = null;
  if (dateMatch) {
    const day = Number(dateMatch[1]);
    const month = Number(dateMatch[2]);
    const year = Number(dateMatch[3]);
    const hour = Number(dateMatch[4]);
    const minute = Number(dateMatch[5]);
    const second = Number(dateMatch[6] || 0);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12 &&
        hour <= 23 && minute <= 59 && second <= 59) {
      // SMS timestamps are local Ethiopia time (UTC+3).
      transactionTime = Date.UTC(year, month - 1, day, hour - 3, minute, second);
    }
  }
  return { transactionId, amount, transactionTime };
}

app.post(["/api/sms/incoming", "/api/sms/incoming/:secret"], async (req, res) => {
  try {
    const expectedSecret = process.env.SMS_FORWARDER_SECRET;
    const suppliedSecret = req.params.secret || req.get("x-forwarder-secret");
    if (!expectedSecret || !suppliedSecret || suppliedSecret !== expectedSecret) {
      return res.status(401).json({ success: false, error: "Unauthorized forwarder." });
    }

    const message = req.body && (req.body.message || req.body.text || req.body.sms);
    const now = Date.now();

    // Some forwarder apps send a connection test without an SMS body.
    if (typeof message !== "string" || !message.trim()) {
      return res.json({ success: true, received: false, ping: true, message: "Webhook connection successful." });
    }

    // Save the original SMS first so a parser mismatch never loses the message.
    const rawRef = db.ref("incomingPaymentSmsRaw").push();
    await rawRef.set({
      message: message.trim(),
      receivedAt: now,
      status: "received"
    });

    const parsed = parseIncomingPaymentSms(message);
    if (!parsed) {
      await rawRef.update({ status: "pending_parse" });
      return res.status(202).json({ success: true, received: true, parsed: false, message: "SMS received and saved for parsing." });
    }

    const transactionTime = parsed.transactionTime || now;
    if (transactionTime > now + 5 * 60 * 1000) {
      await rawRef.update({ status: "invalid_future_date", transactionId: parsed.transactionId });
      return res.status(202).json({ success: true, received: true, parsed: false, message: "SMS saved; date needs review." });
    }
    if (now - transactionTime > 72 * 60 * 60 * 1000) {
      await rawRef.update({ status: "expired", transactionId: parsed.transactionId });
      return res.status(202).json({ success: true, received: true, parsed: false, message: "SMS saved but payment is older than 72 hours." });
    }

    const safeId = parsed.transactionId.replace(/[^A-Z0-9_-]/g, "");
    const paymentRef = db.ref("incomingPaymentSms/" + safeId);
    const saved = await paymentRef.transaction(current => {
      if (current) return;
      return {
        transactionId: parsed.transactionId,
        amount: parsed.amount,
        transactionTime,
        receivedAt: now,
        status: "available"
      };
    });

    if (!saved.committed) {
      const existing = saved.snapshot.val() || {};
      await rawRef.update({ status: "duplicate", transactionId: parsed.transactionId });
      if (existing.transactionId === parsed.transactionId &&
          Number(existing.amount) === parsed.amount &&
          existing.status !== "available") {
        return res.status(200).json({ success: true, received: true, duplicate: true, message: "SMS received; transaction was already claimed." });
      }
      return res.status(200).json({ success: true, received: true, duplicate: true, message: "SMS received; transaction ID already exists." });
    }

    await rawRef.update({ status: "parsed", transactionId: parsed.transactionId });
    return res.json({ success: true, received: true, parsed: true, transactionId: parsed.transactionId });
  } catch (error) {
    console.error("Incoming SMS processing failed:", error.message);
    return res.status(500).json({ success: false, error: "Unable to receive incoming SMS." });
  }
});

// Start server
app.listen(PORT, () => {
  console.log(`Bingo Champions running on port ${PORT}`);

  // Start tournament assignment immediately and independently.
  // Simulator setup must never prevent overdue player distribution.
  try {
    startTournamentSetup();
    console.log("Tournament assignment scheduler started.");
  } catch (error) {
    console.error("Tournament assignment scheduler failed to start:", error);
  }

  // Keep simulator setup isolated from tournament assignment.
  (async () => {
    try {
      // Create and safely fund simulator accounts before simulator registration.
      const simulatorSetup = await createSimulators();
      console.log("Simulator account setup result:", simulatorSetup);

      startSimulatorScheduler();
      console.log("Simulator registration scheduler started.");
    } catch (error) {
      console.error("Simulator initialization failed:", error);
    }
  })();

  // Game scheduling is also independent of simulator initialization.
  try {
    startGameScheduler();
    console.log("Bingo game scheduler started.");
  } catch (error) {
    console.error("Bingo game scheduler failed to start:", error);
  }
});
