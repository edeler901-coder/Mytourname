const TelegramBot = require("node-telegram-bot-api");
const crypto = require("crypto");
const { db } = require("../config/firebase");
const { issueAdminPreviewToken } = require("../services/adminPreviewTokens");
const { settleTournament, ensureTournamentCompletedFromResults } = require("../services/tournamentSettlementService");
const { PRIZE_SPLIT } = require("../services/tournamentConfig");

const TOKEN = process.env.ADMIN_BOT_TOKEN;
const ADMIN_ID = process.env.ADMIN_ID ? String(process.env.ADMIN_ID) : "";

if (!TOKEN || !ADMIN_ID) {
  console.log("Admin bot not started: ADMIN_BOT_TOKEN or ADMIN_ID is missing.");
} else {
  const bot = new TelegramBot(TOKEN, { polling: true });
  const sessions = new Map();

  const isAdmin = id => String(id) === ADMIN_ID;

  function normalizePhone(value) {
    const phone = String(value || "").replace(/[\s()-]/g, "");
    if (/^\+251[79]\d{8}$/.test(phone)) return "0" + phone.slice(4);
    if (/^251[79]\d{8}$/.test(phone)) return "0" + phone.slice(3);
    if (/^0[79]\d{8}$/.test(phone)) return phone;
    return null;
  }

  function menu() {
    return {
      reply_markup: {
        inline_keyboard: [
          [{ text: "🎮 Preview Game Room", callback_data: "admin:preview" }],
          [{ text: "🏆 Tournament Winners (1st–4th)", callback_data: "admin:results" }],
          [{ text: "🔎 Find player by phone", callback_data: "admin:search" }],
          [{ text: "❌ Cancel current action", callback_data: "admin:cancel" }]
        ]
      }
    };
  }

  async function findPlayer(phone) {
    const index = await db.ref("phoneNumberIndex/" + phone).once("value");
    const playerId = index.val();
    if (!playerId) return null;

    const snapshot = await db.ref("players/" + String(playerId)).once("value");
    const player = snapshot.val();
    if (!player || player.phoneVerified !== true || player.phoneNumber !== phone) {
      return null;
    }
    return { id: String(playerId), player };
  }


  function validTournamentDate(value) {
    const date = String(value || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    const parsed = new Date(date + "T00:00:00Z");
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
  }

  async function buildSettlementReport(date) {
    const snap = await db.ref("tournaments/" + date).once("value");
    const t = snap.val();
    if (!t) return "Tournament " + date + " was not found.";
    const rounds = t.bracket && t.bracket.rounds || {};
    const fe = rounds.final && Object.values(rounds.final.matches || {})[0];
    const te = rounds.thirdPlace && Object.values(rounds.thirdPlace.matches || {})[0];
    const lines = ["💰 SETTLEMENT — " + date, "Tournament: " + String(t.status || "unknown"),
      "Settlement record: " + (t.settlement ? String(t.settlement.status || "exists") : "MISSING")];
    if (!fe || !te) return lines.concat("Final or third-place bracket record is missing.").join("\n");
    const [fs, ts] = await Promise.all([
      db.ref("tournaments/" + date + "/matches/" + fe.matchId).once("value"),
      db.ref("tournaments/" + date + "/matches/" + te.matchId).once("value")
    ]);
    const fm = fs.val(), tm = ts.val();
    if (!fm || fm.status !== "completed" || !fm.winner || !tm || tm.status !== "completed" || !tm.winner)
      return lines.concat("Final and third-place results are not both confirmed.").join("\n");
    const find = (entry, id) => (entry.players || []).find(p => String(p.telegramId) === String(id));
    const ps = [find(fe, fm.winner.telegramId),
      (fe.players || []).find(p => String(p.telegramId) !== String(fm.winner.telegramId)),
      find(te, tm.winner.telegramId),
      (te.players || []).find(p => String(p.telegramId) !== String(tm.winner.telegramId))];
    if (ps.some(p => !p)) return lines.concat("Placement participants do not match match results.").join("\n");
    const regs = Object.values(t.registrations || {}).filter(e => e && e.status === "registered");
    const gross = Math.round(regs.reduce((sum, e) => sum + Number(e.entryFee || t.entryFee || 0), 0) * 100) / 100;
    const refund = Math.round(Number(t.entryFee || 200) * 100) / 100;
    const pot = Math.round((gross - refund) * 100) / 100;
    const amounts = t.settlement && t.settlement.amounts || {
      first: Math.round(pot * PRIZE_SPLIT.first) / 100,
      second: Math.round(pot * PRIZE_SPLIT.second) / 100,
      third: Math.round(pot * PRIZE_SPLIT.third) / 100,
      fourth: refund,
      house: Math.round(pot * PRIZE_SPLIT.house) / 100
    };
    const places = ["first", "second", "third", "fourth"];
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i], id = String(p.telegramId);
      const path = p.isSimulator === true ? "simulators/" + id : "players/" + id;
      const aSnap = await db.ref(path).once("value"), a = aSnap.val();
      const payout = a && a.tournamentPayouts && a.tournamentPayouts["tournament_" + date + "_" + places[i]];
      const amount = Number(amounts[places[i]] || 0);
      const paid = payout && payout.status === "paid" && Math.round(Number(payout.amount) * 100) === Math.round(amount * 100);
      lines.push((paid ? "✅ PAID " : "❌ NOT PAID ") + (i + 1) + ". " +
        (p.displayName || p.username || id) + " — " + amount.toFixed(2) + " Br" +
        (a ? " | balance: " + Number(a.balance || 0).toFixed(2) + " Br" : " | account missing"));
    }
    const ledger = await db.ref("houseLedger/" + date).once("value");
    lines.push("House: " + Number(amounts.house || 0).toFixed(2) + " Br | ledger: " + (ledger.exists() ? "exists" : "MISSING"));
    lines.push("Gross pool: " + gross.toFixed(2) + " Br");
    return lines.join("\n");
  }

  bot.setMyCommands([
    { command: "start", description: "Open admin menu" },
    { command: "menu", description: "Open admin menu" },
    { command: "cancel", description: "Cancel current action" },
    { command: "settlement", description: "Check tournament payouts" },
    { command: "settlement_retry", description: "Safely retry unpaid tournament payouts" },
    { command: "phone_pair", description: "Authorize the central database phone" },
    { command: "phone_revoke", description: "Revoke central database phone access" },
  ]).catch(error => console.error("Admin bot commands setup failed:", error.message));


  // One-time authorization for the single central database phone.
  // No player is asked to pair or generate a code.
  bot.onText(/^\/phone_revoke(?:@\w+)?$/, async msg => {
    if (!isAdmin(msg.from.id)) return;
    try {
      const snapshot = await db.ref("centralPhoneDevices").once("value");
      const updates = {};
      snapshot.forEach(child => {
        updates[child.key + "/revoked"] = true;
      });
      if (!Object.keys(updates).length) {
        return bot.sendMessage(msg.chat.id, "No central phone is currently authorized.");
      }
      await db.ref("centralPhoneDevices").update(updates);
      await db.ref("centralPhoneControl/activeDeviceHash").set(null);
      return bot.sendMessage(msg.chat.id, "Central phone access revoked. The phone must be authorized again by the admin.");
    } catch (error) {
      console.error("Central phone revocation failed:", error);
      return bot.sendMessage(msg.chat.id, "Could not revoke central phone access.");
    }
  });

  bot.onText(/^\/phone_pair(?:@\w+)?$/, async msg => {
    if (!isAdmin(msg.from.id)) return;
    // Never issue a database authorization secret in a group or channel.
    if (msg.chat.type !== "private" || String(msg.chat.id) !== ADMIN_ID) {
      return bot.sendMessage(msg.chat.id, "For security, send /phone_pair directly to this admin bot in a private chat.");
    }
    try {
      const challengeId = crypto.randomBytes(16).toString("hex");
      const code = crypto.randomBytes(5).toString("hex").toUpperCase();
      const now = Date.now();
      await db.ref("centralPhoneChallenges/" + challengeId).set({
        codeHash: crypto.createHash("sha256").update(code).digest("hex"),
        createdAt: now, expiresAt: now + 5 * 60 * 1000, consumedAt: null
      });
      await bot.sendMessage(msg.chat.id,
        "CENTRAL PHONE AUTHORIZATION\n\nEnter this code in the Database Server app:\n" +
        challengeId + "." + code +
        "\n\nValid for 5 minutes. One use only. Authorizes this central phone to read all player and simulator records.");
    } catch (error) {
      console.error("Central phone pairing code failed:", error);
      await bot.sendMessage(msg.chat.id, "Could not create the central phone code. No device was paired.");
    }
  });

  bot.onText(/^\/settlement(?:@\w+)?(?:\s+(\d{4}-\d{2}-\d{2}))?$/, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;
    const date = validTournamentDate(match && match[1]);
    if (!date) return bot.sendMessage(msg.chat.id, "Usage: /settlement YYYY-MM-DD");
    try { return bot.sendMessage(msg.chat.id, await buildSettlementReport(date), menu()); }
    catch (error) { console.error("Admin settlement report failed:", date, error); return bot.sendMessage(msg.chat.id, "Unable to read settlement. Check server logs."); }
  });

  bot.onText(/^\/settlement_retry(?:@\w+)?(?:\s+(\d{4}-\d{2}-\d{2}))?$/, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;
    const date = validTournamentDate(match && match[1]);
    if (!date) return bot.sendMessage(msg.chat.id, "Usage: /settlement_retry YYYY-MM-DD");
    try {
      const resultsVerified = await ensureTournamentCompletedFromResults(date);
      const report = await buildSettlementReport(date);
      const snap = await db.ref("tournaments/" + date).once("value");
      const t = snap.val();
      if (!resultsVerified || !t || t.status !== "completed") return bot.sendMessage(msg.chat.id, report + "\n\nRetry blocked: final and third-place results must both be verified first. No payout attempted.", menu());
      sessions.set(ADMIN_ID, { step: "settlement_confirm", tournamentDate: date });
      return bot.sendMessage(msg.chat.id, report + "\n\nConfirm safe retry? Existing payout IDs are checked to prevent duplicate credits.", {
        reply_markup: { inline_keyboard: [[{ text: "✅ Retry unpaid payouts", callback_data: "admin:settlement_retry" }], [{ text: "❌ Cancel", callback_data: "admin:cancel" }]] }
      });
    } catch (error) { console.error("Admin settlement retry preparation failed:", date, error); return bot.sendMessage(msg.chat.id, "Retry preparation failed. No payout was attempted."); }
  });

  bot.onText(/^\/(start|menu)(?:@\w+)?$/, async msg => {
    if (!isAdmin(msg.from.id)) return;
    sessions.set(ADMIN_ID, { step: "menu" });
    await bot.sendMessage(msg.chat.id, "🔐 BINGO CHAMPIONS ADMIN\n\nChoose an admin action.", menu());
  });

  bot.onText(/^\/cancel(?:@\w+)?$/, async msg => {
    if (!isAdmin(msg.from.id)) return;
    sessions.delete(ADMIN_ID);
    await bot.sendMessage(msg.chat.id, "Current action cancelled.", menu());
  });

  bot.on("callback_query", async query => {
    if (!isAdmin(query.from.id)) {
      await bot.answerCallbackQuery(query.id, { text: "Not authorized." }).catch(() => {});
      return;
    }

    try {
      const chatId = query.message.chat.id;
      const data = String(query.data || "");


      if (data === "admin:settlement_retry") {
        const session = sessions.get(ADMIN_ID);
        if (!session || session.step !== "settlement_confirm" || !validTournamentDate(session.tournamentDate)) {
          await bot.answerCallbackQuery(query.id, { text: "Retry confirmation expired." }); return;
        }
        const date = session.tournamentDate;
        await bot.answerCallbackQuery(query.id, { text: "Checking and retrying payouts..." });
        try {
          const resultsVerified = await ensureTournamentCompletedFromResults(date);
          const snap = await db.ref("tournaments/" + date).once("value"), t = snap.val();
          if (!resultsVerified || !t || t.status !== "completed") {
            sessions.delete(ADMIN_ID);
            return bot.sendMessage(chatId, "Retry stopped: final and third-place results could not both be verified. No payout attempted.", menu());
          }
          const result = await settleTournament(date);
          sessions.delete(ADMIN_ID);
          if (!result || result.status !== "paid") return bot.sendMessage(chatId, "Settlement did not verify as paid. Check Render logs; do not manually credit players.", menu());
          return bot.sendMessage(chatId, "✅ SETTLEMENT RETRY FINISHED\n\n" + await buildSettlementReport(date), menu());
        } catch (error) {
          sessions.delete(ADMIN_ID);
          console.error("Admin settlement retry failed:", date, error);
          return bot.sendMessage(chatId, "Settlement retry failed: " + String(error.message || error) + "\nNo success is being reported. Check Render logs.", menu());
        }
      }

      if (data === "admin:preview") {
        await bot.answerCallbackQuery(query.id, { text: "Preparing a private preview..." });
        const previewToken = issueAdminPreviewToken(ADMIN_ID);
        const previewUrl = "https://mytourname.onrender.com/?adminPreview=" + encodeURIComponent(previewToken);
        return bot.sendMessage(
          chatId,
          "🎮 GAME ROOM DESIGN PREVIEW\n\nThis opens the real Game Room layout with sample data. It does not join a match, submit Bingo, or change tournament data. The link expires in 5 minutes and can be used once.",
          {
            reply_markup: {
              inline_keyboard: [[{ text: "Open Game Room Preview", url: previewUrl }]]
            }
          }
        );
      }

      if (data === "admin:results") {
        await bot.answerCallbackQuery(query.id, { text: "Reading tournament results..." });

        const tournamentsSnapshot = await db.ref("tournaments")
          .orderByKey().limitToLast(10).once("value");
        const tournaments = tournamentsSnapshot.val() || {};
        const dates = Object.keys(tournaments).sort().reverse();
        const reports = [];

        for (const date of dates) {
          const rounds = tournaments[date]?.bracket?.rounds || {};
          const finalEntry = rounds.final && Object.values(rounds.final.matches || {})[0];
          const thirdEntry = rounds.thirdPlace && Object.values(rounds.thirdPlace.matches || {})[0];
          if (!finalEntry || !thirdEntry) continue;

          const [finalSnapshot, thirdSnapshot] = await Promise.all([
            db.ref("tournaments/" + date + "/matches/" + finalEntry.matchId).once("value"),
            db.ref("tournaments/" + date + "/matches/" + thirdEntry.matchId).once("value")
          ]);
          const finalMatch = finalSnapshot.val();
          const thirdMatch = thirdSnapshot.val();
          if (!finalMatch || finalMatch.status !== "completed" || !finalMatch.winner ||
              !thirdMatch || thirdMatch.status !== "completed" || !thirdMatch.winner) continue;

          const participant = (entry, telegramId) =>
            (entry.players || []).find(player => String(player.telegramId) === String(telegramId));
          const first = participant(finalEntry, finalMatch.winner.telegramId);
          const second = (finalEntry.players || []).find(
            player => String(player.telegramId) !== String(finalMatch.winner.telegramId)
          );
          const third = participant(thirdEntry, thirdMatch.winner.telegramId);
          const fourth = (thirdEntry.players || []).find(
            player => String(player.telegramId) !== String(thirdMatch.winner.telegramId)
          );
          if (!first || !second || !third || !fourth) continue;

          const name = player =>
            player.displayName ||
            (player.username ? "@" + String(player.username).replace(/^@/, "") : null) ||
            player.firstName ||
            ("Player " + String(player.telegramId));

          reports.push(
            "🏆 TOURNAMENT — " + date +
            "\n🥇 1st: " + name(first) +
            "\n🥈 2nd: " + name(second) +
            "\n🥉 3rd: " + name(third) +
            "\n4️⃣ 4th: " + name(fourth)
          );
        }

        const body = reports.length
          ? reports.join("\n\n")
          : "No fully completed tournament with confirmed final and third-place results was found in the latest 10 tournament records.";
        return bot.sendMessage(chatId, "🏆 TOURNAMENT PLACEMENTS (READ-ONLY)\n\n" + body, menu());
      }

      if (data === "admin:search") {
        sessions.set(ADMIN_ID, { step: "phone" });
        await bot.answerCallbackQuery(query.id);
        return bot.sendMessage(chatId, "Enter the player's registered Ethiopian phone number.");
      }

      if (data === "admin:cancel") {
        sessions.delete(ADMIN_ID);
        await bot.answerCallbackQuery(query.id, { text: "Cancelled." });
        return bot.sendMessage(chatId, "Current action cancelled.", menu());
      }

      const session = sessions.get(ADMIN_ID);
      if (data === "admin:credit" && session && session.step === "player") {
        session.step = "amount";
        sessions.set(ADMIN_ID, session);
        await bot.answerCallbackQuery(query.id);
        return bot.sendMessage(chatId, "Enter the amount to credit in Br (up to two decimal places).");
      }

      if (data === "admin:confirm" && session && session.step === "confirm") {
        await bot.answerCallbackQuery(query.id, { text: "Processing credit..." });

        const creditId = session.creditId;
        const playerRef = db.ref("players/" + session.playerId);
        const now = Date.now();

        // Prime and validate the server value before starting the transaction.
        // RTDB may initially call a transaction updater with null when the
        // existing value is not cached; returning undefined at that point aborts it.
        const beforeSnapshot = await playerRef.once("value");
        const before = beforeSnapshot.val();

        if (!before || before.phoneVerified !== true || before.phoneNumber !== session.phone) {
          sessions.delete(ADMIN_ID);
          return bot.sendMessage(chatId, "❌ Credit stopped: the verified player record or phone number no longer matches. No balance was changed.", menu());
        }

        const beforeBalance = Number(before.balance ?? 0);
        if (!Number.isFinite(beforeBalance) || beforeBalance < 0) {
          sessions.delete(ADMIN_ID);
          return bot.sendMessage(chatId, "❌ Credit stopped: this player's saved balance is invalid. No balance was changed.", menu());
        }

        let abortReason = "unknown";
        const result = await playerRef.transaction(player => {
          abortReason = "unknown";

          if (!player) {
            // Return null (not undefined) so RTDB can compare-and-retry against
            // the server value when the initial local transaction value is uncached.
            // If the record is genuinely absent, the post-transaction check below
            // will reject the result without reporting a credit.
            abortReason = "player_missing";
            return null;
          }
          if (player.phoneVerified !== true || player.phoneNumber !== session.phone) {
            abortReason = "phone_mismatch";
            return;
          }

          if (player.transactions == null) {
            player.transactions = {};
          } else if (typeof player.transactions !== "object" || Array.isArray(player.transactions)) {
            abortReason = "invalid_transactions";
            return;
          }

          if (player.transactions[creditId]) {
            abortReason = "duplicate_reference";
            return;
          }

          const balance = Number(player.balance ?? 0);
          if (!Number.isFinite(balance) || balance < 0) {
            abortReason = "invalid_balance";
            return;
          }

          player.balance = Math.round((balance + session.amount) * 100) / 100;
          player.transactions[creditId] = {
            type: "admin_credit",
            amount: session.amount,
            status: "completed",
            adminId: ADMIN_ID,
            phoneNumber: session.phone,
            createdAt: now
          };
          return player;
        }, undefined, false);

        const updated = result.snapshot && result.snapshot.val();
        const transaction = updated && updated.transactions && updated.transactions[creditId];
        if (!result.committed || !transaction || transaction.type !== "admin_credit") {
          console.error("Admin credit not committed:", {
            playerId: session.playerId,
            committed: result.committed,
            reason: abortReason
          });
          sessions.delete(ADMIN_ID);
          const reasonMessages = {
            player_missing: "Player record was missing during the update.",
            phone_mismatch: "The verified phone number no longer matches.",
            invalid_transactions: "The player's transaction history has an invalid format.",
            duplicate_reference: "This credit reference was already used.",
            invalid_balance: "The player's saved balance is invalid."
          };
          return bot.sendMessage(
            chatId,
            "❌ Credit was not completed. " + (reasonMessages[abortReason] || "The database transaction did not commit.") + " No balance was changed.",
            menu()
          );
        }

        sessions.delete(ADMIN_ID);
        return bot.sendMessage(
          chatId,
          "✅ CREDIT COMPLETED\n\nPlayer ID: " + session.playerId +
          "\nPhone: " + session.phone +
          "\nAmount: " + session.amount.toFixed(2) + " Br" +
          "\nNew balance: " + Number(updated.balance).toFixed(2) + " Br" +
          "\nReference: " + creditId,
          menu()
        );
      }

      await bot.answerCallbackQuery(query.id, { text: "This action has expired. Start again." });
    } catch (error) {
      console.error("Admin bot callback error:", error.message);
      await bot.answerCallbackQuery(query.id, { text: "Action failed." }).catch(() => {});
      await bot.sendMessage(query.message.chat.id, "Something went wrong. Please try again.");
    }
  });

  bot.on("message", async msg => {
    if (!msg.from || !isAdmin(msg.from.id) || typeof msg.text !== "string" || msg.text.startsWith("/")) return;

    const session = sessions.get(ADMIN_ID);
    if (!session) return;

    try {
      if (session.step === "phone") {
        const phone = normalizePhone(msg.text);
        if (!phone) return bot.sendMessage(msg.chat.id, "Invalid phone number. Enter a valid number such as 0912345678 or 0712345678.");

        const found = await findPlayer(phone);
        if (!found) return bot.sendMessage(msg.chat.id, "No verified player account was found for " + phone + ". Check the number and try again, or use /cancel.");

        const player = found.player;
        sessions.set(ADMIN_ID, {
          step: "player",
          playerId: found.id,
          phone,
          balance: Number(player.balance || 0)
        });

        const playerName = player.firstName || player.username || "Player";
        return bot.sendMessage(
          msg.chat.id,
          "👤 VERIFIED PLAYER FOUND\n\nName: " + playerName +
          (player.username ? "\nUsername: @" + player.username : "") +
          "\nTelegram ID: " + found.id +
          "\nPhone: " + phone +
          "\nCurrent balance: " + Number(player.balance || 0).toFixed(2) + " Br",
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "➕ Credit balance", callback_data: "admin:credit" }],
                [{ text: "❌ Cancel", callback_data: "admin:cancel" }]
              ]
            }
          }
        );
      }

      if (session.step === "amount") {
        const amount = Number(String(msg.text).replace(/,/g, "").trim());
        if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000 ||
            Math.round(amount * 100) !== amount * 100) {
          return bot.sendMessage(msg.chat.id, "Enter a valid amount greater than 0 and up to 1,000,000 Br, with no more than two decimal places.");
        }

        const creditId = "admin_" + crypto.randomUUID();
        session.step = "confirm";
        session.amount = amount;
        session.creditId = creditId;
        sessions.set(ADMIN_ID, session);

        return bot.sendMessage(
          msg.chat.id,
          "⚠️ CONFIRM WALLET CREDIT\n\nPlayer ID: " + session.playerId +
          "\nPhone: " + session.phone +
          "\nCurrent balance: " + session.balance.toFixed(2) + " Br" +
          "\nCredit amount: " + amount.toFixed(2) + " Br" +
          "\nNew balance will be: " + (session.balance + amount).toFixed(2) + " Br" +
          "\n\nOnly confirm if these details are correct.",
          {
            reply_markup: {
              inline_keyboard: [
                [{ text: "✅ Confirm credit", callback_data: "admin:confirm" }],
                [{ text: "❌ Cancel", callback_data: "admin:cancel" }]
              ]
            }
          }
        );
      }
    } catch (error) {
      console.error("Admin bot message error:", error.message);
      await bot.sendMessage(msg.chat.id, "Unable to complete that action. Please try again.");
    }
  });

  bot.on("polling_error", error => console.error("Admin bot polling error:", error.message));
  console.log("Bingo Champions private admin bot started.");
}
