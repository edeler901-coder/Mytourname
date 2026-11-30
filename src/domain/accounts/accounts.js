const { getDatabase } = require("../../config/firebase");

function assertSafeAccountId(accountId) {
  const id = String(accountId || "");
  if (!id || /[.#$\[\]\/]/.test(id) || id.length > 128) {
    throw new TypeError("Invalid account ID.");
  }
  return id;
}

function accountReference(accountType, accountId) {
  const id = assertSafeAccountId(accountId);
  if (accountType !== "player" && accountType !== "simulator") {
    throw new TypeError("Unsupported account type.");
  }

  const root = accountType === "simulator" ? "simulators" : "players";
  return getDatabase().ref(root + "/" + id);
}

async function getAccount(accountType, accountId) {
  const snapshot = await accountReference(accountType, accountId).get();
  return snapshot.exists() ? snapshot.val() : null;
}

function assertSimulatorAccount(account) {
  if (!account ||
      account.isSimulator !== true ||
      account.accountType !== "simulator") {
    throw new Error("Simulator account is missing or not correctly marked.");
  }
}

function readValidBalance(account) {
  const balance = Number(account && account.balance);
  if (!Number.isSafeInteger(balance) || balance < 0) {
    throw new Error("Account balance is invalid.");
  }
  return balance;
}

module.exports = {
  accountReference,
  assertSafeAccountId,
  assertSimulatorAccount,
  getAccount,
  readValidBalance
};
