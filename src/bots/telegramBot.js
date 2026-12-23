const TelegramBot = require("node-telegram-bot-api");
const crypto = require("crypto");
const path = require("path");
const { db } = require("../config/firebase");
const { ENTRY_FEE, PRIZE_SPLIT } = require("../services/tournamentConfig");
const { parseIncomingPaymentSms, parsePlayerConfirmationSms } = require("../services/depositSmsParser");
const { processPlayerTransfer, cancelPlayerTransfer } = require("../services/walletTransfer");

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const WEBAPP_URL = process.env.WEBAPP_URL;
const PLAY_BINGO_URL = process.env.PLAY_BINGO_URL;
const ADMIN_ID = process.env.ADMIN_ID ? String(process.env.ADMIN_ID) : "";
const SUPPORT_USERNAME = process.env.SUPPORT_USERNAME || "";
const TELEBIRR_ACCOUNT = process.env.TELEBIRR_ACCOUNT || "";
const CBE_BIRR_ACCOUNT = process.env.CBE_BIRR_ACCOUNT || "";
const REFERRAL_REWARD = 10;
const WELCOME_IMAGE = path.join(__dirname, "../../assets/x-bingo-welcome.png");

if (!TOKEN) throw new Error("TELEGRAM_BOT_TOKEN is missing.");

const bot = new TelegramBot(TOKEN, { polling: true });

// Telegram's native Menu button lists the five available bot commands.
bot.setMyCommands([
  { command: "start", description: "Start Bot" },
  { command: "instructions", description: "How to play" },
  { command: "history", description: "Transaction history" },
  { command: "transfer", description: "Send money to another player" },
  { command: "notifications", description: "Manage match notifications" },
  { command: "support", description: "Get support" }
]).catch(error => console.error("Bot commands setup failed:", error.message));

bot.setChatMenuButton({ menu_button: { type: "commands" } })
  .catch(error => console.error("Bot Menu button setup failed:", error.message));

function menu() {
  const tournamentButton = WEBAPP_URL && WEBAPP_URL.startsWith("https://")
    ? { text: "🏆 Play Tournament", web_app: { url: WEBAPP_URL } }
    : { text: "🏆 Play Tournament", callback_data: "m:tournament" };
  const rows = [
    [tournamentButton, PLAY_BINGO_URL && PLAY_BINGO_URL.startsWith("https://")
      ? { text: "🎯 Play Bingo", web_app: { url: PLAY_BINGO_URL } }
      : { text: "🎯 Play Bingo", callback_data: "m:play_bingo" }],
    [{ text: "💳 Deposit", callback_data: "m:deposit" }, { text: "💸 Withdraw", callback_data: "m:withdraw" }],
    [{ text: "💰 Balance", callback_data: "m:balance" }, { text: "👤 Profile", callback_data: "m:profile" }],
    [{ text: "🔁 Transfer", callback_data: "m:transfer" }],
  ];
  return { reply_markup: { inline_keyboard: rows } };
}
const back = () => ({ reply_markup: { inline_keyboard: [[{ text: "⬅️ Main Menu", callback_data: "m:home" }]] } });
function formatAccountDetails(wallet) {
  const rawPhone = String(wallet.phoneNumber || "");
  const phone = rawPhone.startsWith("+251")
    ? rawPhone.slice(1)
    : /^0[79]\d{8}$/.test(rawPhone)
      ? "251" + rawPhone.slice(1)
      : rawPhone;
  return "Account details\n```\nName:             " + (wallet.displayName || wallet.firstName || "Not set") +
    "\nPhone:            " + (phone || "Not set") +
    "\nMain balance:     " + Number(wallet.balance || 0).toFixed(2) + " Br" +
    "\nBonus balance:    " + Number(wallet.bonusBalance || 0).toFixed(2) + " Br\n```";
}

function formatTransferReceipt(wallet, heading, action, counterparty, amount, transferId) {
  const rawPhone = String(wallet.phoneNumber || "");
  const phone = rawPhone.startsWith("+251")
    ? rawPhone.slice(1)
    : /^0[79]\d{8}$/.test(rawPhone)
      ? "251" + rawPhone.slice(1)
      : rawPhone;
  return heading + "\n```\nName:             " + (wallet.displayName || wallet.firstName || "Not set") +
    "\nPhone:            " + (phone || "Not set") +
    "\nMain balance:     " + Number(wallet.balance || 0).toFixed(2) + " Br" +
    "\nBonus balance:    " + Number(wallet.bonusBalance || 0).toFixed(2) + " Br" +
    "\n\n" + action + ":         " + Number(amount).toFixed(2) + " Br" +
    "\nFee:              0.00 Br" +
    "\n" + (action === "Sent to" ? "Recipient:        " : "Sender:           ") + counterparty +
    "\nReference:        " + String(transferId).padStart(5, "0").slice(-5) + "\n```";
}
const playerRef = id => db.ref("players/" + String(id));
const sessionRef = id => db.ref("botSessions/" + String(id));

async function ensureWalletFields(id) {
  const result = await playerRef(id).transaction(player => {
    if (!player) return null;
    if (player.balance == null) player.balance = 0;
    if (player.bonusBalance == null) player.bonusBalance = 0;
    return player;
  });
  return result.snapshot.val() || {};
}

function normalizeEthiopianPhone(value) {
  const compact = String(value || "").replace(/[\s()-]/g, "");
  if (/^\+251[79]\d{8}$/.test(compact)) return "0" + compact.slice(4);
  if (/^251[79]\d{8}$/.test(compact)) return "0" + compact.slice(3);
  if (/^0[79]\d{8}$/.test(compact)) return compact;
  return null;
}

async function isPhoneVerified(id) {
  const snap = await playerRef(id).once("value");
  const player = snap.val();
  return !!(player && player.phoneVerified === true && player.phoneNumber);
}

