const express = require("express");

// One shared Firebase registration listener per server process, regardless of
// how many app clients are connected. Clients receive a lightweight event only.
const tournamentStatsClients = new Set();
const tournamentStatsWatchers = new Map();

function ensureTournamentStatsWatcher(db, tournamentDate) {
  const key = String(tournamentDate);
  const existing = tournamentStatsWatchers.get(key);
  if (existing && existing.db === db) return;
  const ref = db.ref("tournaments/" + key + "/registrations");
  const callback = () => {
    for (const client of tournamentStatsClients) {
      if (!client.writableEnded) client.write("event: registrations-changed\ndata: {}\n\n");
    }
  };
  ref.on("value", callback, error => {
    console.error("Tournament statistics listener error:", error);
  });
  tournamentStatsWatchers.set(key, { db, ref, callback });
}

function stopTournamentStatsWatchers() {
  for (const watcher of tournamentStatsWatchers.values()) {
    watcher.ref.off("value", watcher.callback);
  }
  tournamentStatsWatchers.clear();
}


// Shared, field-level Firebase listeners for Watch Live. Each match gets one
// set of listeners per server process, regardless of spectator count.
const spectatorMatchWatchers = new Map();

// Watch Live lookup cache: player names change infrequently, and the board
// catalog is static. Reuse these values across spectators on this server.
const spectatorNameCache = new Map();
const spectatorBoardCache = new Map();

function getCachedSpectatorValue(cache, key, ttlMs, loader) {
  const now = Date.now();
  const existing = cache.get(key);
  if (existing && (existing.expiresAt === 0 || existing.expiresAt > now)) {
    return existing.promise;
  }
  if (existing) cache.delete(key);

  const promise = Promise.resolve().then(loader).catch(error => {
    cache.delete(key);
    throw error;
  });
  cache.set(key, {
    expiresAt: ttlMs === 0 ? 0 : now + ttlMs,
    promise
  });

  // Keep the process cache bounded if many distinct accounts are encountered.
  const maximumEntries = cache === spectatorBoardCache ? 100 : 5000;
  while (cache.size > maximumEntries) {
    cache.delete(cache.keys().next().value);
  }
  return promise;
}

function writeSpectatorEvent(res, eventName, payload) {
  if (!res.writableEnded) {
    res.write("event: " + eventName + "\ndata: " + JSON.stringify(payload) + "\n\n");
  }
}

