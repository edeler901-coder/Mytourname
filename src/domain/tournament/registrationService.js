const { getDatabase } = require("../../config/firebase");
const { TOURNAMENT } = require("../../config/tournament");
const {
  accountReference,
  assertSafeAccountId,
  assertSimulatorAccount,
  readValidBalance
} = require("../accounts/accounts");
const { registrationPath } = require("./paths");

function addOneDay(dateKey) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

function getRegistrationDeadline(tournamentDate) {
  const [year, month, day] = tournamentDate.split("-").map(Number);
  // Midnight at the start of the tournament date in Addis Ababa (UTC+3).
  return Date.UTC(year, month - 1, day, -3, 0, 0);
}

function getCurrentAddisDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function validateTournament(tournament, tournamentDate) {
  if (!tournament || tournament.registrationOpen !== true) {
    throw new Error("Tournament registration is closed.");
  }
  if (String(tournament.tournamentDate || tournament.id || "") !== tournamentDate) {
    throw new Error("Tournament date does not match.");
  }
  const today = getCurrentAddisDate();
  if (tournamentDate !== addOneDay(today)) {
    throw new Error("Registration is only available for the next tournament.");
  }
  if (Date.now() >= getRegistrationDeadline(tournamentDate)) {
    throw new Error("Tournament registration deadline has passed.");
  }

  const fee = Number(tournament.entryFee || TOURNAMENT.ENTRY_FEE);
  if (!Number.isSafeInteger(fee) || fee <= 0) {
    throw new Error("Tournament entry fee is invalid.");
  }
  return fee;
}

function buildRegistrationRecord({
  playerId,
  tournamentDate,
  fee,
  registeredAt,
  account,
  accountType,
  transactionId
}) {
  return {
    playerId,
    telegramId: playerId,
    tournamentId: tournamentDate,
    tournamentDate,
    entryFee: fee,
    registeredAt,
    status: "registered",
    paymentSource: accountType === "simulator" ? "simulator_wallet" : "player_wallet",
    transactionId,
    displayName: account.displayName ||
      (account.username ? "@" + String(account.username).replace(/^@/, "") : null) ||
      account.firstName ||
      "Player",
    username: account.username || null
  };
}

async function registerPlayerForTournament(playerId, tournament, options = {}) {
  const id = assertSafeAccountId(playerId);
  const tournamentDate = String(tournament && (tournament.tournamentDate || tournament.id) || "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tournamentDate)) {
    throw new Error("Invalid tournament date.");
  }

  const accountType = options.accountType === "simulator" ? "simulator" : "player";
  const fee = validateTournament(tournament, tournamentDate);
  const accountRef = accountReference(accountType, id);
  const registrationRef = getDatabase().ref(registrationPath(tournamentDate, id));
  const now = Date.now();
  const transactionId = accountType === "simulator"
    ? "sim_entry_" + tournamentDate + "_" + id
    : "entry_" + tournamentDate + "_" + id;
  const registrationField = accountType === "simulator"
    ? "simulatorRegistrations"
    : "tournamentRegistrations";
  const transactionField = accountType === "simulator"
    ? "simulatorTransactions"
    : "transactions";

  let failure = null;
  let alreadyRegistered = false;
  const debit = await accountRef.transaction(account => {
    failure = null;
    alreadyRegistered = false;
    if (!account) {
      failure = "account_missing";
      return;
    }

    if (accountType === "simulator") {
      if (account.isSimulator !== true || account.accountType !== "simulator") {
        failure = "simulator_flags_invalid";
        return;
      }
    } else if (account.isSimulator === true || account.accountType === "simulator") {
      failure = "wrong_account_type";
      return;
    }

    account[registrationField] = account[registrationField] || {};
    account[transactionField] = account[transactionField] || {};

    const existingRegistration = account[registrationField][tournamentDate];
    const existingTransaction = account[transactionField][transactionId];

    if (existingRegistration && existingRegistration.status === "registered") {
      alreadyRegistered = true;
      if (Number(existingRegistration.entryFee) !== fee) {
        failure = "existing_registration_fee_conflict";
        return;
      }
      return account;
    }

    if (existingTransaction) {
      failure = "transaction_record_without_registration";
      return;
    }

    let balance;
    try {
      balance = readValidBalance(account);
    } catch {
      failure = "invalid_balance";
      return;
    }
    if (balance < fee) {
      failure = "insufficient_funds";
      return;
    }

    account.balance = balance - fee;
    account[registrationField][tournamentDate] = {
      tournamentDate,
      entryFee: fee,
      registeredAt: now,
      status: "registered",
      paymentSource: accountType === "simulator" ? "simulator_wallet" : "player_wallet",
      transactionId
    };
    account[transactionField][transactionId] = {
      type: accountType === "simulator" ? "simulator_entry_fee" : "tournament_entry_fee",
      amount: fee,
      tournamentDate,
      status: "completed",
      createdAt: now
    };
    return account;
  });

  if (!debit.committed) {
    const messages = {
      account_missing: "Player account was not found. No entry fee was charged.",
      simulator_flags_invalid: "Simulator account flags are invalid.",
      wrong_account_type: "This account cannot register as a human player.",
      existing_registration_fee_conflict: "An existing registration has a different entry fee.",
      transaction_record_without_registration: "A previous payment needs registration recovery.",
      invalid_balance: "Account balance is invalid. No entry fee was charged.",
      insufficient_funds: "Insufficient wallet balance. No entry fee was charged."
    };
    throw new Error(messages[failure] || "Registration payment could not be completed.");
  }

  const account = debit.snapshot.val();
  if (!account) {
    throw new Error("Account transaction completed without an account record.");
  }

  const savedRegistration = account[registrationField] &&
    account[registrationField][tournamentDate];
  if (!savedRegistration || savedRegistration.status !== "registered" ||
      Number(savedRegistration.entryFee) !== fee) {
    throw new Error("Wallet transaction needs registration recovery.");
  }

  const record = buildRegistrationRecord({
    playerId: id,
    tournamentDate,
    fee,
    registeredAt: savedRegistration.registeredAt || now,
    account,
    accountType,
    transactionId
  });

  const listed = await registrationRef.transaction(existing => {
    if (existing) {
      if (String(existing.playerId || existing.telegramId) !== id ||
          existing.status !== "registered" ||
          Number(existing.entryFee) !== fee) {
        return;
      }
      return existing;
    }
    return record;
  });

  const finalRecord = listed.snapshot.val();
  if (!finalRecord || finalRecord.status !== "registered" ||
      String(finalRecord.playerId || finalRecord.telegramId) !== id) {
    throw new Error("Payment is recorded, but tournament registration needs recovery.");
  }

  if (accountType === "simulator") {
    await getDatabase()
      .ref("simulatorTournaments/" + tournamentDate + "/registrations/" + id)
      .transaction(existing => existing || {
        playerId: id,
        username: record.username,
        displayName: record.displayName,
        tournamentDate,
        entryFee: fee,
        registeredAt: record.registeredAt,
        paymentSource: "simulator_wallet",
        simulatorTransactionId: transactionId,
        status: "registered"
      });
  }

  return {
    success: true,
    alreadyRegistered,
    balance: Number(account.balance),
    registration: finalRecord
  };
}

module.exports = { registerPlayerForTournament };