async function requestContact(chatId, id, firstName, referrerId) {
  await sessionRef(id).set({
    type: "registration",
    step: "contact",
    referrerId: referrerId || null,
    updatedAt: Date.now()
  });
  try {
    await bot.sendPhoto(chatId, WELCOME_IMAGE, {
      caption: "📱 WELCOME TO BINGO CHAMPIONS\n\nBefore using the bot, please verify your phone number. Tap the button below to share your own Telegram contact.",
      reply_markup: {
        keyboard: [[{ text: "📱 Share My Contact", request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true
      }
    });
  } catch (error) {
    console.error("Welcome photo message failed:", error.message);
    await bot.sendMessage(chatId, "📱 WELCOME TO BINGO CHAMPIONS\n\nBefore using the bot, please verify your phone number. Tap the button below to share your own Telegram contact.", {
      reply_markup: {
        keyboard: [[{ text: "📱 Share My Contact", request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true
      }
    });
  }
}

const validAmount = value => {
  const n = Number(String(value).replace(/,/g, "").trim());
  return Number.isSafeInteger(n) && n >= 10 ? n : null;
};

async function createPlayer(user, referrerId, phoneNumber) {
  const id = String(user.id);
  const result = await playerRef(id).transaction(player => {
    if (!player) {
      player = { telegramId: id, username: user.username || "", firstName: user.first_name || "", phoneNumber, phoneVerified: true, phoneVerifiedAt: Date.now(), balance: 0, bonusBalance: 0, createdAt: Date.now(), gamesPlayed: 0, gamesWon: 0 };
      if (referrerId && String(referrerId) !== id) player.referredBy = String(referrerId);
      return player;
    }
    if (player.phoneVerified === true && player.phoneNumber !== phoneNumber) return;
    player.username = user.username || player.username || "";
    player.firstName = user.first_name || player.firstName || "";
    player.phoneNumber = phoneNumber;
    player.phoneVerified = true;
    player.phoneVerifiedAt = player.phoneVerifiedAt || Date.now();
    if (!player.referredBy && referrerId && String(referrerId) !== id) player.referredBy = String(referrerId);
    return player;
  });
  if (!result.committed) throw new Error("This account already has a different verified phone number.");
  return result.snapshot.val();
}
async function changePlayerDisplayName(id, baseName) {
  const accountRef = playerRef(id);
  const accountSnapshot = await accountRef.once("value");
  const account = accountSnapshot.val();
  if (!account || account.phoneVerified !== true || !account.phoneNumber) {
    throw new Error("A verified phone number is required.");
  }

  const phoneDigits = String(account.phoneNumber).replace(/\D/g, "");
  if (phoneDigits.length < 4) throw new Error("Your verified phone number is invalid.");
  const displayName = baseName + " " + phoneDigits.slice(-4);
  if (account.displayName === displayName) {
    throw new Error("That is already your current display name.");
  }

  const now = Date.now();
  const lastChanged = Number(account.displayNameChangedAt || 0);
  const cooldown = 48 * 60 * 60 * 1000;
  if (lastChanged && now - lastChanged < cooldown) {
    const next = new Date(lastChanged + cooldown).toLocaleString("en-US", { timeZone: "Africa/Addis_Ababa" });
    throw new Error("You can change your display name again after the 48-hour waiting period. Next available: " + next);
  }

  const nameKey = baseName.toLowerCase() + "_" + phoneDigits.slice(-4);
  const nameRef = db.ref("displayNameIndex/" + nameKey);
  const reservation = await nameRef.transaction(currentId => {
    if (currentId && String(currentId) !== String(id)) return;
    return String(id);
  });
  if (!reservation.committed || String(reservation.snapshot.val()) !== String(id)) {
    throw new Error("That display name is already in use. Please choose another name.");
  }

  let abortReason = null;
  const saved = await accountRef.transaction(current => {
    abortReason = null;
    if (!current || current.phoneVerified !== true || !current.phoneNumber) {
      abortReason = "A verified phone number is required.";
      return;
    }
    const changedAt = Number(current.displayNameChangedAt || 0);
    if (changedAt && now - changedAt < cooldown) {
      abortReason = "The 48-hour name-change waiting period has not ended.";
      return;
    }
    current.displayName = displayName;
    current.displayNameChangedAt = now;
    return current;
  });

  if (!saved.committed) {
    await nameRef.transaction(currentId => String(currentId) === String(id) ? null : currentId);
    throw new Error(abortReason || "Unable to save your display name.");
  }

  const previousName = account.displayName;
  const previousMatch = previousName && previousName.match(/^([A-Z0-9]{3,7}) (\d{4})$/);
  if (previousMatch) {
    const previousKey = previousMatch[1].toLowerCase() + "_" + previousMatch[2];
    if (previousKey !== nameKey) {
      await db.ref("displayNameIndex/" + previousKey)
        .transaction(currentId => String(currentId) === String(id) ? null : currentId);
    }
  }
  return displayName;
}

async function sendHome(chatId, firstName) {
  const options = menu();
  try {
    await bot.sendPhoto(chatId, WELCOME_IMAGE, {
      caption: "🏆 BINGO CHAMPIONS\nWelcome " + (firstName || "Player") + "!\n\nChoose a service:",
      ...options
    });
  } catch (error) {
    console.error("Welcome photo message failed:", error.message);
    await bot.sendMessage(chatId, "🏆 BINGO CHAMPIONS\nWelcome " + (firstName || "Player") + "!\n\nChoose a service:", options);
  }
}
async function session(id) {
  const s = await sessionRef(id).once("value");
  return s.val();
}
async function begin(chatId, id, type, prompt) {
  await sessionRef(id).set({ type, step: "amount", updatedAt: Date.now() });
  await bot.sendMessage(chatId, prompt);
}
async function notifyAdmin(message, requestId, withdraw) {
  if (!ADMIN_ID) {
    console.warn("ADMIN_ID is not configured; money request saved without admin notification.");
    return;
  }
  const buttons = [[
    { text: withdraw ? "Mark Paid" : "Approve Deposit", callback_data: "a:approve:" + requestId },
    { text: "Reject", callback_data: "a:reject:" + requestId }
  ]];
  try { await bot.sendMessage(ADMIN_ID, message, { reply_markup: { inline_keyboard: buttons } }); }
  catch (e) { console.error("Admin notification failed:", e.message); }
}
async function getAddisDate() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Addis_Ababa", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(new Date());
  const v = {};
  parts.forEach(p => v[p.type] = p.value);
  return v.year + "-" + v.month + "-" + v.day;
}

bot.onText(/^\/start(?:\s+(.+))?$/, async (msg, match) => {
  try {
    const payload = (match && match[1] || "").trim();
    const ref = /^ref_(\d+)$/.exec(payload);
    const referrerId = ref ? ref[1] : null;
    const existingSnap = await playerRef(msg.from.id).once("value");
    const existing = existingSnap.val();

    if (existing && existing.phoneVerified === true && existing.phoneNumber) {
      await playerRef(msg.from.id).update({
        username: msg.from.username || existing.username || "",
        firstName: msg.from.first_name || existing.firstName || ""
      });
      await sendHome(msg.chat.id, msg.from.first_name);
      return;
    }

    await requestContact(msg.chat.id, String(msg.from.id), msg.from.first_name, referrerId);
  } catch (e) {
    console.error("Start error:", e);
    await bot.sendMessage(msg.chat.id, "Unable to start registration. Please try again.");
  }
});
bot.onText(/^\/(menu|help)$/, async msg => {
  if (!(await isPhoneVerified(msg.from.id))) {
    return requestContact(msg.chat.id, String(msg.from.id), msg.from.first_name, null);
  }
  return sendHome(msg.chat.id, msg.from.first_name);
});
bot.onText(/^\/cancel$/, async msg => {
  try {
    const s = await session(msg.from.id);
    if (s && s.type === "withdraw" && s.step === "method" && s.flowVersion !== 2) {
      // Refund only an unfinished legacy session that had already deducted the amount.
      await playerRef(msg.from.id).transaction(p => {
        if (!p) return p;
        p.balance = Number(p.balance || 0) + Number(s.amount || 0);
        return p;
      });
    }
    if (s && s.type === "player_transfer" && s.transferId) {
      await db.ref("walletTransfers/" + s.transferId).transaction(current => {
        if (current && current.status === "awaiting_confirmation") { current.status = "cancelled"; current.cancelledAt = Date.now(); }
        return current;
      });
    }
    await sessionRef(msg.from.id).remove();
    await bot.sendMessage(msg.chat.id, "Operation cancelled.", back());
  } catch (e) { console.error("Cancel error:", e); }
});
bot.onText(/^\/transfer$/, async msg => {
  const id = String(msg.from.id);
  if (!(await isPhoneVerified(id))) return requestContact(msg.chat.id, id, msg.from.first_name, null);
  await sessionRef(id).set({ type: "player_transfer", step: "phone", updatedAt: Date.now() });
  return bot.sendMessage(msg.chat.id, "Enter the recipient’s verified Ethiopian phone number (09xxxxxxxx or 07xxxxxxxx). Minimum 10 Br; fee 0 Br. Send /cancel to stop.");
});
bot.onText(/^\/balance$/, async msg => {
  if (!(await isPhoneVerified(msg.from.id))) {
    return requestContact(msg.chat.id, String(msg.from.id), msg.from.first_name, null);
  }
  const wallet = await ensureWalletFields(msg.from.id);
  await bot.sendMessage(msg.chat.id, formatAccountDetails(wallet), { ...back(), parse_mode: "Markdown" });
});
async function runPlayerMenuCommand(msg, action) {
  const id = String(msg.from.id);
  const chatId = msg.chat.id;
  if (!(await isPhoneVerified(id))) {
    return requestContact(chatId, id, msg.from.first_name, null);
  }
  try {
    if (action === "instructions") {
      return bot.sendMessage(chatId, "🏆 የዕለቱን ውድድር ለመቀላቀል፦\n\n1. Play Tournament የሚለውን ይጫኑ።\n2. የውድድሩን " + ENTRY_FEE + " ብር የመግቢያ ክፍያ በመክፈል ይመዝገቡ።\n3. ምዝገባው ከቀኑ 10:20 ላይ ይዘጋል።\n4. ከተመዘገቡ በኋላ Bracket ላይ የቡድንዎን እና የጨዋታ ሰዓትዎን ይመልከቱ።\n5. የጨዋታዎ ሰዓት ሲደርስ ካርቴላ ለመምረጥ 60 ሰከንድ ያገኛሉ።\n6. ጨዋታው በራስ-ሰር ይጀምራል፤ ቁጥሮችም በተከታታይ ይጠራሉ። አሸናፊ ለመሆን ትክክለኛውን የBINGO ቅርጽ ሲያሟሉ BINGO ይጫኑ።\n7. ከቡድን ደረጃ በማለፍ ወደ ቀጣይ ዙሮች፣ ግማሽ ፍጻሜ እና የመጨረሻ ጨዋታ ይደርሳሉ።\n\n🏅 በውድድሩ ይሳተፉ፣ ይወዳደሩ፣ እስከ ፍጻሜውም ይድረሱ!", back());
    }
    if (action === "matches") {
      const date = await getAddisDate();
      const snap = await db.ref("tournaments/" + date + "/playerAssignments/" + id).once("value");
      const a = snap.val();
      const stageName = a && a.roundLabel ? a.roundLabel : a ? "Group " + a.groupNumber : "";
      const body = a ? "Today's tournament: " + date + "\nStage: " + stageName + "\nMatch: " + a.matchId + "\nStatus: " + a.status : "No match assignment found for today yet.";
      return bot.sendMessage(chatId, "🎮 MY MATCHES\n\n" + body, back());
    }
    if (action === "history") {
      const snap = await playerRef(id).child("transactions").orderByChild("createdAt").limitToLast(10).once("value");
      const list = Object.values(snap.val() || {}).sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0));
      const body = list.length ? list.map(t => (t.type || "Transaction") + ": " + (t.amount || 0) + " Br — " + (t.status || "recorded")).join("\n") : "No transactions recorded yet.";
      return bot.sendMessage(chatId, "🧾 TRANSACTION HISTORY\n\n" + body, back());
    }
    if (action === "results") {
      const tournamentSnap = await db.ref("tournaments").orderByKey().limitToLast(10).once("value");
      const tournaments = tournamentSnap.val() || {};
      const wins = [];
      for (const [date, tournament] of Object.entries(tournaments).reverse()) {
        const groups = tournament && tournament.groups || {};
        for (const group of Object.values(groups)) {
          if (!group || !group.matchId) continue;
          const matchSnap = await db.ref("tournaments/" + date + "/matches/" + group.matchId).once("value");
          const match = matchSnap.val();
          if (match && match.winner && String(match.winner.telegramId) === id) {
            wins.push("🏆 " + date + " — Group " + group.groupNumber);
          }
        }
      }
      return bot.sendMessage(chatId, wins.length ? "🏅 YOUR RECENT WINS\n\n" + wins.join("\n") : "No wins have been recorded for your account yet.", back());
    }
    if (action === "notifications") {
      const p = (await playerRef(id).once("value")).val() || {};
      const enabled = p.notificationsEnabled !== false;
      return bot.sendMessage(chatId, "🔔 MATCH NOTIFICATIONS\n\nStatus: " + (enabled ? "ON" : "OFF") + "\n\nChoose whether to receive match-start and board-selection alerts.", {
        reply_markup: { inline_keyboard: [
          [{ text: "Turn ON", callback_data: "n:on" }, { text: "Turn OFF", callback_data: "n:off" }],
          [{ text: "⬅️ Main Menu", callback_data: "m:home" }]
        ] }
      });
    }
    if (action === "support") {
      const contact = SUPPORT_USERNAME ? "\n\nSupport: @" + SUPPORT_USERNAME.replace(/^@/, "") : "\n\nPlease use the official support channel.";
      return bot.sendMessage(chatId, "🆘 SUPPORT\n\nFor account, payment, or tournament help." + contact, back());
    }
  } catch (error) {
    console.error("Player menu command failed:", action, error);
    return bot.sendMessage(chatId, "Unable to open this service right now. Please try again.");
  }
}
bot.onText(/^\/instructions$/, msg => runPlayerMenuCommand(msg, "instructions"));
bot.onText(/^\/matches$/, msg => runPlayerMenuCommand(msg, "matches"));
bot.onText(/^\/history$/, msg => runPlayerMenuCommand(msg, "history"));
bot.onText(/^\/results$/, msg => runPlayerMenuCommand(msg, "results"));
bot.onText(/^\/notifications$/, msg => runPlayerMenuCommand(msg, "notifications"));
bot.onText(/^\/support$/, msg => runPlayerMenuCommand(msg, "support"));


bot.on("callback_query", async q => {
  const data = String(q.data || "");
  const id = String(q.from.id);
  const chatId = q.message.chat.id;
  try {
    await bot.answerCallbackQuery(q.id);
    if (data.startsWith("m:") || data.startsWith("n:") || data.startsWith("t:")) {
      if (!(await isPhoneVerified(id))) {
        await requestContact(chatId, id, q.from.first_name, null);
        return;
      }
    }

    if (data === "p:change") {
      const account = (await playerRef(id).once("value")).val() || {};
      if (account.phoneVerified !== true || !account.phoneNumber) {
        return bot.sendMessage(chatId, "Your phone number must be verified before changing your display name.", back());
      }
      const remaining = 48 * 60 * 60 * 1000 - (Date.now() - Number(account.displayNameChangedAt || 0));
      if (account.displayNameChangedAt && remaining > 0) {
        const next = new Date(Date.now() + remaining).toLocaleString("en-US", { timeZone: "Africa/Addis_Ababa" });
        return bot.sendMessage(chatId, "You can change your display name again after the 48-hour waiting period.\nNext available: " + next, back());
      }
      await sessionRef(id).set({ type: "display_name_change", step: "name", updatedAt: Date.now() });
      return bot.sendMessage(chatId, "Enter your new name using 3–7 letters or numbers.\n\nYour verified phone's last 4 digits will be added automatically. Example: ABEBE 4821.\n\nSend /cancel to stop.");
    }

    if (data.startsWith("m:")) {
      const action = data.slice(2);
      if (action === "home") return sendHome(chatId, q.from.first_name);
      if (action === "balance") {
        const wallet = await ensureWalletFields(id);
        return bot.sendMessage(chatId, formatAccountDetails(wallet), { ...back(), parse_mode: "Markdown" });
      }
      if (action === "deposit") {
        await sessionRef(id).set({ type: "deposit", step: "provider", updatedAt: Date.now() });
        return bot.sendMessage(chatId, "💳 Choose your deposit method:", {
          reply_markup: { inline_keyboard: [
            [{ text: "📱 Telebirr", callback_data: "d:telebirr" }],
            [{ text: "🏦 CBE Birr", callback_data: "d:cbe" }],
            [{ text: "⬅️ Main Menu", callback_data: "m:home" }]
          ] }
        });
      }
      if (action === "withdraw") return begin(chatId, id, "withdraw", "💸 የሚያወጡትን የገንዘብ መጠን በብር ያስገቡ።");
      if (action === "transfer") {
        await sessionRef(id).set({ type: "player_transfer", step: "phone", updatedAt: Date.now() });
        return bot.sendMessage(chatId, "Enter the recipient’s verified Ethiopian phone number (09xxxxxxxx or 07xxxxxxxx). Minimum 10 Br; fee 0 Br. Send /cancel to stop.");
      }
      if (action === "profile") {
        const p = await ensureWalletFields(id);
        const currentName = p.displayName || "Not set";
        return bot.sendMessage(chatId, "👤 PROFILE\n```\nDisplay name:    " + currentName + "\nUsername:        " + (p.username ? "@" + p.username : "Not set") + "\nVerified phone:  " + (p.phoneNumber || "Not verified") + "\nTelegram ID:     " + id + "\nMain balance:    " + Number(p.balance || 0) + " Br\nBonus balance:   " + Number(p.bonusBalance || 0) + " Br\n```", {
          reply_markup: { inline_keyboard: [
            [{ text: "✏️ Change Display Name", callback_data: "p:change" }],
            [{ text: "⬅️ Main Menu", callback_data: "m:home" }]
          ] },
          parse_mode: "Markdown"
        });
      }
      if (action === "instructions") {
        return bot.sendMessage(chatId, "🏆 የዕለቱን ውድድር ለመቀላቀል፦\n\n1. Play Tournament የሚለውን ይጫኑ።\n2. የውድድሩን " + ENTRY_FEE + " ብር የመግቢያ ክፍያ በመክፈል ይመዝገቡ።\n3. ምዝገባው ከቀኑ 10:20 ላይ ይዘጋል።\n4. ከተመዘገቡ በኋላ Bracket ላይ የቡድንዎን እና የጨዋታ ሰዓትዎን ይመልከቱ።\n5. የጨዋታዎ ሰዓት ሲደርስ ካርቴላ ለመምረጥ 60 ሰከንድ ያገኛሉ።\n6. ጨዋታው በራስ-ሰር ይጀምራል፤ ቁጥሮችም በተከታታይ ይጠራሉ። አሸናፊ ለመሆን ትክክለኛውን የBINGO ቅርጽ ሲያሟሉ BINGO ይጫኑ።\n7. ከቡድን ደረጃ በማለፍ ወደ ቀጣይ ዙሮች፣ ግማሽ ፍጻሜ እና የመጨረሻ ጨዋታ ይደርሳሉ።\n\n🏅 በውድድሩ ይሳተፉ፣ ይወዳደሩ፣ እስከ ፍጻሜውም ይድረሱ!", back());
      }
      if (action === "notifications") {
        const p = (await playerRef(id).once("value")).val() || {};
        const enabled = p.notificationsEnabled !== false;
        return bot.sendMessage(chatId, "🔔 MATCH NOTIFICATIONS\n\nStatus: " + (enabled ? "ON" : "OFF") + "\n\nChoose whether to receive match-start and board-selection alerts.", {
          reply_markup: { inline_keyboard: [
            [{ text: "Turn ON", callback_data: "n:on" }, { text: "Turn OFF", callback_data: "n:off" }],
            [{ text: "⬅️ Main Menu", callback_data: "m:home" }]
          ] }
        });
      }
      if (action === "support") {
        const contact = SUPPORT_USERNAME ? "\n\nSupport: @" + SUPPORT_USERNAME.replace(/^@/, "") : "\n\nPlease use the official support channel.";
        return bot.sendMessage(chatId, "🆘 SUPPORT\n\nFor account, payment, or tournament help." + contact, back());
      }
      if (action === "history") {
        const snap = await playerRef(id).child("transactions").orderByChild("createdAt").limitToLast(10).once("value");
        const list = Object.values(snap.val() || {}).sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0));
        const body = list.length ? list.map(t => (t.type || "Transaction") + ": " + (t.amount || 0) + " Br — " + (t.status || "recorded")).join("\n") : "No transactions recorded yet.";
        return bot.sendMessage(chatId, "🧾 TRANSACTION HISTORY\n\n" + body, back());
      }
      if (action === "referrals") {
        const p = (await playerRef(id).once("value")).val() || {};
        const countSnap = await db.ref("players").orderByChild("referredBy").equalTo(id).once("value");
        const paid = Object.values(p.referralRewards || {}).filter(x => x && x.status === "paid").length;
        const me = await bot.getMe();
        const link = "https://t.me/" + me.username + "?start=ref_" + id;
        const shareUrl = "https://t.me/share/url?url=" + encodeURIComponent(link) +
          "&text=" + encodeURIComponent("Join me on Bingo Champions!");
        return bot.sendMessage(chatId, "🎁 ቦነስ እና ሪፈራል\n\nየጋበዙዋቸው ተጫዋቾች፦ " + Object.keys(countSnap.val() || {}).length + "\nየተሳኩ ሪፈራሎች፦ " + paid + "\nሽልማት፦ ለአንድ ተጫዋች " + REFERRAL_REWARD + " ብር።\n\nየተጋበዘው ተጫዋች በተሳካ ሁኔታ ለውድድር ከተመዘገበ በኋላ ሽልማቱ ወደ Bonus ሂሳብዎ ይገባል።", {
          reply_markup: {
            inline_keyboard: [
              [{ text: "📤 Share / Forward Referral Link", url: shareUrl }],
              [{ text: "⬅️ Main Menu", callback_data: "m:home" }]
            ]
          }
        });
      }
      if (action === "matches") {
        const date = await getAddisDate();
        const snap = await db.ref("tournaments/" + date + "/playerAssignments/" + id).once("value");
        const a = snap.val();
        const stageName = a && a.roundLabel ? a.roundLabel : a ? "Group " + a.groupNumber : "";
        const body = a ? "Today's tournament: " + date + "\nStage: " + stageName + "\nMatch: " + a.matchId + "\nStatus: " + a.status : "No match assignment found for today yet.";
        return bot.sendMessage(chatId, "🎮 MY MATCHES\n\n" + body, back());
      }
      if (action === "results") {
        const tournamentSnap = await db.ref("tournaments").orderByKey().limitToLast(10).once("value");
        const tournaments = tournamentSnap.val() || {};
        const wins = [];
        for (const [date, tournament] of Object.entries(tournaments).reverse()) {
          const groups = tournament && tournament.groups || {};
          for (const group of Object.values(groups)) {
            if (!group || !group.matchId) continue;
            const matchSnap = await db.ref("tournaments/" + date + "/matches/" + group.matchId).once("value");
            const match = matchSnap.val();
            if (match && match.winner && String(match.winner.telegramId) === id) {
              wins.push("🏆 " + date + " — Group " + group.groupNumber);
            }
          }
        }
        return bot.sendMessage(chatId, wins.length ? "🏅 YOUR RECENT WINS\n\n" + wins.join("\n") : "No wins have been recorded for your account yet.", back());
      }
    }

    if (data.startsWith("x:cancel:")) {
      const transferId = data.slice("x:cancel:".length);
      const cancelled = await cancelPlayerTransfer(db, transferId, id);
      if (!cancelled) return bot.sendMessage(chatId, "This transfer can no longer be cancelled. If confirmation was started, check its status before retrying.", back());
      await sessionRef(id).remove();
      return bot.sendMessage(chatId, "Transfer cancelled. No money was moved.", back());
    }
    if (data.startsWith("x:confirm:")) {
      const transferId = data.slice("x:confirm:".length);
      const ref = db.ref("walletTransfers/" + transferId);
      const claim = await ref.transaction(current => {
        // Returning undefined aborts an RTDB transaction. Return null for an
        // initial local null so the SDK can retry with the server value.
        if (!current) return null;
        if (String(current.senderId) !== id) return;
        if (current.status === "awaiting_confirmation") {
          current.status = "processing";
          current.confirmedAt = Date.now();
          return current;
        }
        if (["processing", "credit_pending"].includes(current.status)) return current;
        return;
      });
      const latest = claim.snapshot.val();
      if (!latest || String(latest.senderId) !== id) return bot.sendMessage(chatId, "Transfer record not found. No money was moved by this attempt.", back());
      if (latest.status === "cancelled") return bot.sendMessage(chatId, "This transfer was cancelled. No money was moved.", back());
      if (latest.status === "completed") {
        await sessionRef(id).remove();
        return bot.sendMessage(chatId, "This transfer has already been completed.", back());
      }
      if (!["processing", "credit_pending"].includes(latest.status)) return bot.sendMessage(chatId, "This transfer cannot be processed. Current status: " + String(latest.status || "unknown") + ".", back());
      try {
        const result = await processPlayerTransfer(db, transferId, id);
        if (result.status !== "completed") {
          return bot.sendMessage(chatId, "⚠️ Your Main Balance was debited, but the recipient’s Bonus credit is still pending. Do not send the money again. Use Confirm Transfer again later or contact support with reference: " + transferId, back());
        }
        await sessionRef(id).remove();
        const sender = (await playerRef(id).once("value")).val() || {};
        const receiver = (await playerRef(latest.recipientId).once("value")).val() || {};
        await bot.sendMessage(chatId, formatTransferReceipt(
          sender,
          "✅ TRANSFER SENT",
          "Sent to",
          receiver.displayName || receiver.firstName || "Player",
          latest.amount,
          latest.publicReference || String(transferId).slice(-5)
        ), { ...back(), parse_mode: "Markdown" });
        try {
          await bot.sendMessage(String(latest.recipientId), formatTransferReceipt(
            receiver,
            "🎁 BONUS RECEIVED",
            "Received from",
            sender.displayName || sender.firstName || "A player",
            latest.amount,
            latest.publicReference || String(transferId).slice(-5)
          ), { parse_mode: "Markdown" });
        } catch (notifyError) {
          console.error("P2P recipient notification failed:", notifyError.message);
        }
        return;
      } catch (error) {
        console.error("P2P transfer processing failed:", { transferId, senderId: id, message: error.message });
        const state = (await ref.once("value")).val() || {};
        const debitRecord = (await playerRef(id).child("transferDebits/" + transferId).once("value")).val();
        if (state.status === "completed") {
          return bot.sendMessage(chatId, "✅ Transfer " + transferId + " is completed. A notification could not be delivered; check your transaction history.", back());
        }
        if (state.debitCompleted || debitRecord) {
          return bot.sendMessage(chatId, "⚠️ Your Main debit is recorded, but the transfer is not yet confirmed complete. Do not send again. Contact support with reference: " + transferId, back());
        }
        return bot.sendMessage(chatId, "❌ Transfer was not completed and no sender debit is recorded. Reference: " + transferId, back());
      }
    }

    if (data === "d:telebirr" || data === "d:cbe") {
      const current = await session(id);
      if (!current || current.type !== "deposit" || current.step !== "provider") {
        return bot.sendMessage(chatId, "This deposit session has expired. Please start again.", back());
      }
      const provider = data === "d:telebirr" ? "Telebirr" : "CBE Birr";
      const account = data === "d:telebirr" ? TELEBIRR_ACCOUNT : CBE_BIRR_ACCOUNT;
      if (!account) {
        return bot.sendMessage(chatId, provider + " deposit account is not configured yet. Please contact support.", back());
      }
      await sessionRef(id).set({ type: "deposit", step: "amount", provider, account, updatedAt: Date.now() });
      return bot.sendMessage(chatId,
        "💳 DEPOSIT — " + provider + "\n\nEnter the amount in Br that you want to deposit. I will then show you the payment account and instructions."
      );
    }

    if (data === "n:on" || data === "n:off") {
      await playerRef(id).update({ notificationsEnabled: data === "n:on" });
      return bot.sendMessage(chatId, "Match notifications are now " + (data === "n:on" ? "ON." : "OFF."), back());
    }

    if (data === "w:telebirr" || data === "w:cbe") {
      const current = await session(id);
      if (!current || current.type !== "withdraw" || current.step !== "method" || current.flowVersion !== 2) {
        return bot.sendMessage(chatId, "የገንዘብ ማውጣት ሂደትዎ ጊዜው አልፎበታል። እባክዎ እንደገና ይጀምሩ።", back());
      }
      const method = data === "w:telebirr" ? "Telebirr" : "CBE Birr";
      await sessionRef(id).update({ step: "firstName", method });
      return bot.sendMessage(chatId, "በ" + method + " ሂሳብዎ ላይ የተመዘገበውን የመጀመሪያ ስም ያስገቡ።");
    }

    if (data.startsWith("a:") && ADMIN_ID && id === ADMIN_ID) {
      const parts = data.split(":");
      const decision = parts[1], requestId = parts[2];
      const ref = db.ref("moneyRequests/" + requestId);
      const snap = await ref.once("value");
      const request = snap.val();
      if (!request || request.status !== "pending") return bot.sendMessage(chatId, "This request is no longer pending.");
      if (decision === "reject") {
        if (request.type === "withdraw") {
          await playerRef(request.telegramId).transaction(p => {
            if (!p) return p;
            p.withdrawalReservations = p.withdrawalReservations || {};
            const reservation = p.withdrawalReservations[requestId];
            if (reservation && reservation.status === "pending") {
              p.balance = Number(p.balance || 0) + Number(request.amount);
              p.withdrawalHold = Math.max(0, Number(p.withdrawalHold || 0) - Number(request.amount));
              reservation.status = "refunded";
              reservation.refundedAt = Date.now();
            } else if (!reservation) {
              // Compatibility with requests created before the hold-based flow.
              p.withdrawalRefunds = p.withdrawalRefunds || {};
              if (!p.withdrawalRefunds[requestId]) {
                p.balance = Number(p.balance || 0) + Number(request.amount);
                p.withdrawalRefunds[requestId] = { amount: Number(request.amount), refundedAt: Date.now() };
              }
            }
            p.transactions = p.transactions || {};
            if (p.transactions[requestId]) p.transactions[requestId].status = "refunded";
            return p;
          });
        }
        await ref.update({ status: "rejected", reviewedAt: Date.now(), reviewedBy: id });
        await bot.sendMessage(request.telegramId, "Your " + request.type + " request was rejected. Any reserved withdrawal amount has been returned.");
        return bot.sendMessage(chatId, "Request rejected.");
      }
      if (decision === "approve") {
        if (request.type === "withdraw") {
          const release = await playerRef(request.telegramId).transaction(p => {
            if (!p) return p;
            p.withdrawalReservations = p.withdrawalReservations || {};
            const reservation = p.withdrawalReservations[requestId];
            if (reservation && reservation.status === "pending") {
              p.withdrawalHold = Math.max(0, Number(p.withdrawalHold || 0) - Number(request.amount));
              reservation.status = "paid";
              reservation.paidAt = Date.now();
            }
            return p;
          });
          if (!release.committed) return bot.sendMessage(chatId, "Withdrawal could not be finalized.");
        }
        if (request.type === "deposit") {
          const credit = await playerRef(request.telegramId).transaction(p => {
            if (!p) return p;
            p.depositCredits = p.depositCredits || {};
            if (p.depositCredits[requestId]) return p;
            p.balance = Number(p.balance || 0) + Number(request.amount);
            p.depositCredits[requestId] = { amount: Number(request.amount), creditedAt: Date.now() };
            p.transactions = p.transactions || {};
            p.transactions[requestId] = { type: "deposit", amount: Number(request.amount), status: "approved", createdAt: Date.now() };
            return p;
          });
          if (!credit.committed) return bot.sendMessage(chatId, "Deposit could not be credited.");
        }
        const finalStatus = request.type === "withdraw" ? "paid" : "approved";
        await ref.update({ status: finalStatus, reviewedAt: Date.now(), reviewedBy: id });
        await playerRef(request.telegramId).child("transactions/" + requestId).update({
          status: finalStatus,
          reviewedAt: Date.now()
        });
        await bot.sendMessage(request.telegramId, request.type === "withdraw"
          ? "✅ የጠየቁት የገንዘብ መጠን ተከፍሏል።\\n\\nWithdrawal receipt\\n\\nAmount:       " + Number(request.amount).toFixed(2) + " Br\\nMethod:       " + request.method + "\\nName:         " + request.firstName + "\\nAccount:      " + request.accountNumber + "\\nStatus:       PAID"
          : "✅ ገቢ ተደርጓል።\\n\\nDeposit receipt\\n\\nAmount:       " + Number(request.amount).toFixed(2) + " Br\\nMethod:       " + request.method + "\\nStatus:       APPROVED");
        return bot.sendMessage(chatId, request.type === "withdraw" ? "Withdrawal marked paid." : "Deposit approved and credited.");
      }
    }
  } catch (e) {
    console.error("Bot callback error:", e);
    try { await bot.answerCallbackQuery(q.id, { text: "Action failed." }); } catch (_) {}
  }
});

bot.on("message", async msg => {
  const id = String(msg.from.id);
  try {
    if (msg.contact) {
      const current = await session(id);
      if (!current || current.type !== "registration" || current.step !== "contact") {
        return bot.sendMessage(msg.chat.id, "Please send /start first to begin phone verification.");
      }
      if (!msg.contact.user_id || String(msg.contact.user_id) !== id) {
        return bot.sendMessage(msg.chat.id, "❌ Please use the Share My Contact button to share your own Telegram contact. Another person's contact cannot be used.");
      }

      const phoneNumber = normalizeEthiopianPhone(msg.contact.phone_number);
      if (!phoneNumber) {
        return bot.sendMessage(msg.chat.id, "❌ We could not verify this as an Ethiopian mobile number. Please share a number in the format 09xxxxxxxx or 07xxxxxxxx.");
      }

      const existing = (await playerRef(id).once("value")).val();
      if (existing && existing.phoneVerified === true && existing.phoneNumber && existing.phoneNumber !== phoneNumber) {
        return bot.sendMessage(msg.chat.id, "This account already has a different verified phone number. Please contact support to update it.");
      }

      const indexRef = db.ref("phoneNumberIndex/" + phoneNumber);
      const claim = await indexRef.transaction(currentId => {
        if (currentId && String(currentId) !== id) return;
        return id;
      });

      if (!claim.committed || String(claim.snapshot.val()) !== id) {
        return bot.sendMessage(msg.chat.id, "❌ This phone number is already linked to another Bingo Champions account. Please use your own registered number.");
      }

      await createPlayer(msg.from, current.referrerId, phoneNumber);
      await sessionRef(id).remove();
      await bot.sendMessage(msg.chat.id, "✅ Phone number verified and account registered successfully.", {
        reply_markup: { remove_keyboard: true }
      });
      return sendHome(msg.chat.id, msg.from.first_name);
    }

    if (!msg.text || msg.text.startsWith("/")) return;
    const s = await session(id);
    if (!s) return;
    if (s.type === "registration" && s.step === "contact") {
      return bot.sendMessage(msg.chat.id, "Please tap the 📱 Share My Contact button below to verify your own phone number.");
    }
    if (!(await isPhoneVerified(id))) {
      return requestContact(msg.chat.id, id, msg.from.first_name, null);
    }
    const value = msg.text.trim();

    if (s.type === "display_name_change" && s.step === "name") {
      const baseName = value.toUpperCase();
      if (!/^[A-Z0-9]{3,7}$/.test(baseName)) {
        return bot.sendMessage(msg.chat.id, "Name must contain 3–7 letters or numbers, with no spaces. Try again or send /cancel.");
      }
      try {
        const updatedName = await changePlayerDisplayName(id, baseName);
        await sessionRef(id).remove();
        return bot.sendMessage(msg.chat.id, "✅ Your display name is now: " + updatedName + "\n\nYou can change it again after 48 hours.", back());
      } catch (error) {
        return bot.sendMessage(msg.chat.id, error.message || "Unable to change your display name. Please try again.", back());
      }
    }

    if (s.type === "player_transfer" && s.step === "phone") {
      const phoneNumber = normalizeEthiopianPhone(value);
      if (!phoneNumber) return bot.sendMessage(msg.chat.id, "Enter a valid Ethiopian mobile number: 09xxxxxxxx or 07xxxxxxxx.");
      const recipientIdValue = (await db.ref("phoneNumberIndex/" + phoneNumber).once("value")).val();
      if (!recipientIdValue) return bot.sendMessage(msg.chat.id, "No registered player was found with that verified phone number. Try again or send /cancel.");
      const recipientId = String(recipientIdValue);
      if (recipientId === id) return bot.sendMessage(msg.chat.id, "You cannot transfer to your own account. Enter another player’s phone number.");
      const recipient = (await playerRef(recipientId).once("value")).val();
      if (!recipient || recipient.phoneVerified !== true || normalizeEthiopianPhone(recipient.phoneNumber) !== phoneNumber) return bot.sendMessage(msg.chat.id, "That number is not linked to an active verified player account. Try again.");
      await sessionRef(id).update({ step: "amount", recipientId, recipientPhone: phoneNumber, recipientName: recipient.displayName || recipient.firstName || "Player" });
      return bot.sendMessage(msg.chat.id, "Recipient: " + (recipient.displayName || recipient.firstName || "Player") + "\nPhone: " + phoneNumber + "\n\nEnter the amount in whole Birr. Minimum: 10 Br. Fee: 0 Br.");
    }
    if (s.type === "player_transfer" && s.step === "amount") {
      const amount = validAmount(value);
      if (!amount || amount > 1000000) return bot.sendMessage(msg.chat.id, "Enter a whole Birr amount from 10 to 1,000,000 Br.");
      const sender = (await playerRef(id).once("value")).val();
      if (!sender || Number(sender.balance || 0) < amount) return bot.sendMessage(msg.chat.id, "Your Main Balance is not enough. Transfers are deducted from Main Balance only.");
      const recipient = (await playerRef(s.recipientId).once("value")).val();
      if (!recipient || recipient.phoneVerified !== true || normalizeEthiopianPhone(recipient.phoneNumber) !== s.recipientPhone) { await sessionRef(id).remove(); return bot.sendMessage(msg.chat.id, "Recipient verification failed. Please start again.", back()); }
      const transferId = crypto.randomUUID();
      let publicReference = null;
      for (let attempt = 0; attempt < 20 && !publicReference; attempt++) {
        const candidate = String(crypto.randomInt(10000, 100000));
        const reservation = await db.ref("walletTransferReferences/" + candidate).transaction(current => current || transferId);
        if (reservation.committed && reservation.snapshot.val() === transferId) publicReference = candidate;
      }
      if (!publicReference) throw new Error("Unable to reserve a five-digit transfer reference. Please try again.");
      const transfer = { transferId, publicReference, senderId: id, recipientId: String(s.recipientId), senderPhone: normalizeEthiopianPhone(sender.phoneNumber), recipientPhone: s.recipientPhone, amount, fee: 0, status: "awaiting_confirmation", createdAt: Date.now() };
      const created = await db.ref("walletTransfers/" + transferId).transaction(current => current || transfer);
      if (!created.committed || !created.snapshot.val() || String(created.snapshot.val().senderId) !== id) throw new Error("Unable to create transfer confirmation record.");
      await sessionRef(id).set({ type: "player_transfer", step: "confirm", transferId, updatedAt: Date.now() });
      return bot.sendMessage(msg.chat.id, "🔁 CONFIRM TRANSFER\n\nTo: " + (recipient.displayName || recipient.firstName || "Player") + "\nPhone: " + s.recipientPhone + "\nAmount: " + amount + " Br\nFee: 0 Br\nTotal: " + amount + " Br\n\nThis will be deducted from your Main Balance and added to the receiver’s Bonus Balance. Bonus transfers cannot be withdrawn directly.\n\nConfirm?", { reply_markup: { inline_keyboard: [[{ text: "✅ Confirm Transfer", callback_data: "x:confirm:" + transferId }], [{ text: "❌ Cancel", callback_data: "x:cancel:" + transferId }]] } });
    }

    if (s.type === "deposit" && s.step === "amount") {
      const amount = Number(String(value).replace(/,/g, "").trim());
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000 || Math.round(amount * 100) !== amount * 100) {
        return bot.sendMessage(msg.chat.id, "Enter a valid amount in Br (up to two decimal places).");
      }
      const account = s.account || (s.provider === "Telebirr" ? TELEBIRR_ACCOUNT : CBE_BIRR_ACCOUNT);
      if (!account) {
        await sessionRef(id).remove();
        return bot.sendMessage(msg.chat.id, "The payment account is not configured. Please contact support.", back());
      }
      await sessionRef(id).update({ step: "confirmationSms", amount });
      const providerLabel = s.provider === "Telebirr" ? "የቴሌብር" : "የCBE Birr";
      const instructions =
        "💳 " + s.provider.toUpperCase() + " DEPOSIT\n\n" +
        providerLabel + " አካውንት: " + account + "\n\n" +
        "1. ከላይ ባለው አካውንት " + amount.toFixed(2) + " ብር ያስገቡ።\n\n" +
        "2. የሚልኩት የገንዘብ መጠን እና እዚህ ያስገቡት የብር መጠን ተመሳሳይ መሆኑን ያረጋግጡ።\n\n" +
        "3. ክፍያውን ከፈጸሙ በኋላ የከፈሉበትን መረጃ የያዘ የማረጋገጫ SMS ይደርስዎታል።\n\n" +
        "4. የግብይት መለያ ቁጥሩን (Transaction ID) ብቻ ወይም ሙሉውን የክፍያ SMS ኮፒ በማድረግ እዚህ paste ያድርጉ።\n\n" +
        "ማሳሰቢያ፦ ከላይ ወደተሰጠው አካውንት ብቻ ገንዘብ መላክዎን ያረጋግጡ።\n\n" +
        "👇 Transaction ID ወይም ሙሉውን የክፍያ SMS እዚህ ይላኩ።";
      return bot.sendMessage(msg.chat.id, instructions + "\n\nSend /cancel to stop.");
    }
    if (s.type === "deposit" && s.step === "confirmationSms") {
      if (value.length < 8 || value.length > 5000) {
        return bot.sendMessage(msg.chat.id, "Please send the transaction ID or paste the complete payment confirmation SMS.");
      }
      const playerInput = parsePlayerConfirmationSms(value, s.provider);
      if (!playerInput || !playerInput.transactionIds.length) {
        return bot.sendMessage(msg.chat.id, "❌ We could not identify a transaction ID. Please send the transaction ID or paste the complete payment SMS.");
      }

      // Resolve player-provided ID candidates against Firebase. The forwarded
      // incoming-payment record is the only source of amount and payment time.
      const matches = [];
      for (const candidateId of playerInput.transactionIds) {
        const candidatePayment = (await db.ref("incomingPaymentSms/" + candidateId).once("value")).val();
        if (!candidatePayment) continue;
        matches.push({ transactionId: candidateId, payment: candidatePayment });
      }
      if (matches.length > 1) {
        return bot.sendMessage(msg.chat.id, "❌ More than one payment reference was found in that text. Please send only the transaction ID.");
      }
      if (!matches.length) {
        return bot.sendMessage(msg.chat.id, "❌ We could not find this transaction ID in the payment notifications received by our system. Please check the ID and make sure the payment SMS was forwarded to us.");
      }

      const { transactionId } = matches[0];
      let payment = matches[0].payment;
      if (payment.status === "credited") {
        await sessionRef(id).remove();
        return bot.sendMessage(msg.chat.id, payment.creditedTo === id
          ? "This transaction has already been credited to your account."
          : "❌ This transaction has already been used.", back());
      }
      const paymentTime = Number(payment.transactionTime || payment.receivedAt || 0);
      if (Number(payment.amount) !== Number(s.amount) || !payment.receivedAt ||
          !paymentTime || Date.now() - paymentTime > 72 * 60 * 60 * 1000 ||
          paymentTime > Date.now() + 5 * 60 * 1000) {
        return bot.sendMessage(msg.chat.id, "❌ The payment record does not match your requested deposit amount, or it is outside the 72-hour verification period. Please check the transaction ID and deposit amount.");
      }
      const paymentRef = db.ref("incomingPaymentSms/" + transactionId);
      let claimRejectReason = null;
      let claim;
      try {
        claim = await paymentRef.transaction(current => {
          claimRejectReason = null;
          if (!current) {
        // RTDB can invoke a transaction callback with an initial local null.
        // Return null (not undefined) so the SDK retries with the server value.
        claimRejectReason = "record_missing";
        return null;
      }
          if (Number(current.amount) !== Number(s.amount)) { claimRejectReason = "requested_amount_mismatch"; return; }
          const time = Number(current.transactionTime || current.receivedAt || 0);
          if (!current.receivedAt) { claimRejectReason = "receivedAt_missing"; return; }
          if (Date.now() - time > 72 * 60 * 60 * 1000) { claimRejectReason = "older_than_72_hours"; return; }
          if (time > Date.now() + 5 * 60 * 1000) { claimRejectReason = "timestamp_in_future"; return; }
          if (current.status === "available") {
            current.status = "claimed"; current.claimedBy = id; current.claimedAt = Date.now();
            return current;
          }
          if (current.status === "claimed" && current.claimedBy === id) return current;
          claimRejectReason = "status_not_available_or_owned";
          return;
        });
      } catch (error) {
        console.error("[DEPOSIT_CLAIM] Firebase transaction error", {
          transactionId, provider: s.provider, code: error.code || null, message: error.message
        });
        throw error;
      }
      payment = claim.snapshot.val();
      if (!claim.committed || !payment || payment.claimedBy !== id || Number(payment.amount) !== Number(s.amount)) {
        console.warn("[DEPOSIT_CLAIM] Rejected", {
          transactionId, provider: s.provider, reason: claimRejectReason || "transaction_not_committed",
          committed: claim.committed, status: payment && payment.status || null,
          hasReceivedAt: !!(payment && payment.receivedAt),
          hasClaimedBy: !!(payment && payment.claimedBy),
          amountMatches: !!(payment && Number(payment.amount) === Number(s.amount)),
        });
        return bot.sendMessage(msg.chat.id, "❌ This payment SMS has already been used or could not be verified. Please contact support if you believe this is an error.", back());
      }
      const creditedBefore = (await playerRef(id).child("depositCredits/" + transactionId).once("value")).exists();
      const credit = await playerRef(id).transaction(player => {
        // RTDB may first invoke this callback with a local null; return null
        // so the SDK can retry against the server value before aborting.
        if (!player) return null;
        player.depositCredits = player.depositCredits || {};
        if (player.depositCredits[transactionId]) return player;
        player.balance = Number(player.balance || 0) + Number(s.amount);
        player.depositCredits[transactionId] = { amount: Number(s.amount), ...(payment.provider ? { provider: payment.provider } : {}), creditedAt: Date.now() };
        player.transactions = player.transactions || {};
        player.transactions[transactionId] = { type: "deposit", amount: Number(s.amount), ...(payment.provider ? { provider: payment.provider } : {}), status: "completed", createdAt: Date.now() };
        return player;
      });
      if (!credit.committed || !credit.snapshot.child("depositCredits/" + transactionId).exists()) {
        return bot.sendMessage(msg.chat.id, "Your payment was verified, but wallet credit needs attention. Please contact support and provide the transaction reference " + transactionId + ".");
      }
      await paymentRef.update({ status: "credited", creditedTo: id, creditedAt: Date.now() });
      await sessionRef(id).remove();
      if (creditedBefore) return bot.sendMessage(msg.chat.id, "This transaction has already been credited to your account.", back());
      const depositDate = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Africa/Addis_Ababa",
        day: "2-digit", month: "2-digit", year: "2-digit",
        hour: "2-digit", minute: "2-digit", hourCycle: "h23"
      }).format(new Date(Number(payment.transactionTime || payment.receivedAt)));
      const depositReceipt =
        "Deposit successful!\n```\n" +
        (payment.provider ? "Provider:         " + payment.provider + "\n" : "") +
        "Amount:           " + Number(s.amount).toFixed(2) + " Br\n" +
        "reference:        " + transactionId + "\n" +
        "Date:             " + depositDate + "\n" +
        "Status:           Completed\n```";
      return bot.sendMessage(msg.chat.id, depositReceipt, { ...back(), parse_mode: "Markdown" });
    }
    if (s.type === "withdraw" && s.step === "amount") {
      const amount = Number(String(value).replace(/,/g, "").trim());
      if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000 || Math.round(amount * 100) !== amount * 100) {
        return bot.sendMessage(msg.chat.id, "Enter a valid withdrawal amount in Br (up to two decimal places).");
      }
      const wallet = (await playerRef(id).child("balance").once("value")).val();
      if (!Number.isFinite(Number(wallet)) || Number(wallet) < amount) {
        return bot.sendMessage(msg.chat.id, "ለማውጣት የሚችሉት ቀሪ ሂሳብ በቂ አይደለም። ያለዎት ቀሪ ሂሳብ፦ " + Number(wallet || 0) + " ብር።");
      }
      await sessionRef(id).set({ type: "withdraw", step: "method", flowVersion: 2, amount, updatedAt: Date.now() });
      return bot.sendMessage(msg.chat.id, "የገንዘብ ማውጫ ዘዴዎን ይምረጡ።", {
        reply_markup: { inline_keyboard: [
          [{ text: "📱 Telebirr", callback_data: "w:telebirr" }],
          [{ text: "🏦 CBE Birr", callback_data: "w:cbe" }],
          [{ text: "⬅️ Cancel", callback_data: "m:home" }]
        ] }
      });
    }
    if (s.type === "withdraw" && s.step === "firstName" && s.flowVersion === 2) {
      if (value.length < 2 || value.length > 60 || /[0-9]/.test(value)) {
        return bot.sendMessage(msg.chat.id, "እባክዎ ትክክለኛ የመጀመሪያ ስም ያስገቡ።");
      }
      await sessionRef(id).update({ step: "account", firstName: value });
      const accountPrompt = s.method === "Telebirr"
        ? "የገንዘቡን ለመቀበያ የTelebirr ስልክ ቁጥር ያስገቡ።"
        : "የገንዘቡን ለመቀበል የ" + s.method + " ስልክ ቁጥር ወይም የሂሳብ ቁጥር ያስገቡ።";
      return bot.sendMessage(msg.chat.id, accountPrompt);
    }
    if (s.type === "withdraw" && s.step === "account" && s.flowVersion === 2) {
      const account = value.replace(/[\\s-]/g, "");
      if (!/^[0-9]{8,16}$/.test(account)) {
        return bot.sendMessage(msg.chat.id, "እባክዎ ቁጥሮችን ብቻ በመጠቀም ትክክለኛ የሂሳብ ወይም የስልክ ቁጥር ያስገቡ።");
      }
      const requestId = crypto.randomUUID();
      const reservation = await playerRef(id).transaction(p => {
        if (!p || Number(p.balance || 0) < Number(s.amount)) return;
        p.balance = Number(p.balance || 0) - Number(s.amount);
        p.withdrawalHold = Number(p.withdrawalHold || 0) + Number(s.amount);
        p.withdrawalReservations = p.withdrawalReservations || {};
        if (p.withdrawalReservations[requestId]) return p;
        p.withdrawalReservations[requestId] = { amount: Number(s.amount), status: "pending", createdAt: Date.now() };
        p.transactions = p.transactions || {};
        p.transactions[requestId] = { type: "withdraw", amount: Number(s.amount), method: s.method, status: "pending", createdAt: Date.now() };
        return p;
      });
      if (!reservation.committed || !reservation.snapshot.child("withdrawalReservations/" + requestId).exists()) {
        return bot.sendMessage(msg.chat.id, "Your available balance changed. Please start the withdrawal again.", back());
      }
      const request = {
        type: "withdraw", telegramId: id, amount: Number(s.amount),
        method: s.method, firstName: s.firstName, accountNumber: account,
        status: "pending", createdAt: Date.now()
      };
      await db.ref("moneyRequests/" + requestId).set(request);
      await sessionRef(id).remove();
      await notifyAdmin(
        "💸 WITHDRAWAL REQUEST\nPlayer: " + id + "\nAmount: " + s.amount + " Br\nMethod: " + s.method +
        "\nFirst name: " + s.firstName + "\nAccount: " + account + "\nRequest: " + requestId,
        requestId, true
      );
      return bot.sendMessage(msg.chat.id, "✅ የማውጣት ጥያቄዎ ተልኳል። " + s.amount + " ብር ተይዟል።", back());
    }
  } catch (e) {
    console.error("Bot message handler error:", e);
    await bot.sendMessage(msg.chat.id, "Something went wrong. Please try again or contact support.");
  }
});

bot.notifyPlayer = async (telegramId, message) => {
  try {
    const p = (await playerRef(telegramId).once("value")).val();
    if (!p || p.phoneVerified !== true || p.notificationsEnabled === false) return false;
    await bot.sendMessage(String(telegramId), message);
    return true;
  } catch (error) {
    console.error("Player notification failed:", error.message);
    return false;
  }
};

bot.on("polling_error", error => console.error("Telegram polling error:", error.message));
console.log("Bingo Champions player bot started.");
module.exports = bot;