function getSpectatorMatchWatcher(db, tournamentDate, matchId) {
  const key = tournamentDate + "/" + matchId;
  const existing = spectatorMatchWatchers.get(key);
  if (existing && existing.db === db) return existing;

  const watcher = {
    db,
    key,
    clients: new Set(),
    listeners: [],
    latest: {},
    ready: new Set(),
    boardAssignmentsVersion: 0
  };
  spectatorMatchWatchers.set(key, watcher);

  const matchPath = "tournaments/" + tournamentDate + "/matches/" + matchId;
  const participantIndexPromise = db.ref(matchPath + "/players").once("value").then(snapshot => {
    const participants = snapshot.val();
    const list = Array.isArray(participants) ? participants : Object.values(participants || {});
    const indexes = new Map();
    list.forEach((player, index) => {
      const playerId = String(player?.telegramId || player?.playerId || player?.id || "");
      if (playerId) indexes.set(playerId, index);
    });
    return indexes;
  });
  watcher.boardNumbers = {};

  function attach(field, childPath, normalize = value => value) {
    const ref = db.ref(matchPath + "/" + childPath);
    const callback = snapshot => {
      watcher.latest[field] = normalize(snapshot.val());
      watcher.ready.add(field);
      for (const client of watcher.clients) {
        writeSpectatorEvent(client, "match-update", { [field]: watcher.latest[field] });
      }
    };
    ref.on("value", callback, error => {
      console.error("Watch Live " + field + " listener failed:", error);
      for (const client of watcher.clients) {
        writeSpectatorEvent(client, "stream-error", { message: "Live updates temporarily unavailable." });
      }
    });
    watcher.listeners.push({ ref, callback });
  }

  attach("status", "status");
  attach("selectionEndsAt", "selectionEndsAt");
  attach("drawnNumbers", "drawnNumbers", value => Array.isArray(value) ? value : []);
  attach("lastCalledNumber", "lastCalledNumber");
  attach("winner", "winner");

  const boardsRef = db.ref(matchPath + "/boardSelection/playerBoards");
  const boardsCallback = async snapshot => {
    const version = ++watcher.boardAssignmentsVersion;
    const nextNumbers = snapshot.val() || {};
    const previousNumbers = watcher.boardNumbers || {};
    const changedIds = Object.keys(nextNumbers).filter(playerId =>
      Number(previousNumbers[playerId] || 0) !== Number(nextNumbers[playerId] || 0)
    );
    const removedIds = Object.keys(previousNumbers).filter(playerId =>
      !Object.prototype.hasOwnProperty.call(nextNumbers, playerId)
    );
    const patch = {};

    try {
      const participantIndexes = await participantIndexPromise;
      const cardReads = new Map();
      await Promise.all(changedIds.map(async playerId => {
        const playerIndex = participantIndexes.get(String(playerId));
        if (playerIndex === undefined) return;
        const boardNumber = Number(nextNumbers[playerId]) || null;
        if (!boardNumber) {
          patch[String(playerIndex)] = { boardNumber: null, card: null };
          return;
        }
        const boardKey = String(boardNumber);
        if (!cardReads.has(boardKey)) {
          cardReads.set(boardKey, db.ref("gameConfig/boardCatalog/" + boardKey)
            .once("value").then(boardSnapshot => boardSnapshot.val()?.card || null));
        }
        patch[String(playerIndex)] = {
          boardNumber,
          card: await cardReads.get(boardKey)
        };
      }));

      if (version !== watcher.boardAssignmentsVersion) return;
      removedIds.forEach(playerId => {
        const playerIndex = participantIndexes.get(String(playerId));
        if (playerIndex !== undefined) patch[String(playerIndex)] = { boardNumber: null, card: null };
      });
      watcher.boardNumbers = { ...nextNumbers };
      watcher.latest.boardAssignments = { ...(watcher.latest.boardAssignments || {}), ...patch };
      watcher.ready.add("boardAssignments");

      if (Object.keys(patch).length) {
        for (const client of watcher.clients) {
          writeSpectatorEvent(client, "match-update", { boardAssignments: patch });
        }
      }
    } catch (error) {
      console.error("Watch Live board assignment listener failed:", error);
    }
  };
  boardsRef.on("value", boardsCallback, error => {
    console.error("Watch Live board assignment listener failed:", error);
  });
  watcher.listeners.push({ ref: boardsRef, callback: boardsCallback });

  return watcher;
}

