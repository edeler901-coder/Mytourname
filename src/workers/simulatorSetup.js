const { db } = require("../config/firebase");
const crypto = require("crypto");

const STARTING_BALANCE = 10000;
const FUNDING_VERSION = 2;
const LOW_BALANCE_TOPUP_VERSION = 1;
const MINIMUM_REGISTRATION_BALANCE = 200;

const { SIMULATORS } = require("../config/simulatorList");

async function createSimulators() {
  if (SIMULATORS.length !== 75) {
    throw new Error("The master simulator list must contain exactly 75 names.");
  }

  const now = Date.now();

  // Read once and skip the transaction when all 75 simulator accounts
  // already have valid simulator identity, permanent name suffixes,
  // funding versions, and sufficient balances.
  const existingSnapshot = await db.ref("simulators").once("value");
  const existingAccounts = existingSnapshot.val() || {};
  const allInitialized = SIMULATORS.every(({ id }) => {
    const account = existingAccounts[id];
    const balance = Number(account && account.balance);
    return Boolean(
      account &&
      account.isSimulator === true &&
      account.accountType === "simulator" &&
      /\\d{4}$/.test(String(account.displayName || "").trim()) &&
      Number(account.fundingVersion || 0) >= FUNDING_VERSION &&
      Number(account.lowBalanceTopupVersion || 0) >= LOW_BALANCE_TOPUP_VERSION &&
      Number.isFinite(balance) &&
      balance >= MINIMUM_REGISTRATION_BALANCE
    );
  });

  if (allInitialized) {
    console.log("All 75 simulator accounts are already initialized; setup transaction skipped.");
    return {
      eligibleCount: SIMULATORS.length,
      createdCount: 0,
      fundedCount: 0,
      preservedBalanceCount: 0,
      lowBalanceTopupCount: 0,
      balancePreservedAfterCheckCount: 0,
      skippedCount: 0,
      setupSkipped: true
    };
  }

  const updates = {};

  SIMULATORS.forEach(({ id, username, displayName }) => {

    updates[id] = {
      id,
      username,
      displayName,
      isSimulator: true,
      accountType: "simulator",
      balance: STARTING_BALANCE,
      fundingVersion: FUNDING_VERSION,
      lowBalanceTopupVersion: LOW_BALANCE_TOPUP_VERSION,
      lowBalanceToppedUpAt: now,
      fundedAt: now,
      createdAt: now,
      gamesPlayed: 0,
      gamesWon: 0
    };
  });

  const ref = db.ref("simulators");
  let createdCount = 0;
  let fundedCount = 0;
  let preservedBalanceCount = 0;
  let lowBalanceTopupCount = 0;
  let balancePreservedAfterCheckCount = 0;
  let skippedCount = 0;

  const result = await ref.transaction(existing => {
    existing = existing || {};

    // Reset counters because Firebase may retry a transaction callback.
    createdCount = 0;
    fundedCount = 0;
    preservedBalanceCount = 0;
    lowBalanceTopupCount = 0;
    balancePreservedAfterCheckCount = 0;
    skippedCount = 0;

    const usedNameSuffixes = new Set(
      Object.values(existing)
        .filter(account => account && account.isSimulator === true && account.accountType === "simulator")
        .map(account => String(account.displayName || "").match(/(\d{4})$/)?.[1])
        .filter(Boolean)
    );
    function assignNameSuffix() {
      let suffix;
      do {
        suffix = String(crypto.randomInt(1000, 10000));
      } while (usedNameSuffixes.has(suffix));
      usedNameSuffixes.add(suffix);
      return suffix;
    }

    for (const [id, newAccount] of Object.entries(updates)) {
      const current = existing[id];

      if (!current) {
        const suffix = assignNameSuffix();
        existing[id] = {
          ...newAccount,
          displayName: String(newAccount.displayName || newAccount.username || "Simulator") + " " + suffix
        };
        createdCount++;
        continue;
      }

      // Never modify an account unless it is already marked as a simulator.
      if (
        current.isSimulator !== true ||
        current.accountType !== "simulator"
      ) {
        skippedCount++;
        continue;
      }

      // The four-digit identifier lives in displayName; no separate number field.
      const currentName = String(current.displayName || current.username || "Simulator").trim();
      if (!/\d{4}$/.test(currentName)) {
        current.displayName = currentName + " " + assignNameSuffix();
      } else {
        current.displayName = currentName;
        usedNameSuffixes.add(currentName.match(/(\d{4})$/)[1]);
      }
      delete current.simulatorNumber;

      const currentBalance =
        current.balance === undefined || current.balance === null
          ? 0
          : Number(current.balance);

      if (!Number.isFinite(currentBalance) || currentBalance < 0) {
        skippedCount++;
        continue;
      }

      // Complete the original one-time funding only for accounts that
      // have not received that funding version yet.
      if ((Number(current.fundingVersion) || 0) < FUNDING_VERSION) {
        if (currentBalance === 0) {
          current.balance = STARTING_BALANCE;
          fundedCount++;
        } else {
          preservedBalanceCount++;
        }

        current.fundingVersion = FUNDING_VERSION;
        current.fundedAt = now;
      }

      // One-time repair: top up only simulator wallets that cannot pay
      // the 200 Br registration fee. Never reduce a positive balance.
      if ((Number(current.lowBalanceTopupVersion) || 0) < LOW_BALANCE_TOPUP_VERSION) {
        const balanceBeforeTopup = Number(current.balance);

        if (balanceBeforeTopup < MINIMUM_REGISTRATION_BALANCE) {
          current.balance = STARTING_BALANCE;
          lowBalanceTopupCount++;
        } else {
          balancePreservedAfterCheckCount++;
        }

        current.lowBalanceTopupVersion = LOW_BALANCE_TOPUP_VERSION;
        current.lowBalanceToppedUpAt = now;
      }

      existing[id] = current;
    }

    return existing;
  });

  if (!result.committed) {
    throw new Error("Firebase did not commit the simulator funding transaction.");
  }

  const finalAccounts = result.snapshot.val() || {};
  const eligibleCount = Object.values(finalAccounts).filter(account =>
    account &&
    account.isSimulator === true &&
    account.accountType === "simulator"
  ).length;

  console.log("Simulator setup and one-time funding completed.");
  console.log("Expected simulator accounts:", SIMULATORS.length);
  console.log("Eligible simulator accounts in Firebase:", eligibleCount);
  console.log("New accounts created:", createdCount);
  console.log("Existing zero-balance accounts funded:", fundedCount);
  console.log("Existing positive balances preserved during initial funding:", preservedBalanceCount);
  console.log("Low-balance simulator wallets topped up:", lowBalanceTopupCount);
  console.log("Simulator wallets already holding at least 200 Br:", balancePreservedAfterCheckCount);
  console.log("Accounts skipped for safety:", skippedCount);

  return {
    eligibleCount,
    createdCount,
    fundedCount,
    preservedBalanceCount,
    lowBalanceTopupCount,
    balancePreservedAfterCheckCount,
    skippedCount
  };
}

module.exports = {
  createSimulators
};