function createRoutes(dependencies) {
  const {
    db,
    getPlayerDisplayName,
    requireTelegramAuth,
    ENTRY_FEE,
    TOTAL_GROUPS,
    PRIZE_SPLIT,
    getCurrentTournamentDate,
    getPlayerMatch,
    getLatestCompletedPlayerMatch,
    getMatchState,
    getBoardSelectionState,
    selectBoard,
    getPlayerCard,
    setPlayerMark,
    claimWinner,
    parseIncomingPaymentSms
  } = dependencies;
  const router = express.Router();

router.get("/api/tournament/stats/stream", (req, res) => {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa", year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(new Date());
  const date = {};
  parts.forEach(part => { date[part.type] = part.value; });
  const today = `${date.year}-${date.month}-${date.day}`;
  const [year, month, day] = today.split("-").map(Number);
  const tomorrow = new Date(Date.UTC(year, month - 1, day + 1))
    .toISOString().slice(0, 10);

  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  res.write(": connected\n\n");
  tournamentStatsClients.add(res);
  ensureTournamentStatsWatcher(db, today);
  ensureTournamentStatsWatcher(db, tomorrow);

  req.on("close", () => {
    tournamentStatsClients.delete(res);
    if (tournamentStatsClients.size === 0) stopTournamentStatsWatchers();
  });
});

router.get("/api/tournament/settings", async (req, res) => {
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Africa/Addis_Ababa", year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(new Date());
    const date = {};
    parts.forEach(part => { date[part.type] = part.value; });
    const today = `${date.year}-${date.month}-${date.day}`;
    const [year, month, day] = today.split("-").map(Number);
    const tomorrow = new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
    const yesterday = new Date(Date.UTC(year, month - 1, day - 1)).toISOString().slice(0, 10);
    const clockParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Addis_Ababa", hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date());
    const clock = {};
    clockParts.forEach(part => { if (part.type !== "literal") clock[part.type] = Number(part.value); });
    const currentMinutes = clock.hour * 60 + clock.minute;
    const activeRegistrationDate = currentMinutes >= 16 * 60 + 30 ? tomorrow : today;
    const mainDisplayMode = currentMinutes >= 4 * 60 + 20 ? "today" : "yesterday";
    const mainDisplayDate = mainDisplayMode === "today" ? today : yesterday;

    const [todaySnapshot, nextSnapshot, activeRegistrationSnapshot, previousSnapshot] = await Promise.all([
      db.ref(`tournaments/${today}`).once("value"),
      db.ref(`tournaments/${tomorrow}`).once("value"),
      db.ref(`tournaments/${activeRegistrationDate}`).once("value"),
      db.ref(`tournaments/${yesterday}`).once("value")
    ]);
    const todayTournament = todaySnapshot.val() || {};
    const nextTournament = nextSnapshot.val() || {};
    const activeTournament = activeRegistrationSnapshot.val() || {};
    const previousTournament = previousSnapshot.val() || {};
    const todayEntries = Object.values(todayTournament.registrations || {}).filter(
      entry => entry && entry.status === "registered"
    );
    const previousEntries = Object.values(previousTournament.registrations || {}).filter(
      entry => entry && entry.status === "registered"
    );
    const nextEntries = Object.values(nextTournament.registrations || {}).filter(
      entry => entry && entry.status === "registered"
    );
    const activeEntries = Object.values(activeTournament.registrations || {}).filter(
      entry => entry && entry.status === "registered"
    );
    const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

    // Today's figures are frozen from today's assignment snapshot once available.
    const todayLockedPool = todayTournament.prizePoolSnapshot || null;
    const todayEntryFee = Number(todayTournament.entryFee || ENTRY_FEE);
    const todayRegisteredPlayers = todayLockedPool
      ? Number(todayLockedPool.registeredPlayers || 0) : todayEntries.length;
    const todayPrizePool = todayLockedPool
      ? Number(todayLockedPool.grossPot || 0)
      : money(todayEntries.reduce((total, entry) =>
          total + Number(entry.entryFee || todayEntryFee), 0));

    const previousLockedPool = previousTournament.prizePoolSnapshot || null;
    const previousEntryFee = Number(previousTournament.entryFee || ENTRY_FEE);
    const previousRegisteredPlayers = previousLockedPool
      ? Number(previousLockedPool.registeredPlayers || 0) : previousEntries.length;
    const previousPrizePool = previousLockedPool
      ? Number(previousLockedPool.grossPot || 0)
      : money(previousEntries.reduce((total, entry) =>
          total + Number(entry.entryFee || previousEntryFee), 0));

    // The lower row always reports tomorrow's registration record, independently
    // of the active registration window and today's fixed bracket figures.
    const nextEntryFee = Number(nextTournament.entryFee || ENTRY_FEE);
    const nextRegisteredPlayers = nextEntries.length;
    const nextPrizePool = money(nextEntries.reduce((total, entry) =>
      total + Number(entry.entryFee || nextEntryFee), 0));

    // Keep the existing registration button tied to the currently active window.
    const activeEntryFee = Number(activeTournament.entryFee || ENTRY_FEE);
    const registeredPlayers = activeEntries.length;
    const simulatorPlayers = activeEntries.filter(entry => entry.isSimulator === true).length;
    const grossContributions = money(activeEntries.reduce(
      (total, entry) => total + Number(entry.entryFee || activeEntryFee), 0
    ));

    const fourthRefund = todayLockedPool
      ? Number(todayLockedPool.amounts?.fourth || 0)
      : (todayPrizePool > 0 ? todayEntryFee : 0);
    const distributablePot = todayLockedPool
      ? Number(todayLockedPool.distributablePot || 0)
      : Math.max(0, money(todayPrizePool - fourthRefund));
    const calculatedPrizes = todayLockedPool && todayLockedPool.amounts
      ? {
          first: Number(todayLockedPool.amounts.first || 0),
          second: Number(todayLockedPool.amounts.second || 0),
          third: Number(todayLockedPool.amounts.third || 0),
          fourth: Number(todayLockedPool.amounts.fourth || 0),
          house: Number(todayLockedPool.amounts.house || 0)
        }
      : {
          first: money(distributablePot * PRIZE_SPLIT.first / 100),
          second: money(distributablePot * PRIZE_SPLIT.second / 100),
          third: money(distributablePot * PRIZE_SPLIT.third / 100),
          fourth: fourthRefund,
          house: money(distributablePot * PRIZE_SPLIT.house / 100)
        };
    const savedAmounts = todayTournament.settlement && todayTournament.settlement.status === "paid"
      ? todayTournament.settlement.amounts : null;
    const prizes = savedAmounts ? {
      first: Number(savedAmounts.first || 0),
      second: Number(savedAmounts.second || 0),
      third: Number(savedAmounts.third || 0),
      fourth: Number(savedAmounts.fourth || 0),
      house: Number(savedAmounts.house || 0)
    } : calculatedPrizes;

    return res.json({
      entryFee: activeEntryFee,
      totalGroups: TOTAL_GROUPS,
      prizeSplit: PRIZE_SPLIT,
      tournamentDate: activeRegistrationDate,
      registeredPlayers,
      simulatorPlayers,
      humanPlayers: registeredPlayers - simulatorPlayers,
      grossContributions,
      prizeTournamentDate: today,
      prizeRegisteredPlayers: todayRegisteredPlayers,
      prizePool: todayPrizePool,
      mainDisplayMode,
      mainDisplayDate,
      previousRegisteredPlayers,
      previousPrizePool,
      todayRegisteredPlayers,
      todayPrizePool,
      nextRegisteredPlayers,
      nextPrizePool,
      nextTournamentDate: tomorrow,
      distributablePot,
      prizes
    });
  } catch (error) {
    console.error("Tournament stats error:", error);
    return res.status(500).json({ error: "Unable to load tournament statistics." });
  }
});

// Public daily winners archive. Only confirmed Grand Final and third-place results are shown.

router.get("/api/tournament/daily-winners", async (req, res) => {
  try {
    const tournamentsSnapshot = await db.ref("tournaments")
      .orderByKey().limitToLast(60).once("value");
    const tournaments = tournamentsSnapshot.val() || {};
    const dates = Object.keys(tournaments).sort().reverse();
    const results = [];

    const getWinnerId = match => {
      const winner = match && match.winner;
      if (typeof winner === "string") return winner;
      return String(winner && (winner.telegramId || winner.playerId) || "");
    };
    const getPlayers = players => Array.isArray(players)
      ? players
      : Object.entries(players || {}).map(([id, player]) => ({
          ...player,
          telegramId: String(player && (player.telegramId || player.playerId) || id)
        }));

    for (const date of dates) {
      const tournament = tournaments[date] || {};
      const legacyRounds = tournament.bracket && tournament.bracket.rounds || {};
      const knockoutRounds = tournament.knockout && tournament.knockout.rounds || {};

      // Support both persisted tournament generations. Legacy brackets keep
      // match metadata under bracket.rounds; knockout stores match IDs in
      // knockout.rounds and the actual match records in tournament.matches.
      const legacyFinal = legacyRounds.final && Object.values(legacyRounds.final.matches || {})[0];
      const legacyThird = legacyRounds.thirdPlace && Object.values(legacyRounds.thirdPlace.matches || {})[0];
      const knockoutFinalId = knockoutRounds.grand_final &&
        (knockoutRounds.grand_final.matches || [])[0];
      const knockoutThirdId = knockoutRounds.third_place &&
        (knockoutRounds.third_place.matches || [])[0];

      let finalMatch;
      let thirdMatch;
      let finalPlayers;
      let thirdPlayers;

      if (legacyFinal && legacyThird && legacyFinal.matchId && legacyThird.matchId) {
        const [finalSnap, thirdSnap] = await Promise.all([
          db.ref("tournaments/" + date + "/matches/" + legacyFinal.matchId).once("value"),
          db.ref("tournaments/" + date + "/matches/" + legacyThird.matchId).once("value")
        ]);
        finalMatch = finalSnap.val();
        thirdMatch = thirdSnap.val();
        finalPlayers = getPlayers(legacyFinal.players);
        thirdPlayers = getPlayers(legacyThird.players);
      } else if (knockoutFinalId && knockoutThirdId) {
        const matches = tournament.matches || {};
        finalMatch = matches[knockoutFinalId] || null;
        thirdMatch = matches[knockoutThirdId] || null;
        finalPlayers = getPlayers(finalMatch && finalMatch.players);
        thirdPlayers = getPlayers(thirdMatch && thirdMatch.players);
      } else {
        continue;
      }

      if (!finalMatch || finalMatch.status !== "completed" || !getWinnerId(finalMatch)) continue;
      const firstId = getWinnerId(finalMatch);
      const first = finalPlayers.find(player =>
        String(player.telegramId || player.playerId || "") === firstId
      );
      const second = finalPlayers.find(player =>
        String(player.telegramId || player.playerId || "") !== firstId
      );
      if (!first || !second) continue;

      const thirdIsComplete = Boolean(
        thirdMatch && thirdMatch.status === "completed" && getWinnerId(thirdMatch)
      );
      const thirdId = thirdIsComplete ? getWinnerId(thirdMatch) : "";
      const third = thirdIsComplete
        ? thirdPlayers.find(player =>
            String(player.telegramId || player.playerId || "") === thirdId
          )
        : null;
      const fourth = thirdIsComplete
        ? thirdPlayers.find(player =>
            String(player.telegramId || player.playerId || "") !== thirdId
          )
        : null;

      const registrations = Object.values(tournament.registrations || {})
        .filter(entry => entry && entry.status === "registered");
      const settlement = tournament.settlement || {};
      const knockoutSettlement = tournament.prizeSettlement || {};
      const grossPot = Number(settlement.grossPot || knockoutSettlement.totalPool) ||
        registrations.reduce((sum, entry) =>
          sum + Number(entry.entryFee || tournament.entryFee || ENTRY_FEE), 0);
      const savedAmounts = settlement.amounts || {};
      const money = value => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
      const fourthRefund = grossPot > 0
        ? money(Number(tournament.entryFee || ENTRY_FEE || 200))
        : 0;
      const distributablePot = Math.max(0, money(grossPot - fourthRefund));

      const hasCorrectSavedSettlement =
        settlement.status === "paid" &&
        money(settlement.fourthRefund || 0) === fourthRefund &&
        money(settlement.distributablePot || 0) === distributablePot &&
        money(savedAmounts.fourth || 0) === fourthRefund;

      const amounts = hasCorrectSavedSettlement
        ? {
            first: Number(savedAmounts.first || 0),
            second: Number(savedAmounts.second || 0),
            third: Number(savedAmounts.third || 0),
            fourth: Number(savedAmounts.fourth || 0)
          }
        : {
            first: money(distributablePot * PRIZE_SPLIT.first / 100),
            second: money(distributablePot * PRIZE_SPLIT.second / 100),
            third: money(distributablePot * PRIZE_SPLIT.third / 100),
            fourth: fourthRefund
          };

      const [firstName, secondName, thirdName, fourthName] = await Promise.all([
        getPlayerDisplayName(first),
        getPlayerDisplayName(second),
        third ? getPlayerDisplayName(third) : Promise.resolve(null),
        fourth ? getPlayerDisplayName(fourth) : Promise.resolve(null)
      ]);
      results.push({
        tournamentDate: date,
        prizePool: grossPot,
        places: [
          { place: 1, name: firstName, amount: amounts.first },
          { place: 2, name: secondName, amount: amounts.second },
          ...(third && fourth ? [
            { place: 3, name: thirdName, amount: amounts.third },
            { place: 4, name: fourthName, amount: amounts.fourth }
          ] : [])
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

router.get("/api/tournament/brackets", async (req, res) => {
  try {
    let tournamentDate = getCurrentTournamentDate();
    let snapshot = await db.ref("tournaments/" + tournamentDate).once("value");
    let tournament = snapshot.val();

    // Brackets always belong to today's tournament. Do not switch to
    // tomorrow merely because today's groups have not been assigned yet.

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
            return String(
              account.displayName || account.username ||
              player.displayName || player.username || "Simulator"
            ).trim();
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

router.get("/api/tournament/matches/:matchId/live", async (req, res) => {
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
        const cacheKey = (player.isSimulator === true ? "sim:" : "player:") + playerId;
        const lookup = getCachedSpectatorValue(spectatorNameCache, cacheKey, 5 * 60 * 1000, async () => {
          if (player.isSimulator === true) {
            const accountSnapshot = await db.ref("simulators/" + playerId).once("value");
            const account = accountSnapshot.val() || {};
            return String(
              account.displayName || account.username ||
              player.displayName || player.username || "Simulator"
            ).trim();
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
        });
        nameReads.set(playerId, lookup);
      }
      return nameReads.get(playerId);
    }

    function readBoard(boardNumber) {
      const key = String(boardNumber);
      if (!boardReads.has(key)) {
        boardReads.set(key, getCachedSpectatorValue(
          spectatorBoardCache,
          key,
          0,
          () => db.ref("gameConfig/boardCatalog/" + key).once("value")
            .then(snapshot => snapshot.val()?.card || null)
        ));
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


// Lightweight Watch Live stream. The initial HTTP request supplies player
// names and cartelas; this stream sends only fields when they change.
router.get("/api/tournament/matches/:matchId/live/stream", (req, res) => {
  const matchId = String(req.params.matchId || "");
  if (!matchId || matchId.length > 200) {
    return res.status(400).json({ success: false, error: "Invalid match ID." });
  }

  const tournamentDate = getCurrentTournamentDate();
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  res.write(": connected\n\n");

  const watcher = getSpectatorMatchWatcher(db, tournamentDate, matchId);
  watcher.clients.add(res);

  // Send the most recently observed values to spectators joining an existing
  // stream. Their initial HTTP response already contains the static cartelas.
  for (const field of watcher.ready) {
    writeSpectatorEvent(res, "match-update", { [field]: watcher.latest[field] });
  }

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) res.write(": keep-alive\n\n");
  }, 25000);

  req.on("close", () => {
    clearInterval(heartbeat);
    watcher.clients.delete(res);
    if (watcher.clients.size === 0 && spectatorMatchWatchers.get(watcher.key) === watcher) {
      watcher.listeners.forEach(({ ref, callback }) => ref.off("value", callback));
      spectatorMatchWatchers.delete(watcher.key);
    }
  });
});


// Authenticated player's profile details.

  return router;
}

module.exports = { createRoutes };
