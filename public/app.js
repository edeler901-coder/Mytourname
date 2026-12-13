
// Prevent the browser from restoring a stale scroll offset while app sections are rebuilt.
if ("scrollRestoration" in history) history.scrollRestoration = "manual";

const tg = window.Telegram?.WebApp;

const API_URL = window.location.origin;

const balanceElement = document.getElementById("balance");
const bonusBalanceElement = document.getElementById("bonusBalance");
const playersElement = document.getElementById("players");
const prizePoolElement = document.getElementById("prizePool");
const registerButton = document.getElementById("registerBtn");
const refreshTournamentStatsButton = document.getElementById("refreshTournamentStatsBtn");

// Board browsing stays local until JOIN NOW is pressed.
let confirmedBoardNumber = null;
let pendingBoardNumber = null;
let pendingBoardMatchId = null;
let returningToBoardSelection = false;

// Manual marks stay private in this browser session; they are never sent to the server.
let locallyMarkedNumbers = new Set();
let localMarkMatchId = null;

// Initialize Telegram Mini App
if (tg) {
  tg.ready();
  tg.expand();

  if (tg.initData) {
    console.log("Telegram authentication data received.");
  }
}

// Show loading state
registerButton.disabled = true;
registerButton.textContent = "LOADING TOURNAMENT...";

// Load tournament settings
async function loadTournament() {
  try {
    const response = await fetch(
      `${API_URL}/api/tournament/settings`
    );

    if (!response.ok) {
      throw new Error("Could not load tournament.");
    }

    const settings = await response.json();

    console.log("Tournament settings:", settings);

    updateTournamentStats(settings);
    await loadRegistrationStatus(settings.entryFee, settings.tournamentDate);

  } catch (error) {
    console.error(error);

    registerButton.disabled = true;
    registerButton.textContent = "TOURNAMENT UNAVAILABLE";
  }
}


// Restore registration immediately from a date-scoped local cache when available.
let activeRegistrationCacheKey = null;
function registrationCacheKey(tournamentDate) {
  const userId = tg?.initDataUnsafe?.user?.id;
  if (!userId) return null;
  const date = tournamentDate || new Intl.DateTimeFormat("en-CA", {
    timeZone: "Africa/Addis_Ababa"
  }).format(new Date());
  return `bingo_registered_${userId}_${date}`;
}

async function loadRegistrationStatus(entryFee, tournamentDate) {
  const cacheKey = registrationCacheKey(tournamentDate);
  activeRegistrationCacheKey = cacheKey;
  if (cacheKey && localStorage.getItem(cacheKey) === "1") {
    setRegisteredButton(latestTournamentSettings);
    return;
  }

  if (!tg || !tg.initData) {
    registerButton.disabled = false;
    registerButton.classList.remove("registered");
    registerButton.textContent = `REGISTER NOW - ${entryFee} BR`;
    return;
  }

  try {
    const response = await fetch(`${API_URL}/api/tournament/status`, {
      headers: {
        "X-Telegram-Init-Data": tg.initData
      }
    });

    if (!response.ok) throw new Error("Could not check registration status.");

    const status = await response.json();

    if (status.registered) {
      if (cacheKey) localStorage.setItem(cacheKey, "1");
      setRegisteredButton(latestTournamentSettings);
    } else {
      registerButton.disabled = false;
      registerButton.classList.remove("registered");
      registerButton.textContent = `REGISTER NOW - ${entryFee} BR`;
    }
  } catch (error) {
    console.error("Registration status error:", error);
    registerButton.disabled = false;
    registerButton.classList.remove("registered");
    registerButton.textContent = `REGISTER NOW - ${entryFee} BR`;
  }
}

function setRegisteredButton(settings = latestTournamentSettings) {
  registerButton.disabled = true;
  registerButton.classList.add("registered");

  const tournamentDetail = settings?.secondaryDisplayMode === "next"
    ? "ለነገ ውድድር ተመዝግበዋል"
    : "ለዛሬ ውድድር ተመዝግበዋል";

  registerButton.innerHTML = `<span class="register-button-title">REGISTERED ✓</span><span class="register-button-detail">${tournamentDetail}</span>`;
}

// Update the public tournament player count and prize pool
let latestTournamentSettings = null;
let dailyWinnersData = [];

function updateTournamentStats(settings) {
  latestTournamentSettings = settings;
  if (registerButton.classList.contains("registered")) {
    setRegisteredButton(settings);
  }
  const formatCount = value => Number(value || 0).toLocaleString("en-US");
  const formatAmount = value => `${Number(value || 0).toLocaleString("en-US")} <small>BR</small>`;
  const mainIsToday = settings.mainDisplayMode === "today";
  const secondaryIsNext = settings.secondaryDisplayMode === "next";

  const mainHeading = document.getElementById("mainTournamentHeading");
  const secondaryHeading = document.getElementById("secondaryTournamentHeading");
  const mainPrizeHeading = document.getElementById("mainPrizeHeading");
  const mainLock = document.getElementById("mainRegistrationClosed");
  const secondaryLock = document.getElementById("secondaryRegistrationClosed");

  if (mainHeading && mainHeading.firstChild) {
    mainHeading.firstChild.textContent = mainIsToday
      ? "🏆 የዛሬው የቢንጎ ውድድር "
      : "🏆 የትላንቱ የቢንጎ ውድድር ";
  }
  if (secondaryHeading && secondaryHeading.firstChild) {
    secondaryHeading.firstChild.textContent = secondaryIsNext
      ? "⏳ ቀጣዩ የቢንጎ ውድድር "
      : "🏆 የዛሬው የቢንጎ ውድድር ";
  }
  if (mainLock) mainLock.hidden = !settings.mainRegistrationClosed;
  if (secondaryLock) secondaryLock.hidden = !settings.secondaryRegistrationClosed;

  if (mainPrizeHeading) mainPrizeHeading.textContent = mainIsToday
    ? "🏅 የዛሬ አሸናፊዎች የሚያገኙት"
    : "🏅 የትላንት አሸናፊዎች ያገኙት";

  const mainPlayers = document.getElementById("todayPlayers");
  const mainPool = document.getElementById("todayPrizePool");
  const secondaryPlayers = document.getElementById("nextPlayers");
  const secondaryPool = document.getElementById("nextPrizePool");

  if (mainPlayers) mainPlayers.textContent = formatCount(settings.mainRegisteredPlayers);
  if (mainPool) mainPool.innerHTML = formatAmount(settings.mainPrizePool);
  if (secondaryPlayers) secondaryPlayers.textContent = formatCount(settings.secondaryRegisteredPlayers);
  if (secondaryPool) secondaryPool.innerHTML = formatAmount(settings.secondaryPrizePool);

  const mainMeta = document.getElementById("todayPrizePoolMeta");
  const secondaryMeta = document.getElementById("nextPrizePoolMeta");
  if (mainMeta) mainMeta.textContent = `${formatCount(settings.mainRegisteredPlayers)} ተጫዋቾች · ${mainIsToday ? "የዛሬው" : "የትላንቱ"} የውድድር ሰንጠረዥ`;
  if (secondaryMeta) secondaryMeta.textContent = secondaryIsNext
    ? `${formatCount(settings.secondaryRegisteredPlayers)} ተጫዋቾች · ምዝገባ በመካሄድ ላይ`
    : `${formatCount(settings.secondaryRegisteredPlayers)} ተጫዋቾች · የዛሬው የውድድር ሰንጠረዥ`;

  const formatPrizeAmount = amount => `${Number(amount || 0).toLocaleString("en-US", {
    minimumFractionDigits: 0, maximumFractionDigits: 2
  })} BR`;
  const prizes = settings.prizes || {};
  const amountElements = {
    first: "firstPrizeAmount", second: "secondPrizeAmount", third: "thirdPrizeAmount"
  };
  const previousWinners = !mainIsToday
    ? dailyWinnersData.find(day => day.tournamentDate === settings.mainDisplayDate)
    : null;
  Object.entries(amountElements).forEach(([place, elementId]) => {
    const element = document.getElementById(elementId);
    if (!element) return;
    const rank = ({ first: 1, second: 2, third: 3 })[place];
    const winner = previousWinners?.places?.find(player => Number(player.place) === rank);
    element.textContent = mainIsToday
      ? formatPrizeAmount(prizes[place])
      : (winner ? `${winner.name} · ${formatPrizeAmount(winner.amount)}` : "—");
  });
}

// Refresh statistics without changing the registration button state
async function loadTournamentStats() {
  try {
    const response = await fetch(`${API_URL}/api/tournament/settings`);
    if (!response.ok) throw new Error("Could not refresh tournament statistics.");
    updateTournamentStats(await response.json());
  } catch (error) {
    console.error("Tournament statistics error:", error);
  }
}

if (refreshTournamentStatsButton) {
  refreshTournamentStatsButton.addEventListener("click", async () => {
    refreshTournamentStatsButton.disabled = true;
    refreshTournamentStatsButton.textContent = "REFRESHING...";
    await loadTournamentStats();
    refreshTournamentStatsButton.disabled = false;
    refreshTournamentStatsButton.textContent = "↻ REFRESH STATS";
  });
}


 
// Public daily winners archive; persist results locally and refresh every five minutes.
const DAILY_WINNERS_CACHE_KEY = "bingo_daily_winners_v1";
const DAILY_WINNERS_CACHE_TTL = 5 * 60 * 1000;
let dailyWinnersRequest = null;

function renderDailyWinners(container, winners) {
  const safeText = value => String(value == null ? "" : value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[char]);

  const formatAmount = value => Number(value || 0).toLocaleString("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2
  }) + " BR";

  const getDate = value => new Date(String(value) + "T12:00:00+03:00");
  const formatHeadingDate = value => new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Addis_Ababa", weekday: "long", month: "long", day: "2-digit"
  }).format(getDate(value));
  const formatShortDate = value => new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Addis_Ababa", month: "short", day: "numeric", year: "numeric"
  }).format(getDate(value));

  if (!Array.isArray(winners) || winners.length === 0) {
    container.innerHTML = `
      <div class="winners-empty">
        <div class="winners-empty-icon">👑</div>
        <strong>THE FIRST CHAMPIONS ARE COMING</strong>
        <span>Completed tournament winners will appear here every day.</span>
      </div>`;
    return;
  }

  container.innerHTML = winners.map(day => `
    <article class="daily-winner-day">
      <div class="daily-winner-heading">
        <div class="daily-winner-title">
          <strong>Daily Tournament — ${safeText(formatHeadingDate(day.tournamentDate))}</strong>
          <span class="daily-winner-date-text">▢ ${safeText(formatShortDate(day.tournamentDate))}</span>
        </div>
        <span class="daily-winner-status">Completed</span>
      </div>
      <div class="daily-winner-pool">🏆 Total Prize Pool: ${formatAmount(day.prizePool)}</div>
      <div class="daily-winner-divider"></div>
      <div class="daily-winner-section-label">TOP WINNERS</div>
      <div class="daily-winner-places">
        ${(day.places || []).map(player => `
          <div class="daily-winner-place place-${Number(player.place)}">
            <span class="winner-rank">#${Number(player.place)}</span>
            <strong class="winner-player-name">${safeText(player.name)}</strong>
            <span class="winner-prize">${formatAmount(player.amount)}</span>
          </div>`).join("")}
      </div>
    </article>`).join("");
}

async function loadDailyWinners(forceRefresh = false) {
  const container = document.getElementById("dailyWinnersList");
  if (!container) return;

  let cached = null;
  try {
    const saved = localStorage.getItem(DAILY_WINNERS_CACHE_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed && Array.isArray(parsed.winners) && Number.isFinite(parsed.savedAt)) {
        cached = parsed;
        // Render saved winners immediately, including when the device is offline.
        renderDailyWinners(container, cached.winners);
      }
    }
  } catch (error) {
    console.warn("Daily winners local cache could not be read:", error);
  }

  const cacheIsFresh = cached && Date.now() - cached.savedAt < DAILY_WINNERS_CACHE_TTL;
  if (cacheIsFresh && !forceRefresh) {
    dailyWinnersData = cached.winners;
    if (latestTournamentSettings) updateTournamentStats(latestTournamentSettings);
    return;
  }
  if (dailyWinnersRequest) return dailyWinnersRequest;

  dailyWinnersRequest = (async () => {
    try {
      const response = await fetch(`${API_URL}/api/tournament/daily-winners`);
      const data = await response.json();
      if (!response.ok || !data.success || !Array.isArray(data.winners)) {
        throw new Error(data.error || "Daily winners unavailable.");
      }

      const updatedCache = { savedAt: Date.now(), winners: data.winners };
      dailyWinnersData = data.winners;
      if (latestTournamentSettings) updateTournamentStats(latestTournamentSettings);
      try {
        localStorage.setItem(DAILY_WINNERS_CACHE_KEY, JSON.stringify(updatedCache));
      } catch (error) {
        console.warn("Daily winners could not be saved locally:", error);
      }
      renderDailyWinners(container, updatedCache.winners);
    } catch (error) {
      console.error("Daily winners error:", error);
      // Keep previously saved winners visible if the network refresh fails.
      if (!cached) {
        container.innerHTML = '<div class="winners-empty"><strong>WINNERS COULD NOT LOAD</strong><span>Please try again shortly.</span></div>';
      }
    } finally {
      dailyWinnersRequest = null;
    }
  })();

  return dailyWinnersRequest;
}

// Load the authenticated player's live wallet balance
async function loadPlayerBalance() {
  if (!tg || !tg.initData) {
    balanceElement.textContent = "—";
    if (bonusBalanceElement) bonusBalanceElement.textContent = "—";
    return;
  }

  try {
    const response = await fetch(`${API_URL}/api/player/balance`, {
      headers: {
        "X-Telegram-Init-Data": tg.initData
      }
    });

    const result = await response.json();

    if (!response.ok) {
      throw new Error(result.error || "Could not load wallet balance.");
    }

    balanceElement.textContent =
      Number(result.balance || 0).toLocaleString("en-US");
    if (bonusBalanceElement) bonusBalanceElement.textContent =
      Number(result.bonusBalance || 0).toLocaleString("en-US");
  } catch (error) {
    console.error("Wallet balance error:", error);
    balanceElement.textContent = "—";
    if (bonusBalanceElement) bonusBalanceElement.textContent = "—";
  }
}

// Register for tournament
async function registerTournament() {
  if (!tg || !tg.initData) {
    alert("Please open Bingo Champions through Telegram.");
    return;
  }

  registerButton.disabled = true;
  registerButton.textContent = "REGISTERING...";

  try {
    const response = await fetch(
      `${API_URL}/api/tournament/register`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Telegram-Init-Data": tg.initData
        },
        body: JSON.stringify({})
      }
    );

    const result = await response.json();

    if (!response.ok) {
      throw new Error(
        result.error || "Registration failed."
      );
    }

    balanceElement.textContent = Number(result.balance || 0).toLocaleString("en-US");
    await loadPlayerBalance();

    const cacheKey = activeRegistrationCacheKey || registrationCacheKey();
    if (cacheKey) localStorage.setItem(cacheKey, "1");
    setRegisteredButton(latestTournamentSettings);
    await loadTournamentStats();

    // Registration success is shown by the registered button state.

  } catch (error) {
    console.error("Registration error:", error);

    alert(error.message);

    registerButton.disabled = false;
    registerButton.classList.remove("registered");
    registerButton.textContent = "REGISTER NOW";
  }
}

// Start application
loadTournament();
loadPlayerBalance();
loadDailyWinners();
// Tournament statistics refresh on app load, Home tab entry, or manual refresh.
// ===================================
// BINGO CHAMPIONS - BOTTOM NAVIGATION
// ===================================

const homeSections = document.querySelectorAll(
  ".welcome-wallet-row, .tournament-card, .stats"
);

const appRoot = document.querySelector(".app");
const sharedHeader = document.querySelector(".header");
const homeHeaderWallet = document.querySelector(".header > .wallet");
if (homeHeaderWallet) homeHeaderWallet.style.display = "none";

const navButtons = document.querySelectorAll(".bottom-nav button");
const tournamentModeButtons = document.querySelectorAll("[data-tournament-mode]");
const tournamentModeSwitch = document.querySelector(".tournament-mode-switch");
const weeklyTournamentPane = document.getElementById("weeklyTournamentPane");
let selectedTournamentMode = "daily";
let activeMainTab = "home";

const APP_VIEW_STATE_KEY = "bingoChampionsAppView";

function saveAppViewState() {
  try {
    sessionStorage.setItem(APP_VIEW_STATE_KEY, JSON.stringify({
      tab: activeMainTab,
      mode: selectedTournamentMode,
      spectatorMatchId: activeMainTab === "matches" ? activeSpectatorMatchId : null
    }));
  } catch (error) {
    console.warn("App view state could not be saved:", error);
  }
}

tournamentModeButtons.forEach(button => {
  button.addEventListener("click", () => {
    selectedTournamentMode = button.dataset.tournamentMode === "weekly" ? "weekly" : "daily";
    tournamentModeButtons.forEach(item => {
      const active = item.dataset.tournamentMode === selectedTournamentMode;
      item.classList.toggle("active", active);
      item.setAttribute("aria-pressed", active ? "true" : "false");
    });
    showTab(activeMainTab, { skipLoad: selectedTournamentMode === "weekly" });
  });
});

// Each tab keeps its own permanent content area.
const homeTabPane = document.createElement("section");
homeTabPane.id = "homeTabContent";
const firstHomeSection = homeSections[0];
if (firstHomeSection) appRoot.insertBefore(homeTabPane, firstHomeSection);
homeSections.forEach(section => homeTabPane.appendChild(section));

const tabPanes = {};
["matches", "brackets", "history", "info", "profile"].forEach(tab => {
  const pane = document.createElement("section");
  pane.id = tab + "TabContent";
  pane.className = "tab-content";
  pane.hidden = true;
  tabPanes[tab] = pane;
  appRoot.appendChild(pane);
});

const matchesTab = tabPanes.matches;
const bracketsTab = tabPanes.brackets;
const historyTab = tabPanes.history;
const infoTab = tabPanes.info;
const profileTab = tabPanes.profile;

// Shared company footer, shown beneath every main app page.
const companyFooter = document.createElement("footer");
companyFooter.className = "company-footer";
companyFooter.innerHTML = `
  <div>© 2026 Bingo Champions. All rights reserved.</div>
  <div>Powered by Taurus Technologies</div>
`;
appRoot.appendChild(companyFooter);


const dailyWinnersSection = document.getElementById("dailyWinnersSection");
if (dailyWinnersSection) historyTab.appendChild(dailyWinnersSection);


let profileCache = null;
let profileCacheAt = 0;
const PROFILE_CACHE_TTL = 60 * 1000;

async function loadProfile(forceRefresh = false) {
  if (!tg || !tg.initData) {
    profileTab.innerHTML = '<h2>MY PROFILE</h2><p class="profile-message">Open Bingo Champions through Telegram to view your profile.</p>';
    return;
  }

  try {
    let data;
    const cacheIsFresh = profileCache && Date.now() - profileCacheAt < PROFILE_CACHE_TTL;
    if (!forceRefresh && cacheIsFresh) {
      data = profileCache;
    } else {
      profileTab.innerHTML = '<h2>MY PROFILE</h2><p class="profile-message">Loading your profile...</p>';
      const response = await fetch(`${API_URL}/api/player/profile`, {
        headers: { "X-Telegram-Init-Data": tg.initData }
      });
      data = await response.json();
      if (!response.ok) throw new Error(data.error || "Unable to load profile.");
      profileCache = data;
      profileCacheAt = Date.now();
    }

    const esc = value => String(value == null ? "" : value).replace(/[&<>"']/g, ch => ({
      "&":"&amp;", "<":"&lt;", ">":"&gt;", "\"":"&quot;", "'":"&#39;"
    })[ch]);
    const balance = Number(data.balance || 0).toLocaleString("en-US");
    const bonusBalance = Number(data.bonusBalance || 0).toLocaleString("en-US");
    const played = Number(data.gamesPlayed || 0);
    const won = Number(data.gamesWon || 0);
    const canEdit = Number(data.canChangeNameAt || 0) <= Date.now();
    const nextChange = canEdit ? "" : new Date(data.canChangeNameAt).toLocaleString();
    profileTab.innerHTML = `
      <div class="profile-page">
        <div class="profile-brand history-brand">
          <div class="logo">🏆</div>
          <div class="header-brand">
            <h1><span class="brand-bingo">BINGO</span><span class="brand-champions">CHAMPIONS</span></h1>
            <p>THE ULTIMATE TOURNAMENT</p>
          </div>
        </div>
        <section class="profile-identity">
          <div class="profile-avatar">👤</div>
          <div class="profile-identity-text">
            <strong>${esc(data.displayName)}</strong>
            <span class="${data.phoneVerified ? "profile-verified" : "profile-unverified"}">${data.phoneVerified ? "✓ VERIFIED PLAYER" : "PLAYER ACCOUNT"}</span>
          </div>
        </section>
        <section class="profile-panel profile-wallet">
          <h3>MY WALLET</h3>
          <div class="profile-wallet-row"><span>Main Balance</span><strong>${balance} <small>BR</small></strong></div>
          <div class="profile-wallet-row profile-bonus-wallet-row"><span>Bonus Balance 🎁</span><strong>${bonusBalance} <small>BR</small></strong></div>
        </section>
        <section class="profile-panel">
          <h3>MY STATISTICS</h3>
          <div class="profile-stats">
            <div><strong>${played}</strong><span>MATCHES PLAYED</span></div>
            <div><strong>${won}</strong><span>MATCHES WON</span></div>
          </div>
        </section>
        <section class="profile-panel profile-account">
          <h3>ACCOUNT INFORMATION</h3>
          <div class="profile-detail"><span>Display name</span><strong>${esc(data.displayName)}</strong></div>
          <div class="profile-detail"><span>Phone number</span><strong>${esc(data.maskedPhone || "Not provided")}</strong></div>
          <div class="profile-detail"><span>Telegram ID</span><strong>${esc(data.telegramId)}</strong></div>
          <button type="button" class="profile-edit-button" id="editProfileName" ${canEdit ? "" : "disabled"}>${canEdit ? "EDIT DISPLAY NAME" : "NAME CHANGE AVAILABLE LATER"}</button>
          ${canEdit ? "" : `<p class="profile-cooldown">You can change your name after ${esc(nextChange)}.</p>`}
        </section>
      </div>
    `;
    const editButton = document.getElementById("editProfileName");
    if (editButton) editButton.addEventListener("click", async () => {
      const currentName = String(data.displayName || "").replace(/\s+\d{4}$/, "");
      const newName = window.prompt("Enter a new display name (3–7 characters):", currentName);
      if (newName === null) return;
      try {
        editButton.disabled = true;
        const updateResponse = await fetch(`${API_URL}/api/player/profile/name`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Telegram-Init-Data": tg.initData
          },
          body: JSON.stringify({ displayName: newName })
        });
        const updateData = await updateResponse.json();
        if (!updateResponse.ok) throw new Error(updateData.error || "Unable to update display name.");
        profileCache = null;
        profileCacheAt = 0;
        await loadProfile(true);
      } catch (error) {
        alert(error.message);
        editButton.disabled = false;
      }
    });
  } catch (error) {
    console.error("Profile loading error:", error);
    profileTab.innerHTML = `<h2>MY PROFILE</h2><p class="profile-message">${String(error.message).replace(/[&<>"]/g, ch => ({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;"}[ch]))}</p><button type="button" class="profile-edit-button" onclick="loadProfile(true)">TRY AGAIN</button>`;
  }
}

function showTab(tab, options = {}) {
  activeMainTab = tab;
  appRoot.classList.toggle("brackets-active", tab === "brackets");
  saveAppViewState();
  if (tab !== "matches") {
    stopMyMatchesRefresh();
    stopSpectatorRefresh();
  }
  if (tab !== "brackets" && bracketCountdownInterval) {
    clearInterval(bracketCountdownInterval);
    bracketCountdownInterval = null;
  }

  navButtons.forEach(button => {
    button.classList.toggle("active", button.dataset.tab === tab);
  });

  // Daily/Weekly is an independent top-level selector, not part of any tab pane.
  const supportsTournamentMode = ["home", "matches", "brackets", "history"].includes(tab);
  const showWeeklyPane = selectedTournamentMode === "weekly" && supportsTournamentMode;
  if (tournamentModeSwitch) {
    tournamentModeSwitch.style.display = supportsTournamentMode && !activeSpectatorMatchId ? "" : "none";
  }
  if (showWeeklyPane) {
    homeTabPane.style.display = "none";
    Object.values(tabPanes).forEach(pane => { pane.hidden = true; });
    if (weeklyTournamentPane) weeklyTournamentPane.hidden = false;
  } else {
    if (weeklyTournamentPane) weeklyTournamentPane.hidden = true;
    homeTabPane.style.display = tab === "home" ? "block" : "none";
    Object.entries(tabPanes).forEach(([name, pane]) => {
      pane.hidden = name !== tab;
    });
  }

  if (sharedHeader) {
    sharedHeader.style.display = tab === "home" && !showWeeklyPane ? "" : "none";
  }
  if (homeHeaderWallet) {
    homeHeaderWallet.style.display = "none";
  }

  if (showWeeklyPane) {
    return;
  }

  if (tab === "home") {
    loadTournamentStats();
  } else if (tab === "brackets") {
    showBrackets();
  } else if (tab === "matches") {
    if (!options.skipLoad) loadMyMatch();
  } else if (tab === "history") {
    if (!historyTab.querySelector(".history-brand")) {
      historyTab.insertAdjacentHTML("afterbegin", `
        <div class="history-brand">
          <div class="logo">🏆</div>
          <div class="header-brand">
            <h1><span class="brand-bingo">BINGO</span><span class="brand-champions">CHAMPIONS</span></h1>
            <p>THE ULTIMATE TOURNAMENT</p>
          </div>
        </div>
      `);
    }
    if (dailyWinnersSection) dailyWinnersSection.style.display = "block";
    loadDailyWinners();
  } else if (tab === "info") {
    infoTab.innerHTML = `
      <div class="info-guide">

        <section class="info-guide-card">
          <h3>1. ምዝገባ</h3>
          <p>200 ብር በመክፈል ለቀጣዩ ቀን ውድድር ይመዝገቡ። ምዝገባ ከቀኑ 10:20 (4:20 PM) ይዘጋል።</p>
        </section>
        <section class="info-guide-card">
          <h3>2. ምደባና የጨዋታ ሰዓት</h3>
          <p>ከቀኑ 10:20 ሰዓት ተጫዋቾች በ32 ቡድኖች ይመደባሉ። የመጀመሪያው ጨዋታ ከቀኑ 10:30 (4:30 PM) ይጀምራል። ጨዋታዎች በየ5 ደቂቃው ይጀምራሉ። የእርስዎ የጨዋታ ሰዓት በተመደቡበት ቡድን ይወሰናል።</p>
        </section>
        <section class="info-guide-card">
          <h3>3. ቦርድ መምረጥ</h3>
          <p>ከ1–100 ያለ ነፃ ቦርድ ይምረጡ፣ ቅድመ እይታውን ይመልከቱና JOIN NOW ይጫኑ። በ100 ሰከንድ ውስጥ ካልመረጡ ስርዓቱ ቦርድ በራስ-ሰር ይመድባል።</p>
        </section>
        <section class="info-guide-card">
          <h3>4. እንዴት መጫወት እንደሚቻል</h3>
          <p>ቁጥሮች ከ1–75 ይጠራሉ። B: 1–15፣ I: 16–30፣ N: 31–45፣ G: 46–60፣ O: 61–75። የተጠሩትን ቁጥሮች በቦርድዎ ላይ ይምረጡ። መሃሉ FREE ነው።</p>
        </section>
        <section class="info-guide-card">
          <h3>5. BINGO ማለት</h3>
          <p>የማሸነፊያ ቅርጽ ሲሞላ BINGO! ይጫኑ። አሸናፊነትዎ በሰርቨሩ ይረጋገጣል። እኩል አሸናፊዎች ካሉ የተጨማሪ መስመር ህግ ይተገበራል።</p>
        </section>
        <section class="info-guide-card">
          <h3>6. የውድድር ዙሮች</h3>
          <p>ከቅድመ ውድድሩ በኋላ የማጣሪያ ዙሮች ይካሄዳሉ። አንድ ዙር ሁሉም ጨዋታዎች ሲጠናቀቁ ብቻ ቀጣዩ ይጀምራል። ከታላቁ ፍጻሜ በፊት የ3ኛ ደረጃ ጨዋታ ይካሄዳል።</p>
        </section>
        <section class="info-guide-card">
          <h3>7. ሽልማት</h3>
          <p>4ኛ ደረጃ 200 ብር ይመለስለታል። ከዚያ በኋላ ቀሪው ገንዘብ፦ 1ኛ 50%፣ 2ኛ 30%፣ 3ኛ 10%፣ ቤቱ 10% ይከፈላል። ክፍያው የመጨረሻው ጨዋታ ሲጠናቀቅ ይፈጸማል።</p>
        </section>
        <section class="info-guide-card">
          <h3>8. WATCH LIVE</h3>
          <p>ሌሎች ጨዋታዎችን በWATCH LIVE በመግባት የተጠሩ ቁጥሮችንና የተጫዋቾችን ቦርዶች መከታተል ይችላሉ።</p>
        </section>
        <p class="info-guide-note">ማስታወሻ፦ የሚከፍሉት 200 ብር ለተመዘገቡበት የውድድር ቀን የሽልማት ገንዘብ ይቆጠራል።</p>
      </div>
    `;
  } else if (tab === "profile") {
    loadProfile();
  }
}let bracketCountdownInterval = null;

function parseBracketTimestamp(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const text = String(value).trim();
  if (/^\d{10,13}$/.test(text)) {
    const numeric = Number(text);
    return text.length === 10 ? numeric * 1000 : numeric;
  }
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function updateGroupCountdowns() {
  document.querySelectorAll("[data-group-countdown], [data-bracket-countdown]").forEach(timer => {
    const status = String(timer.dataset.status || "scheduled").toLowerCase();
    if (status === "completed") {
      timer.textContent = "COMPLETED";
      return;
    }
    if (status === "in_progress" || status === "board_selection") {
      timer.textContent = status === "board_selection" ? "BOARD SELECTION OPEN" : "LIVE NOW";
      return;
    }
    const startAt = parseBracketTimestamp(timer.dataset.startAt);
    if (!startAt || status === "pending_schedule" || status === "awaiting_schedule") {
      timer.textContent = "SCHEDULE PENDING";
      return;
    }
    const remaining = Math.max(0, startAt - Date.now());
    if (remaining === 0) {
      timer.textContent = "STARTING";
      return;
    }
    const totalSeconds = Math.floor(remaining / 1000);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    timer.textContent = days > 0
      ? `${days}d ${hours}h ${minutes}m ${seconds}s`
      : hours > 0
        ? `${hours}h ${minutes}m ${seconds}s`
        : `${minutes}m ${seconds}s`;
  });
}

// Keep the Brackets screen mounted when players switch tabs.
let bracketResponseCache = null;
let bracketResponseCacheAt = 0;
let bracketAssignmentCache = null;
let bracketAssignmentCacheAt = 0;
let bracketsRendered = false;
const BRACKET_CACHE_TTL = 30 * 1000;
const BRACKET_ASSIGNMENT_CACHE_TTL = 60 * 1000;

async function showBrackets() {
  if (bracketsRendered &&
      bracketResponseCache &&
      Date.now() - bracketResponseCacheAt < BRACKET_CACHE_TTL) {
    if (!bracketCountdownInterval) {
      updateGroupCountdowns();
      bracketCountdownInterval = setInterval(updateGroupCountdowns, 1000);
    }
    return;
  }
  if (bracketCountdownInterval) clearInterval(bracketCountdownInterval);
  bracketsTab.innerHTML = "<h2>TOURNAMENT BRACKETS</h2><p>Loading live bracket...</p>";

  function safe(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, char => ({
      "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
    })[char]);
  }

  try {
    const headers = tg && tg.initData ? { "X-Telegram-Init-Data": tg.initData } : {};
    const now = Date.now();
    const bracketCacheValid = bracketResponseCache &&
      now - bracketResponseCacheAt < BRACKET_CACHE_TTL;
    const assignmentCacheValid = !tg || !tg.initData ||
      (bracketAssignmentCache && now - bracketAssignmentCacheAt < BRACKET_ASSIGNMENT_CACHE_TTL);

    let data;
    if (bracketCacheValid) {
      data = bracketResponseCache;
    } else {
      const bracketResponse = await fetch(`${API_URL}/api/tournament/brackets`);
      const bracketData = await bracketResponse.json();
      if (!bracketResponse.ok) throw new Error(bracketData.error || "Bracket unavailable.");
      data = bracketData;
      bracketResponseCache = data;
      bracketResponseCacheAt = now;
    }

    let assignmentData = null;
    if (tg && tg.initData) {
      if (assignmentCacheValid) {
        assignmentData = bracketAssignmentCache;
      } else {
        const assignmentResponse = await fetch(`${API_URL}/api/player/assignment`, { headers });
        assignmentData = await assignmentResponse.json();
        if (!assignmentResponse.ok) throw new Error(assignmentData.error || "Assignment unavailable.");
        bracketAssignmentCache = assignmentData;
        bracketAssignmentCacheAt = now;
      }
    }

    let myMatchId = null;
    let myMatchStatus = "scheduled";
    if (assignmentData && assignmentData.assigned) {
      myMatchId = assignmentData.assignment.matchId || null;
      myMatchStatus = assignmentData.matchStatus || "scheduled";
    }

    const telegramUser = tg && tg.initDataUnsafe ? tg.initDataUnsafe.user : null;
    const myPlayerName = telegramUser
      ? (telegramUser.username
          ? "@" + String(telegramUser.username).replace(/^@/, "")
          : String(telegramUser.first_name || ""))
      : "";
    const isMyPlayerName = name => Boolean(
      myPlayerName && String(name || "").toLowerCase() === myPlayerName.toLowerCase()
    );
    const myNameStyle = "color:#ffe08a;font-weight:800;background:rgba(255,210,90,.14);padding:4px 9px;border:1px solid rgba(255,210,90,.45);border-radius:8px;display:inline-block;";

    const groupRows = data.groups && data.groups.length
      ? data.groups.map(group => {
          const isMyGroup = Boolean(myMatchId && group.matchId === myMatchId);
          const groupPlayers = group.players || [];
          const groupWinnerName = String(group.winner || "").trim().toLowerCase();
          const hasGroupWinner = statusIsCompleted(group.status) && Boolean(groupWinnerName);
          const players = groupPlayers.map(player => {
            const isMe = isMyPlayerName(player.name);
            const isWinner = Boolean(hasGroupWinner && String(player.name || "").trim().toLowerCase() === groupWinnerName);
            const playerNameStyle = isWinner
              ? "color:#55d99b;font-weight:800;"
              : hasGroupWinner ? "" : isMe ? myNameStyle : "";
            const dotStyle = isWinner ? "background:#55d99b;" : "";
            return `<div class="group-player"><span class="group-player-dot" style="${dotStyle}"></span><span class="group-player-name" style="${playerNameStyle}">${safe(player.name)}</span>${isMe ? '<span style="color:#ffe08a;font-size:11px;font-weight:800;margin-left:6px;">YOU</span>' : ""}</div>`;
          }).join("");
          const status = group.winner
            ? "completed"
            : String(group.status || "scheduled").toLowerCase();
          const canPlay = isMyGroup && ["board_selection", "in_progress"].includes(myMatchStatus);
          const scheduledDate = group.scheduledAt
            ? new Date(group.scheduledAt).toLocaleString("en-US", {
                timeZone: "Africa/Addis_Ababa",
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                hour12: true
              })
            : "Schedule pending";
          const matchLabel = group.matchNumber || group.groupNumber;
          const buttonLabel = myMatchStatus === "board_selection" ? "PLAY — SELECT BOARD" : "PLAY MATCH";
          return `
            <article class="group-card${status === "in_progress" ? " match-live-card" : ""}" data-group-card data-match-id="${safe(group.matchId || "")}">
              <button type="button" class="group-card-toggle" aria-expanded="false">
                <span class="group-card-top">
                  <strong>Match #${safe(matchLabel)}</strong>${isMyGroup ? '<span style="color:#ffe08a;font-size:11px;font-weight:800;margin-left:8px;">YOUR MATCH</span>' : ""}
                  <span class="group-card-time">
                    <span class="group-clock-icon" aria-hidden="true">◷</span>
                    <span class="group-scheduled-date">${safe(scheduledDate)}</span>
                    <b class="group-countdown" data-group-countdown data-start-at="${safe(group.scheduledAt || "")}" data-status="${safe(status)}">Loading...</b>
                  </span>
                </span>
                <span class="group-card-meta">
                  <span class="group-status status-${safe(status)}">${safe(status === "scheduled" ? "Scheduled" : status.replaceAll("_", " "))}</span>
                  <span class="group-player-count">${safe(group.playerCount)}P</span>
                  <span class="group-chevron" aria-hidden="true">⌄</span>
                </span>
              </button>
              ${isMyGroup ? `<button type="button" class="group-play-button" ${canPlay ? "" : "disabled"}>${canPlay ? buttonLabel : "WAIT FOR MATCH TIME"}</button>` : ""}
              <div class="group-card-details" hidden>
                <div class="group-player-list">${players || '<span class="group-empty">Players will appear after assignments.</span>'}</div>
                ${["board_selection", "in_progress"].includes(status) && group.matchId ? `<button type="button" class="watch-live-button" data-watch-match="${safe(group.matchId)}">WATCH LIVE</button>` : ""}
                ${isMyGroup && !canPlay ? '<p class="group-wait-note">PLAY opens when your 100-second board-selection window begins.</p>' : ""}
              </div>
            </article>
          `;
        }).join("")
      : Array.from({ length: 32 }, (_, index) => {
          const tournamentDate = String(data.tournamentDate || "");
          const dateParts = tournamentDate.split("-").map(Number);
          const hasValidDate = /^\d{4}-\d{2}-\d{2}$/.test(tournamentDate) &&
            dateParts.length === 3 && dateParts.every(Number.isFinite);
          // 4:30 PM Addis Ababa is 13:30 UTC; each following match is five minutes later.
          const scheduledAt = hasValidDate
            ? new Date(Date.UTC(dateParts[0], dateParts[1] - 1, dateParts[2], 13, 30 + index * 5)).toISOString()
            : "";
          const scheduledDate = scheduledAt
            ? new Date(scheduledAt).toLocaleString("en-US", {
                timeZone: "Africa/Addis_Ababa",
                month: "short",
                day: "numeric",
                hour: "2-digit",
                minute: "2-digit",
                hour12: true
              })
            : "Schedule pending";
          return `
            <article class="group-card" data-group-card>
              <button type="button" class="group-card-toggle" aria-expanded="false">
                <span class="group-card-top">
                  <strong>Match #${index + 1}</strong>
                  <span class="group-card-time">
                    <span class="group-clock-icon" aria-hidden="true">◷</span>
                    <span class="group-scheduled-date">${safe(scheduledDate)}</span>
                    <b class="group-countdown" data-group-countdown data-start-at="${safe(scheduledAt)}" data-status="scheduled">Loading...</b>
                  </span>
                </span>
                <span class="group-card-meta">
                  <span class="group-status status-scheduled">Scheduled</span>
                  <span class="group-player-count">0P</span>
                  <span class="group-chevron" aria-hidden="true">⌄</span>
                </span>
              </button>
              <div class="group-card-details" hidden><p class="group-empty">Players will appear after assignments.</p></div>
            </article>
          `;
        }).join("");

    const stageDefinitions = [
      ["round32", "ROUND OF 32", "16 MATCHES", "round-blue"],
      ["round16", "ROUND OF 16", "8 MATCHES", "round-cyan"],
      ["quarterfinals", "QUARTER-FINALS", "4 MATCHES", "round-teal"],
      ["semifinals", "SEMI-FINALS", "2 MATCHES", "round-orange"],
      ["thirdPlace", "THIRD-PLACE MATCH", "1 MATCH", "round-bronze"],
      ["final", "GRAND FINAL", "1 MATCH", "round-gold"]
    ];

    function statusIsCompleted(status) {
      return String(status || "").toLowerCase() === "completed";
    }

    function getRoundStatus(matches) {
      const statuses = (matches || []).map(match => String(match.status || "scheduled").toLowerCase());
      if (statuses.length && statuses.every(status => status === "completed")) return "completed";
      if (statuses.includes("in_progress")) return "in_progress";
      if (statuses.includes("board_selection")) return "board_selection";
      return "scheduled";
    }

    // Once Round of 32 has been created, the tournament has advanced
    // beyond Preliminary. Use the bracket progression as the authoritative
    // signal so stale group status values cannot put Preliminary back in Active.
    const round32Matches = data.rounds && data.rounds.round32 &&
      Array.isArray(data.rounds.round32.matches)
      ? data.rounds.round32.matches
      : [];
    const preliminaryFinished = Boolean(
      round32Matches.length > 0 ||
      (data.groups && data.groups.length &&
       data.groups.every(group => String(group.status || "").toLowerCase() === "completed"))
    );

    let activeStage = null;
    let activeStageKey = "";
    let activeStageTitle = "";
    let activeStageCount = "";
    if (preliminaryFinished) {
      for (const [key, title, count] of stageDefinitions) {
        const stage = data.rounds && data.rounds[key];
        const matches = stage && Array.isArray(stage.matches) ? stage.matches : [];
        const stageFinished = matches.length > 0 &&
          matches.every(match => String(match.status || "").toLowerCase() === "completed");
        if (!stageFinished) {
          activeStage = stage || { matches: [] };
          activeStageKey = key;
          activeStageTitle = title;
          activeStageCount = count;
          break;
        }
      }

    }

    function matchStatusForNames(status, winner) {
      return String(status || "").toLowerCase() === "completed" && Boolean(winner);
    }

    function renderKnockoutCards(matches, isPast = false) {
      return (matches || []).map(match => {
        const isMyMatch = Boolean(myMatchId && match.matchId === myMatchId);
        const matchPlayers = match.players || [];
        const hasWinner = matchStatusForNames(match.status, match.winner);
        const winnerName = hasWinner ? String(match.winner).trim().toLowerCase() : "";
        const players = matchPlayers.map(player => {
          const isMe = isMyPlayerName(player.name);
          const isWinner = Boolean(winnerName && String(player.name || "").trim().toLowerCase() === winnerName);
          const playerNameStyle = isWinner
            ? "color:#55d99b;font-weight:800;"
            : winnerName ? "" : isMe ? myNameStyle : "";
          const dotStyle = isWinner ? "background:#55d99b;" : "";
            return `<div class="group-player"><span class="group-player-dot" style="${dotStyle}"></span><span class="group-player-name" style="${playerNameStyle}">${safe(player.name)}</span>${isMe ? '<span style="color:#ffe08a;font-size:11px;font-weight:800;margin-left:6px;">YOU</span>' : ""}</div>`;
        }).join("");
        const matchStatus = match.winner
          ? "completed"
          : String(match.status || "scheduled").toLowerCase();
        const canPlay = !isPast && isMyMatch && ["board_selection", "in_progress"].includes(myMatchStatus);
        const scheduledDate = match.scheduledAt
          ? new Date(match.scheduledAt).toLocaleString("en-US", {
              timeZone: "Africa/Addis_Ababa",
              month: "short",
              day: "numeric",
              hour: "2-digit",
              minute: "2-digit",
              hour12: true
            })
          : "Schedule pending";
        const buttonLabel = myMatchStatus === "board_selection" ? "PLAY — SELECT BOARD" : "PLAY MATCH";
        return `
          <article class="group-card${matchStatus === "in_progress" ? " match-live-card" : ""}" data-group-card data-match-id="${safe(match.matchId || "")}">
            <button type="button" class="group-card-toggle" aria-expanded="false">
              <span class="group-card-top">
                <strong>Match #${safe(match.matchNumber || "")}</strong>${isMyMatch ? '<span style="color:#ffe08a;font-size:11px;font-weight:800;margin-left:8px;">YOUR MATCH</span>' : ""}
                <span class="group-card-time">
                  <span class="group-clock-icon" aria-hidden="true">◷</span>
                  <span class="group-scheduled-date">${safe(scheduledDate)}</span>
                  <b class="group-countdown" data-group-countdown data-start-at="${safe(match.scheduledAt || "")}" data-status="${safe(matchStatus)}">Loading...</b>
                </span>
              </span>
              <span class="group-card-meta">
                <span class="group-status status-${safe(matchStatus)}">${safe(matchStatus === "scheduled" ? "Scheduled" : matchStatus.replaceAll("_", " "))}</span>
                <span class="group-player-count">${matchPlayers.length}P</span>
                <span class="group-chevron" aria-hidden="true">⌄</span>
              </span>
            </button>
            ${!isPast && isMyMatch ? `<button type="button" class="group-play-button" ${canPlay ? "" : "disabled"}>${canPlay ? buttonLabel : matchStatus === "completed" ? "MATCH COMPLETED" : "WAIT FOR MATCH TIME"}</button>` : ""}
            <div class="group-card-details" hidden>
              <div class="group-player-list">${players || '<span class="group-empty">Players will appear after qualification.</span>'}</div>
              ${["board_selection", "in_progress"].includes(matchStatus) && match.matchId ? `<button type="button" class="watch-live-button" data-watch-match="${safe(match.matchId)}">WATCH LIVE</button>` : ""}
              ${!isPast && isMyMatch && !canPlay && matchStatus !== "completed" ? '<p class="group-wait-note">PLAY opens when your 100-second board-selection window begins.</p>' : ""}
            </div>
          </article>
        `;
      }).join("");
    }

    // Keep completed matches out of Active Matches, even when other
    // matches in the same round are still waiting or live.
    const activeStageMatches = activeStage && Array.isArray(activeStage.matches)
      ? activeStage.matches
      : [];
    const activeStageCards = renderKnockoutCards(activeStageMatches);

    const allPreliminaryCompleted = Boolean(data.groups && data.groups.length &&
      data.groups.every(group => String(group.status || "").toLowerCase() === "completed"));
    const preliminaryPastCards = allPreliminaryCompleted ? (data.groups || []).map(group => {
          const groupPlayers = group.players || [];
          const groupWinnerName = String(group.winner || "").trim().toLowerCase();
          const hasGroupWinner = String(group.status || "").toLowerCase() === "completed" && Boolean(groupWinnerName);
          const players = groupPlayers.map(player => {
            const isMe = isMyPlayerName(player.name);
            const isWinner = Boolean(hasGroupWinner && String(player.name || "").trim().toLowerCase() === groupWinnerName);
            const playerNameStyle = isWinner
              ? "color:#55d99b;font-weight:800;"
              : hasGroupWinner ? "" : isMe ? myNameStyle : "";
            const dotStyle = isWinner ? "background:#55d99b;" : "";
            return `<div class="group-player"><span class="group-player-dot" style="${dotStyle}"></span><span class="group-player-name" style="${playerNameStyle}">${safe(player.name)}</span>${isMe ? '<span style="color:#ffe08a;font-size:11px;font-weight:800;margin-left:6px;">YOU</span>' : ""}</div>`;
          }).join("");
          const scheduledDate = group.scheduledAt
            ? new Date(group.scheduledAt).toLocaleString("en-US", {timeZone:"Africa/Addis_Ababa",month:"short",day:"numeric",hour:"2-digit",minute:"2-digit",hour12:true})
            : "Schedule pending";
          return `
            <article class="group-card" data-group-card data-match-id="${safe(group.matchId || "")}">
              <button type="button" class="group-card-toggle" aria-expanded="false">
                <span class="group-card-top"><strong>Match #${safe(group.matchNumber || group.groupNumber || "")}</strong><span class="group-card-time"><span class="group-scheduled-date">${safe(scheduledDate)}</span><b class="group-countdown" data-group-countdown data-start-at="${safe(group.scheduledAt || "")}" data-status="completed">COMPLETED</b></span></span>
                <span class="group-card-meta"><span class="group-status status-completed">Completed</span><span class="group-player-count">${safe(group.playerCount || (group.players || []).length)}P</span><span class="group-chevron" aria-hidden="true">⌄</span></span>
              </button>
              <div class="group-card-details" hidden><div class="group-player-list">${players || '<span class="group-empty">No player details available.</span>'}</div></div>
            </article>
          `;
        }).join("")
      : "";

    function renderCollapsibleRound(title, meta, body, id, colorClass = "round-purple", status = "completed", expanded = false, kicker = "COMPLETED ROUND") {
      return `
        <section class="bracket-round-accordion ${colorClass} status-round-${status}">
          <button type="button" class="bracket-round-toggle${expanded ? " expanded" : ""}" data-round-toggle="${id}" aria-expanded="${expanded}">
            <span class="bracket-round-title-wrap">
              <span class="bracket-round-kicker">${kicker}</span>
              <strong class="bracket-round-title">${title}</strong>
              <span class="bracket-round-meta">${meta}</span>
            </span>
            <span class="bracket-round-right">${status === "in_progress" ? '<span class="bracket-round-live"><span class="bracket-live-dot"></span>LIVE NOW</span>' : ""}<span class="bracket-round-chevron" aria-hidden="true">⌄</span></span>
          </button>
          <div class="bracket-round-content" data-round-content="${id}"${expanded ? "" : " hidden"}>${body}</div>
        </section>
      `;
    }

    const pastStageSections = stageDefinitions.map(([key, title, count, colorClass]) => {
      const stage = data.rounds && data.rounds[key];
      const matches = stage && Array.isArray(stage.matches) ? stage.matches : [];
      const roundStatus = getRoundStatus(matches);
      // A whole round moves to Past Matches only after every match is completed.
      return matches.length && roundStatus === "completed"
        ? renderCollapsibleRound(
            title,
            `${matches.length} COMPLETED MATCHES`,
            renderKnockoutCards(matches, true),
            `past-${key}`,
            colorClass,
            roundStatus
          )
        : "";
    }).filter(Boolean);

    const activeContent = preliminaryFinished
      ? (activeStage
          ? renderCollapsibleRound(
              activeStageTitle,
              activeStageCount,
              activeStageCards || '<p class="group-empty">Matches are being prepared.</p>',
              "active-" + activeStageKey,
              stageDefinitions.find(item => item[0] === activeStageKey)?.[3] || "round-purple",
              getRoundStatus(activeStage.matches),
              true,
              "ACTIVE ROUND"
            )
          : '<p class="group-empty">The tournament is complete. All matches are now in Past Matches.</p>')
      : renderCollapsibleRound(
          "PRELIMINARY ROUND",
          "32 MATCHES",
          groupRows,
          "active-preliminary",
          "round-purple",
          getRoundStatus(data.groups || []),
          true,
          "ACTIVE ROUND"
        );

    const pastContent = [
      preliminaryPastCards
        ? renderCollapsibleRound("PRELIMINARY ROUND", "COMPLETED MATCHES", preliminaryPastCards, "past-preliminary")
        : "",
      ...pastStageSections
    ].filter(Boolean).join("") || '<p class="group-empty">Completed rounds will appear here.</p>';

    bracketsTab.innerHTML = `
      <h2>TOURNAMENT BRACKETS</h2>
      <p>${safe(data.tournamentDate)} · 32 groups · 32 qualifying places</p>
      <div class="match-screen-tabs" role="tablist">
        <button type="button" class="active" data-bracket-view="active">Active Matches</button>
        <button type="button" data-bracket-view="past">Past Matches</button>
      </div>
      <div data-bracket-panel="active">${activeContent}</div>
      <div data-bracket-panel="past" hidden>${pastContent}</div>
    `;
    bracketsRendered = true;

    bracketsTab.querySelectorAll("[data-bracket-view]").forEach(button => {
      button.addEventListener("click", () => {
        const view = button.dataset.bracketView;
        bracketsTab.querySelectorAll("[data-bracket-view]").forEach(item =>
          item.classList.toggle("active", item === button)
        );
        bracketsTab.querySelectorAll("[data-bracket-panel]").forEach(panel =>
          panel.hidden = panel.dataset.bracketPanel !== view
        );
      });
    });

    bracketsTab.querySelectorAll("[data-round-toggle]").forEach(button => {
      button.addEventListener("click", () => {
        const id = button.dataset.roundToggle;
        const panel = bracketsTab.querySelector(`[data-round-content="${id}"]`);
        const expanded = button.getAttribute("aria-expanded") === "true";
        button.setAttribute("aria-expanded", String(!expanded));
        panel.hidden = expanded;
        button.classList.toggle("expanded", !expanded);
      });
    });

    document.querySelectorAll("[data-group-card]").forEach(card => {
      const toggle = card.querySelector(".group-card-toggle");
      const details = card.querySelector(".group-card-details");
      if (toggle && details) toggle.addEventListener("click", () => {
        const expanded = toggle.getAttribute("aria-expanded") === "true";
        toggle.setAttribute("aria-expanded", String(!expanded));
        details.hidden = expanded;
        card.classList.toggle("expanded", !expanded);
      });
      const play = card.querySelector(".group-play-button");
      if (play) play.addEventListener("click", () => {
        if (!play.disabled) {
          gameReturnTab = "brackets";
          openTournamentGameRoom();
        }
      });
    });

    document.querySelectorAll(".bracket-play-button").forEach(button => {
      button.addEventListener("click", () => { gameReturnTab = "brackets"; openTournamentGameRoom(); });
    });

    document.querySelectorAll(".watch-live-button").forEach(button => {
      button.addEventListener("click", () => {
        const matchId = button.dataset.watchMatch;
        if (matchId) openSpectatorMatch(matchId);
      });
    });

    updateGroupCountdowns();

    bracketCountdownInterval = setInterval(updateGroupCountdowns, 1000);
  } catch(error) {
    console.error("Bracket loading error:",error);
    bracketsTab.innerHTML = `<h2>TOURNAMENT BRACKETS</h2><p>${safe(error.message)}</p>`;
  }
}

navButtons.forEach(button => {
  button.addEventListener("click", () => {
    // Leaving Watch Live through the bottom navigation must clear spectator
    // state before showTab decides whether Daily/Weekly should be visible.
    if (activeSpectatorMatchId) stopSpectatorRefresh();
    showTab(button.dataset.tab);
  });
});
// Load player's tournament group assignment
async function loadAssignment() {
  if (!tg || !tg.initData) return;

  try {
    const response = await fetch(
      `${API_URL}/api/player/assignment`,
      {
        headers: {
          "X-Telegram-Init-Data": tg.initData
        }
      }
    );

    const result = await response.json();

    if (!response.ok) {
      throw new Error(result.error || "Assignment unavailable.");
    }

    let section = document.getElementById("assignmentInfo");

    if (!section) {
      section = document.createElement("section");
      section.id = "assignmentInfo";
      section.className = "tournament-card";
      document.querySelector(".app").appendChild(section);
    }

    if (!result.assigned) {
      section.innerHTML = `
        <h2>YOUR GROUP</h2>
        <p>Group assignments will appear after registration closes.</p>
      `;
      return;
    }

    const assignment = result.assignment;

    const time = new Date(assignment.scheduledAt)
      .toLocaleTimeString("en-GB", {
        timeZone: "Africa/Addis_Ababa",
        hour: "2-digit",
        minute: "2-digit"
      });

    section.innerHTML = `
      <h2>YOUR GROUP: ${assignment.groupNumber}</h2>
      <p>Match time: ${time}</p>
      <p>Status: ${assignment.status}</p>
    `;

  } catch (error) {
    console.error("Assignment error:", error);
  }
}

// Assignment details are temporarily hidden from the Home tab.


// ===================================
// MY MATCHES - LOAD PLAYER MATCH
// ===================================

let gameRoomPoll = null;
let gameReturnTab = "brackets";
let activeGameRoomType = "playBingo";
let adminGameRoomPreview = false;

let myMatchesRefreshInterval = null;
let myMatchesCountdownInterval = null;
let myMatchesServerOffset = 0;
let myMatchesData = [];
let spectatorEventSource = null;
let spectatorCountdownInterval = null;
let spectatorMatchState = null;
let spectatorWinnerShownFor = null;
let spectatorCountdownTarget = null;
let spectatorCountdownStatus = "";
let activeSpectatorMatchId = null;

function escapeMatchText(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, char => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[char]);
}

function stopMyMatchesRefresh() {
  if (myMatchesRefreshInterval) {
    clearInterval(myMatchesRefreshInterval);
    myMatchesRefreshInterval = null;
  }
  if (myMatchesCountdownInterval) {
    clearInterval(myMatchesCountdownInterval);
    myMatchesCountdownInterval = null;
  }
}

function stopSpectatorRefresh() {
  if (spectatorEventSource) {
    spectatorEventSource.close();
    spectatorEventSource = null;
  }
  if (spectatorCountdownInterval) {
    clearInterval(spectatorCountdownInterval);
    spectatorCountdownInterval = null;
  }
  spectatorCountdownTarget = null;
  spectatorCountdownStatus = "";
  spectatorMatchState = null;
  spectatorWinnerShownFor = null;
  activeSpectatorMatchId = null;
}

function updateSpectatorCountdown() {
  const element = document.getElementById("spectatorCountdown");
  if (!element) return;
  if (spectatorCountdownStatus === "board_selection" && spectatorCountdownTarget) {
    const seconds = Math.max(0, Math.ceil((spectatorCountdownTarget - Date.now()) / 1000));
    element.textContent = `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  } else if (spectatorCountdownStatus === "in_progress") {
    element.textContent = "IN PROGRESS";
  } else if (spectatorCountdownStatus === "completed") {
    element.textContent = "FINISHED";
  } else {
    element.textContent = "—";
  }
}

async function loadPlayerHistory() {
  if (!tg || !tg.initData) {
    historyTab.innerHTML = "<h2>MATCH HISTORY</h2><p>Open Bingo Champions through Telegram to view your results.</p>";
    return;
  }
  historyTab.innerHTML = "<h2>MATCH HISTORY</h2><p>Loading your results...</p>";
  try {
    const response = await fetch(`${API_URL}/api/player/history`, {
      headers: { "X-Telegram-Init-Data": tg.initData }
    });
    const result = await response.json();
    if (!response.ok || !result.success) throw new Error(result.error || "History unavailable.");
    const rows = (result.history || []).map(item => {
      const time = item.completedAt
        ? new Date(item.completedAt).toLocaleString("en-GB", { timeZone: "Africa/Addis_Ababa", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })
        : item.tournamentDate;
      return `<article class="tournament-card" style="margin-bottom:10px;">
        <strong>${escapeMatchText(item.roundLabel)}${item.matchNumber ? " #" + escapeMatchText(item.matchNumber) : ""}</strong>
        <p>${escapeMatchText(item.tournamentDate)} · ${escapeMatchText(time)}</p>
        <p style="font-weight:800;color:${item.isWinner ? "#20b26b" : "inherit"};">${item.isWinner ? "WIN" : "PLAYED"}</p>
      </article>`;
    }).join("");
    historyTab.innerHTML = `
      <h2>MATCH HISTORY</h2>
      <div class="tournament-card">
        <p>Matches played: <strong>${Number(result.gamesPlayed || 0)}</strong></p>
        <p>Matches won: <strong>${Number(result.gamesWon || 0)}</strong></p>
      </div>
      <h3>RECENT MATCHES</h3>
      ${rows || "<p>No completed matches yet.</p>"}
    `;
  } catch (error) {
    console.error("Match history error:", error);
    historyTab.innerHTML = `<h2>MATCH HISTORY</h2><p>${escapeMatchText(error.message)}</p>`;
  }
}

function formatMatchCountdown(match) {
  const status = String(match.status || "").toLowerCase();
  if (status === "completed") return match.winner ? (match.winner.isYou ? "WON" : "LOST") : "COMPLETED";
  if (status === "cancelled") return "COMPLETED";
  if (status === "pending_schedule" || !match.countdown || !match.countdown.targetAt) {
    return "SCHEDULE PENDING";
  }

  const targetAt = Number(match.countdown.targetAt);
  if (!Number.isFinite(targetAt)) return "SCHEDULE PENDING";

  const remainingMs = Math.max(0, targetAt - (Date.now() + myMatchesServerOffset));
  if (remainingMs === 0) return "STARTING...";

  const totalSeconds = Math.floor(remainingMs / 1000);
  const days = Math.floor(totalSeconds / 86400);
  const hours = Math.floor((totalSeconds % 86400) / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const clock = [hours, minutes, seconds]
    .map(value => String(value).padStart(2, "0"))
    .join(":");

  return days > 0 ? days + "d " + clock : clock;
}

function updateMyMatchCountdowns() {
  document.querySelectorAll("[data-my-match-countdown]").forEach(timer => {
    const index = Number(timer.dataset.matchIndex);
    const match = myMatchesData[index];
    if (match) timer.textContent = formatMatchCountdown(match);
  });
}

function renderMyMatches() {
  const match = myMatchesData[0] || null;
  const status = String(match?.status || "scheduled").toLowerCase();
  const isCompleted = ["completed", "cancelled"].includes(status);
  const canEnter = ["board_selection", "in_progress"].includes(status);
  const roundLabel = match?.roundLabel || "Your tournament fixture";
  const matchNumber = match?.matchNumber || match?.groupNumber;
  const scheduledTime = match?.scheduledAt
    ? new Date(Number(match.scheduledAt)).toLocaleString("en-US", {
        timeZone: "Africa/Addis_Ababa",
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hour12: true
      })
    : "Schedule pending";
  const statusLabel = status === "board_selection" ? "BOARD SELECTION OPEN"
    : status === "in_progress" ? "LIVE NOW"
    : status === "completed" ? (match?.winner?.isYou ? "WON" : "LOST")
    : status === "cancelled" ? "CANCELLED"
    : "UPCOMING";
  const winnerName = match?.winner?.displayName || "";
  const nextRound = (() => {
    const key = String(match?.stage || "").toLowerCase();
    if (key === "preliminary") return "ROUND OF 32";
    if (key === "round32") return "ROUND OF 16";
    if (key === "round16") return "QUARTER-FINALS";
    if (key === "quarterfinals") return "SEMI-FINALS";
    if (key === "semifinals") return "FINAL ROUNDS";
    return "NEXT ROUND";
  })();

  matchesTab.innerHTML = `
    <section class="my-matches-simple">
      <div class="my-matches-simple-heading">
        <h2>MY MATCHES</h2>
        <button type="button" id="refreshMyMatches" aria-label="Refresh matches">↻</button>
      </div>
      ${match ? `
        <article class="my-matches-simple-card">
          <div class="my-matches-simple-top">
            <span>${escapeMatchText(roundLabel)}</span>
            <b class="my-matches-simple-status ${isCompleted ? "is-done" : canEnter ? "is-live" : ""}">${statusLabel}</b>
          </div>
          <h3>${matchNumber ? "Match #" + escapeMatchText(matchNumber) : escapeMatchText(roundLabel)}</h3>
          <p class="my-matches-simple-time">${escapeMatchText(scheduledTime)}</p>
          <div class="my-matches-simple-count-label">${status === "board_selection" ? "BOARD SELECTION CLOSES IN" : status === "in_progress" ? "MATCH STATUS" : isCompleted ? "MATCH RESULT" : "MATCH STARTS IN"}</div>
          <div class="my-matches-simple-count" data-my-match-countdown data-match-index="0">${escapeMatchText(formatMatchCountdown(match))}</div>
          ${match.boardNumber ? `<p class="my-matches-simple-board">Your board: #${escapeMatchText(match.boardNumber)}</p>` : ""}
          ${winnerName ? `<p class="my-matches-simple-winner">Winner: ${escapeMatchText(winnerName)}</p>` : ""}
          ${canEnter ? '<button type="button" class="my-matches-simple-action" data-play-assigned-match>VIEW MATCH</button>' : ""}
          ${status === "scheduled" ? '<p class="my-matches-simple-note">Your match will open automatically when its scheduled time arrives.</p>' : ""}
        </article>
        ${!isCompleted && status !== "cancelled" ? `
          <div class="my-matches-simple-next">
            <span class="my-matches-simple-lock">🔒</span>
            <div><strong>${nextRound}</strong><small>Unlocks when you qualify from this match.</small></div>
          </div>
        ` : ""}
      ` : `
        <div class="my-matches-simple-empty">
          <strong>NO MATCH ASSIGNED YET</strong>
          <p>Your fixture will appear here after tournament assignments are ready.</p>
        </div>
      `}
    </section>
  `;

  const refreshButton = document.getElementById("refreshMyMatches");
  if (refreshButton) refreshButton.addEventListener("click", () => loadMyMatch());
  matchesTab.querySelectorAll("[data-play-assigned-match]").forEach(button => {
    button.addEventListener("click", () => {
      gameReturnTab = "matches";
      openTournamentGameRoom();
    });
  });
  updateMyMatchCountdowns();
}

async function loadMyMatch() {
  stopSpectatorRefresh();

  if (!tg || !tg.initData) {
    matchesTab.innerHTML = `
      <h2>MY MATCHES</h2>
      <p>Open Bingo Champions through Telegram to view your assigned matches.</p>
    `;
    return;
  }

  if (!myMatchesData.length) {
    matchesTab.innerHTML = "<h2>MY MATCHES</h2><p>Loading your assigned matches...</p>";
  }

  try {
    const response = await fetch(`${API_URL}/api/matches/my`, {
      headers: { "X-Telegram-Init-Data": tg.initData },
      cache: "no-store"
    });
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
      throw new Error("The My Matches API returned an invalid response. Please try again after the server update is live.");
    }
    const result = await response.json();

    if (!response.ok || !result.success) {
      throw new Error(result.error || "Could not load your assigned matches.");
    }

    myMatchesServerOffset = Number(result.serverNow || Date.now()) - Date.now();
    myMatchesData = Array.isArray(result.matches) ? result.matches : [];
    renderMyMatches();
  } catch (error) {
    console.error("My matches error:", error);
    if (!myMatchesData.length) {
      matchesTab.innerHTML = `<h2>MY MATCHES</h2><p>${escapeMatchText(error.message)}</p>`;
    }
  }

  if (!myMatchesCountdownInterval) {
    myMatchesCountdownInterval = setInterval(updateMyMatchCountdowns, 1000);
  }
}

const winnerPopupShownMatches = new Set();

function showWinnerPopup(winner, drawnNumbers, isWinner) {
  if (!winner || !winner.name || !winner.card) return;

  const matchKey = String(activeSpectatorMatchId || document.getElementById("gameId")?.textContent || "");
  const popupKey = matchKey + ":" + String(winner.boardNumber || winner.name);
  if (winnerPopupShownMatches.has(popupKey)) return;
  winnerPopupShownMatches.add(popupKey);

  const called = new Set((drawnNumbers || []).map(Number));
  const letters = ["B", "I", "N", "G", "O"];
  const winningCells = new Set();
  const isMarked = (letter, index) => {
    const number = Number(winner.card[letter]?.[index] ?? 0);
    return number === 0 || called.has(number);
  };

  // Highlight every completed winning pattern on the winning board.
  for (let row = 0; row < 5; row++) {
    if (letters.every(letter => isMarked(letter, row))) {
      letters.forEach(letter => winningCells.add(letter + "-" + row));
    }
  }
  for (const letter of letters) {
    if (Array.from({length: 5}, (_, row) => isMarked(letter, row)).every(Boolean)) {
      for (let row = 0; row < 5; row++) winningCells.add(letter + "-" + row);
    }
  }
  if (letters.every((letter, index) => isMarked(letter, index))) {
    letters.forEach((letter, index) => winningCells.add(letter + "-" + index));
  }
  if (letters.every((letter, index) => isMarked(letter, 4 - index))) {
    letters.forEach((letter, index) => winningCells.add(letter + "-" + (4 - index)));
  }
  if ([["B", 0], ["O", 0], ["B", 4], ["O", 4]].every(([letter, row]) => isMarked(letter, row))) {
    [["B", 0], ["O", 0], ["B", 4], ["O", 4]].forEach(([letter, row]) => winningCells.add(letter + "-" + row));
  }

  const cells = [];
  for (let row = 0; row < 5; row++) {
    for (const letter of letters) {
      const number = Number(winner.card[letter]?.[row] ?? 0);
      const marked = number === 0 || called.has(number);
      const winning = winningCells.has(letter + "-" + row);
      cells.push(`<div class="winner-popup-cell${marked ? " is-marked" : ""}${winning ? " is-winning-line" : ""}">${number === 0 ? "FREE" : number}</div>`);
    }
  }

  const overlay = document.createElement("div");
  overlay.className = "winner-popup-overlay";
  overlay.innerHTML = `
    <section class="winner-popup" role="dialog" aria-modal="true" aria-label="Match winner">
      <div class="winner-popup-trophy">🏆</div>
      <p class="winner-popup-eyebrow">${isWinner ? "YOU WON!" : "MATCH WINNER"}</p>
      <h2>${escapeMatchText(winner.name)}</h2>
      <div class="winner-popup-board-label">WINNING BOARD #${escapeMatchText(winner.boardNumber || "—")}</div>
      <div class="winner-popup-letters">${letters.map(letter => `<span>${letter}</span>`).join("")}</div>
      <div class="winner-popup-grid">${cells.join("")}</div>
      <p class="winner-popup-marked-note">Gold numbers show the winning line. Green numbers were called.</p>
      <button type="button" class="winner-popup-close">CONTINUE</button>
    </section>
  `;
  document.body.appendChild(overlay);
  overlay.querySelector(".winner-popup-close").addEventListener("click", () => {
    overlay.remove();

    // Every viewer returns to Brackets after acknowledging the winner.
    if (gameRoomPoll) {
      clearInterval(gameRoomPoll);
      gameRoomPoll = null;
    }
    const room = document.getElementById("gameRoom");
    if (room) room.hidden = true;
    document.querySelector(".app")?.classList.remove("game-active");

    stopSpectatorRefresh();
    bracketResponseCache = null;
    bracketResponseCacheAt = 0;
    bracketAssignmentCache = null;
    bracketAssignmentCacheAt = 0;
    bracketsRendered = false;
    showTab("brackets");
  });
}

async function openSpectatorMatch(matchId) {
  stopMyMatchesRefresh();
  stopSpectatorRefresh();
  activeSpectatorMatchId = String(matchId);
  showTab("matches", { skipLoad: true });

  matchesTab.innerHTML = `
    <section class="spectator-screen">
      <div class="spectator-screen-top">
        <div class="spectator-stats">
          <div class="spectator-stat"><span>STATUS</span><strong id="spectatorStatus">CONNECTING...</strong></div>
          <div class="spectator-stat"><span>PLAYERS</span><strong id="spectatorPlayerCount">—</strong></div>
          <div class="spectator-stat"><span>COUNTDOWN</span><strong id="spectatorCountdown">—</strong></div>
          <div class="spectator-stat spectator-current-call-stat"><strong id="spectatorLatestCall">—</strong></div>
        </div>
      </div>
      <div class="spectator-columns">
        <div class="spectator-left-column">
          <section class="spectator-called-panel">
            <div class="spectator-panel-heading">
              <strong>CALLED NUMBERS</strong>
              <span><b id="spectatorCallsCount">0</b>/75</span>
            </div>
            <div class="spectator-called-letters"><span>B</span><span>I</span><span>N</span><span>G</span><span>O</span></div>
            <div id="spectatorCalledNumbers" class="spectator-called-grid"></div>
            <p id="spectatorWinner" class="spectator-winner"></p>
          </section>
          <button type="button" class="spectator-back-brackets-button">BACK TO BRACKETS</button>
        </div>
        <section class="spectator-cartelas-panel">
          <div class="recent-calls-panel spectator-recent-calls-panel">
            <div id="spectatorRecentCalls" class="recent-calls"></div>
          </div>
          <div class="spectator-panel-heading"><strong>PLAYER CARTELAS</strong></div>
          <div id="spectatorBoards" class="spectator-boards-scroll"></div>
        </section>
      </div>
    </section>
  `;

  matchesTab.querySelector(".spectator-back-brackets-button")?.addEventListener("click", () => {
    stopSpectatorRefresh();
    bracketResponseCache = null;
    bracketResponseCacheAt = 0;
    bracketAssignmentCache = null;
    bracketAssignmentCacheAt = 0;
    bracketsRendered = false;
    showTab("brackets");
  });

  await refreshSpectatorMatch();
  if (activeSpectatorMatchId && spectatorMatchState) {
    const streamMatchId = activeSpectatorMatchId;
    spectatorEventSource = new EventSource(
      `${API_URL}/api/tournament/matches/${encodeURIComponent(streamMatchId)}/live/stream`
    );
    spectatorEventSource.addEventListener("match-update", event => {
      if (streamMatchId !== activeSpectatorMatchId) return;
      try {
        applySpectatorMatchUpdate(JSON.parse(event.data));
      } catch (error) {
        console.error("Invalid Watch Live update:", error);
      }
    });
    // EventSource reconnects automatically; keep the last good screen visible.
    spectatorCountdownInterval = setInterval(updateSpectatorCountdown, 1000);
  }
}

async function refreshSpectatorMatch() {
  const matchId = activeSpectatorMatchId;
  if (!matchId) return;

  try {
    const response = await fetch(`${API_URL}/api/tournament/matches/${encodeURIComponent(matchId)}/live`);
    const result = await response.json();

    if (matchId !== activeSpectatorMatchId) return;
    if (!response.ok || !result.success) {
      throw new Error(result.error || "Live match is unavailable.");
    }

    spectatorMatchState = result.match;
    renderSpectatorMatch(spectatorMatchState);
  } catch (error) {
    if (matchId !== activeSpectatorMatchId) return;
    console.error("Spectator match initial load error:", error);
    const statusElement = document.getElementById("spectatorStatus");
    if (statusElement) statusElement.textContent = error.message;
  }
}

function applySpectatorMatchUpdate(update) {
  const match = spectatorMatchState;
  if (!match || !update || typeof update !== "object") return;

  if (Object.prototype.hasOwnProperty.call(update, "status")) {
    match.status = update.status;
  }
  if (Object.prototype.hasOwnProperty.call(update, "selectionEndsAt")) {
    match.selectionEndsAt = update.selectionEndsAt;
  }
  if (Object.prototype.hasOwnProperty.call(update, "drawnNumbers")) {
    match.drawnNumbers = Array.isArray(update.drawnNumbers) ? update.drawnNumbers : [];
  }
  if (Object.prototype.hasOwnProperty.call(update, "lastCalledNumber")) {
    match.lastCalledNumber = update.lastCalledNumber;
  }
  if (Object.prototype.hasOwnProperty.call(update, "winner")) {
    const rawWinner = update.winner;
    if (!rawWinner) {
      match.winner = null;
    } else {
      const winnerPlayer = null;
      match.winner = {
        name: winnerPlayer?.name || rawWinner.displayName || "Winner",
        boardNumber: rawWinner.boardNumber || null,
        card: rawWinner.card || null,
        telegramId: rawWinner.telegramId || ""
      };
    }
  }
  if (update.boardAssignments && typeof update.boardAssignments === "object") {
    (match.players || []).forEach((player, index) => {
      const assignment = update.boardAssignments[String(index)];
      if (!assignment) return;
      player.boardNumber = assignment.boardNumber || null;
      player.card = assignment.card || null;
    });
  }

  renderSpectatorMatch(match);
}

function renderSpectatorMatch(match) {
  const statusElement = document.getElementById("spectatorStatus");
  if (!statusElement) return;
   const status = String(match.status || "").toLowerCase();
  statusElement.textContent = status.replaceAll("_", " ").toUpperCase();
  statusElement.className = "spectator-status-" + (["scheduled", "board_selection", "in_progress", "completed"].includes(status) ? status : "unknown");
  document.getElementById("spectatorPlayerCount").textContent = match.playerCount || 0;
  document.getElementById("spectatorCallsCount").textContent = (match.drawnNumbers || []).length;
  const last = match.lastCalledNumber;
  const latestNumber = Number(last && typeof last === "object" ? last.number : last || (match.drawnNumbers || []).slice(-1)[0]);
  const latestLetter = last && typeof last === "object" && last.letter
    ? last.letter
    : latestNumber >= 1 && latestNumber <= 15 ? "B"
    : latestNumber <= 30 && latestNumber >= 16 ? "I"
    : latestNumber <= 45 && latestNumber >= 31 ? "N"
    : latestNumber <= 60 && latestNumber >= 46 ? "G"
    : latestNumber <= 75 && latestNumber >= 61 ? "O" : "";
  document.getElementById("spectatorLatestCall").textContent =
    latestNumber >= 1 && latestNumber <= 75 ? `${latestLetter}${latestNumber}` : "—";
   spectatorCountdownStatus = status;
  spectatorCountdownTarget = status === "board_selection" && match.selectionEndsAt
    ? Number(match.selectionEndsAt)
    : null;
  updateSpectatorCountdown();
   const called = new Set(match.drawnNumbers || []);
  const recentCallsElement = document.getElementById("spectatorRecentCalls");
  const spectatorCallsKey = (match.drawnNumbers || []).join(",");
  if (recentCallsElement && recentCallsElement.dataset.callsKey !== spectatorCallsKey) {
    recentCallsElement.dataset.callsKey = spectatorCallsKey;
    const recentCalls = (match.drawnNumbers || []).slice(-5).reverse();
    recentCallsElement.innerHTML = recentCalls.map(number => {
      const value = Number(number);
      const letter = value <= 15 ? "B" : value <= 30 ? "I" : value <= 45 ? "N" : value <= 60 ? "G" : "O";
      return `<span class="recent-call recent-${letter.toLowerCase()}">${letter}${value}</span>`;
    }).join("");
  }
   const boardsElement = document.getElementById("spectatorBoards");
  const letters = ["B", "I", "N", "G", "O"];
  const players = match.players || [];
  const existingCards = Array.from(boardsElement.querySelectorAll(".spectator-player-card"));
   // Keep each player's name/4-digit ID mounted. Rebuild only that player's
  // card when their board is first assigned, never on routine live refreshes.
  players.forEach((player, index) => {
    let playerCard = existingCards[index];
    const boardKey = JSON.stringify({
      boardNumber: player.boardNumber || null,
      hasCard: Boolean(player.card)
    });
     if (!playerCard || playerCard.dataset.boardKey !== boardKey) {
      const nextCard = document.createElement("section");
      nextCard.className = "spectator-player-card";
      nextCard.dataset.boardKey = boardKey;
       if (!player.card) {
        const name = document.createElement("strong");
        name.textContent = player.name || "Player";
        nextCard.appendChild(name);
        const note = document.createElement("p");
        note.textContent = player.boardNumber ? "Loading board..." : "Board not selected yet";
        nextCard.appendChild(note);
      } else {
        const heading = document.createElement("div");
        heading.className = "spectator-player-card-heading";
        const name = document.createElement("strong");
        name.textContent = player.name || "Player";
        const board = document.createElement("small");
        board.textContent = "BOARD #" + player.boardNumber;
        heading.append(name, board);
        nextCard.appendChild(heading);
         const letterRow = document.createElement("div");
        letterRow.className = "spectator-bingo-letters";
        letters.forEach(letter => {
          const cell = document.createElement("div");
          cell.textContent = letter;
          letterRow.appendChild(cell);
        });
        nextCard.appendChild(letterRow);
         const grid = document.createElement("div");
        grid.className = "spectator-bingo-grid";
        for (let row = 0; row < 5; row++) {
          for (const letter of letters) {
            const number = Number(player.card[letter]?.[row] ?? 0);
            const cell = document.createElement("div");
            cell.className = "spectator-bingo-cell";
            cell.dataset.spectatorNumber = String(number);
            cell.textContent = number === 0 ? "FREE" : String(number);
            grid.appendChild(cell);
          }
        }
        nextCard.appendChild(grid);
      }
       if (playerCard) {
        playerCard.replaceWith(nextCard);
      } else {
        boardsElement.appendChild(nextCard);
      }
      existingCards[index] = nextCard;
      playerCard = nextCard;
    } else {
      // Update a name only if its visible text actually changed.
      const nameElement = playerCard.querySelector(
        ".spectator-player-card-heading strong"
      ) || playerCard.querySelector(":scope > strong");
      if (nameElement && nameElement.textContent !== String(player.name || "Player")) {
        nameElement.textContent = player.name || "Player";
      }
    }
  });
   // Remove stale cards only if the participant count has changed.
  existingCards.slice(players.length).forEach(card => card.remove());
    // Update only the called/marked state; do not recreate player cards each second.
  boardsElement.querySelectorAll("[data-spectator-number]").forEach(cell => {
    const number = Number(cell.dataset.spectatorNumber);
    const isCalled = number === 0 || called.has(number);
    cell.classList.toggle("is-marked", isCalled);
    cell.classList.toggle("is-called", isCalled);
  });
   const numbersElement = document.getElementById("spectatorCalledNumbers");
  const spectatorGridKey = (match.drawnNumbers || []).join(",");
  if (numbersElement.dataset.callsKey !== spectatorGridKey) {
    numbersElement.dataset.callsKey = spectatorGridKey;
    numbersElement.innerHTML = "";
    // Render by B-I-N-G-O columns: B 1–15, I 16–30, N 31–45, G 46–60, O 61–75.
    for (let row = 0; row < 15; row++) {
      for (let column = 0; column < 5; column++) {
        const number = column * 15 + row + 1;
        const cell = document.createElement("div");
        cell.className = "spectator-called-number" + (called.has(number) ? " is-called" : "");
        cell.textContent = number;
        const newestCalledNumber = Number(
          (match.drawnNumbers || []).slice(-1)[0] ??
          (match.lastCalledNumber && typeof match.lastCalledNumber === "object"
            ? match.lastCalledNumber.number
            : match.lastCalledNumber)
        );
        if (called.has(number) && newestCalledNumber === number) {
          cell.classList.add("is-new-call");
          setTimeout(() => cell.classList.remove("is-new-call"), 4000);
        }
        numbersElement.appendChild(cell);
      }
    }
  }
   const winnerElement = document.getElementById("spectatorWinner");
  winnerElement.textContent = match.winner ? "WINNER: " + match.winner.name : "";
   if (status === "completed") {
    statusElement.textContent = "COMPLETED";
    // The bracket must fetch fresh match statuses when the viewer returns.
    bracketResponseCache = null;
    bracketResponseCacheAt = 0;
    bracketsRendered = false;
    if (match.winner && spectatorWinnerShownFor !== match.matchId) {
      spectatorWinnerShownFor = match.matchId;
      showWinnerPopup(match.winner, match.drawnNumbers || [], false);
      stopSpectatorRefresh();
    }
  }

}

// ===================================
// OPEN GAME ROOM
// ===================================

async function openGameRoom() {
  activeGameRoomType = "playBingo";
  if (gameRoomPoll) clearInterval(gameRoomPoll);

  homeTabPane.style.display = "none";
  Object.values(tabPanes).forEach(pane => { pane.hidden = true; });

  const room = document.getElementById("gameRoom");
  room.hidden = false;
  document.querySelector(".app").classList.add("game-active");

  await refreshGameRoom();
  gameRoomPoll = setInterval(refreshGameRoom, 2000);
}

async function refreshGameRoom() {
  if (adminGameRoomPreview) {
    renderAdminGameRoomPreview();
    return;
  }

  try {
    const response = await fetch(`${API_URL}/api/play-bingo/state`, {
      headers: { "X-Telegram-Init-Data": tg.initData }
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      throw new Error(result.error || "Unable to load Play Bingo state.");
    }
    if (!result.joined || !result.match) {
      throw new Error("You have not joined a Play Bingo match yet.");
    }

    const match = result.match;
    const playerId = String(tg?.initDataUnsafe?.user?.id || "");
    const player = match.players?.[playerId];
    if (!player) throw new Error("Your player record is missing from this match.");

    if (localMarkMatchId !== match.matchId) {
      localMarkMatchId = match.matchId;
      locallyMarkedNumbers = new Set();
    }

    const boardNumber = Number((player.boardNumbers || [])[0]);
    const board = player.boards?.[boardNumber] || player.boards?.[String(boardNumber)];
    const card = board?.rows ? {
      B: board.rows.map(row => Number(row[0])),
      I: board.rows.map(row => Number(row[1])),
      N: board.rows.map(row => Number(row[2])),
      G: board.rows.map(row => Number(row[3])),
      O: board.rows.map(row => Number(row[4]))
    } : null;
    const playerCard = card ? { boardNumber, card } : null;
    const calledNumbers = match.calledNumbers || [];
    const status = match.status === "inprogress" ? "in_progress" : match.status;

    document.getElementById("gameId").textContent = match.matchId || "—";
    document.getElementById("gamePlayers").textContent = String(Object.keys(match.players || {}).length);
    document.getElementById("callsCount").textContent = String(calledNumbers.length);
    document.getElementById("gameWatching").textContent = "0";

    const selectionScreen = document.getElementById("selectionScreen");
    const liveScreen = document.getElementById("liveGameScreen");
    selectionScreen.hidden = true;
    liveScreen.hidden = false;

    if (playerCard) {
      renderPlayerCard(playerCard, calledNumbers, [...locallyMarkedNumbers], status === "in_progress");
    }
    renderCalledNumbers(calledNumbers);
    renderRecentCalls(calledNumbers);

    const currentCall = Number(match.currentCall || calledNumbers.slice(-1)[0] || 0);
    const letter = currentCall >= 1 && currentCall <= 15 ? "B"
      : currentCall <= 30 && currentCall >= 16 ? "I"
      : currentCall <= 45 && currentCall >= 31 ? "N"
      : currentCall <= 60 && currentCall >= 46 ? "G"
      : currentCall <= 75 && currentCall >= 61 ? "O" : "";
    document.getElementById("latestCall").textContent =
      currentCall >= 1 && currentCall <= 75 ? letter + currentCall : "—";

    const countdown = document.getElementById("gameCountdown");
    const countdownLabel = document.getElementById("gameCountdownLabel");
    const bingoButton = document.getElementById("bingoBtn");

    if (status === "waiting") {
      countdown.textContent = "Waiting";
      countdownLabel.textContent = "Waiting for another player";
      bingoButton.disabled = true;
      bingoButton.textContent = "WAITING TO START";
    } else if (status === "countdown") {
      const remaining = formatSelectionTime(match.countdownEndsAt);
      countdown.textContent = remaining;
      countdownLabel.textContent = "Starts in " + remaining;
      bingoButton.disabled = true;
      bingoButton.textContent = "WAITING TO START";
    } else if (status === "in_progress") {
      countdown.textContent = "Started";
      countdownLabel.textContent = "Game in progress";
      bingoButton.disabled = false;
      bingoButton.textContent = "BINGO!";
    } else if (status === "completed") {
      countdown.textContent = "Finished";
      countdownLabel.textContent = "Match completed";
      bingoButton.disabled = true;
      bingoButton.textContent = "MATCH FINISHED";
      if (match.winner) {
        showWinnerPopup({
          name: match.winner.displayName || match.winner.name || "Winner",
          boardNumber: match.winner.boardNumber,
          card: match.winner.card
        }, calledNumbers, String(match.winner.telegramId || "") === playerId);
      }
      clearInterval(gameRoomPoll);
    } else {
      countdown.textContent = "Waiting";
      countdownLabel.textContent = "Match status: " + String(status || "unknown");
      bingoButton.disabled = true;
    }
  } catch (error) {
    console.error("Play Bingo refresh error:", error);
    const selectionScreen = document.getElementById("selectionScreen");
    const liveScreen = document.getElementById("liveGameScreen");
    if (selectionScreen && liveScreen) {
      selectionScreen.hidden = false;
      liveScreen.hidden = true;
      document.getElementById("selectionMessage").textContent =
        error.message || "Unable to load your match. Please refresh.";
      document.getElementById("selectionTimer").textContent = "WAITING";
    }
  }
}

async function openTournamentGameRoom() {
  activeGameRoomType = "tournament";
  if (gameRoomPoll) clearInterval(gameRoomPoll);

  homeTabPane.style.display = "none";
  Object.values(tabPanes).forEach(pane => { pane.hidden = true; });

  const room = document.getElementById("gameRoom");
  room.hidden = false;
  document.querySelector(".app").classList.add("game-active");

  await refreshTournamentGameRoom();
  gameRoomPoll = setInterval(refreshTournamentGameRoom, 2000);
}

async function refreshTournamentGameRoom() {
  if (adminGameRoomPreview) {
    renderAdminGameRoomPreview();
    return;
  }

  try {
    const response = await fetch(`${API_URL}/api/player/match`, {
      headers: { "X-Telegram-Init-Data": tg.initData }
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      throw new Error(result.error || "Unable to load your tournament match.");
    }
    if (!result.ready || !result.match) {
      throw new Error(result.message || "Your tournament match is being prepared.");
    }

    const match = result.match;
    const selection = result.selection;
    const playerId = String(tg?.initDataUnsafe?.user?.id || "");
    const playerCard = result.card && result.card.card ? result.card : null;
    const calledNumbers = Array.isArray(match.drawnNumbers) ? match.drawnNumbers : [];
    const status = String(match.status || "scheduled").toLowerCase();

    if (localMarkMatchId !== match.matchId) {
      localMarkMatchId = match.matchId;
      locallyMarkedNumbers = new Set((playerCard?.markedNumbers || []).map(Number));
    } else if (playerCard?.markedNumbers) {
      locallyMarkedNumbers = new Set(playerCard.markedNumbers.map(Number));
    }

    document.getElementById("gameId").textContent =
      match.matchNumber ? "#" + match.matchNumber : (match.matchId || "—");
    document.getElementById("gamePlayers").textContent = String(match.playerCount || 0);
    document.getElementById("callsCount").textContent = String(calledNumbers.length);
    document.getElementById("gameWatching").textContent = "0";

    const selectionScreen = document.getElementById("selectionScreen");
    const liveScreen = document.getElementById("liveGameScreen");
    const hasPlayerCard = Boolean(playerCard);
    selectionScreen.hidden = hasPlayerCard;
    liveScreen.hidden = !hasPlayerCard;

    if (!hasPlayerCard) {
      renderBoardChoices(selection, match, null);
      const joinButton = document.getElementById("joinSelectedBoard");
      const selectionMessage = document.getElementById("selectionMessage");
      if (status !== "board_selection") {
        joinButton.disabled = true;
        selectionMessage.textContent = status === "scheduled"
          ? "Your tournament match is scheduled. Board selection will open when the match is ready."
          : "Board selection is not open for this match.";
      }
      const target = status === "board_selection" ? match.selectionEndsAt : match.scheduledAt;
      document.getElementById("selectionTimer").textContent =
        target ? formatSelectionTime(target) : "WAITING";
    } else {
      renderPlayerCard(playerCard, calledNumbers, [...locallyMarkedNumbers], status === "in_progress");
    }

    renderCalledNumbers(calledNumbers);
    renderRecentCalls(calledNumbers);

    const lastCall = match.lastCalledNumber && typeof match.lastCalledNumber === "object"
      ? match.lastCalledNumber.number
      : match.lastCalledNumber;
    const currentCall = Number(lastCall || calledNumbers.slice(-1)[0] || 0);
    const letter = currentCall >= 1 && currentCall <= 15 ? "B"
      : currentCall <= 30 && currentCall >= 16 ? "I"
      : currentCall <= 45 && currentCall >= 31 ? "N"
      : currentCall <= 60 && currentCall >= 46 ? "G"
      : currentCall <= 75 && currentCall >= 61 ? "O" : "";
    document.getElementById("latestCall").textContent =
      currentCall >= 1 && currentCall <= 75 ? letter + currentCall : "—";

    const countdown = document.getElementById("gameCountdown");
    const countdownLabel = document.getElementById("gameCountdownLabel");
    const bingoButton = document.getElementById("bingoBtn");

    if (status === "scheduled") {
      const remaining = formatSelectionTime(match.scheduledAt);
      countdown.textContent = remaining;
      countdownLabel.textContent = "Match scheduled";
      bingoButton.disabled = true;
      bingoButton.textContent = "WAITING TO START";
    } else if (status === "board_selection") {
      const remaining = formatSelectionTime(match.selectionEndsAt);
      countdown.textContent = remaining;
      countdownLabel.textContent = "Boards lock in " + remaining;
      bingoButton.disabled = true;
      bingoButton.textContent = "WAITING TO START";
    } else if (status === "in_progress") {
      countdown.textContent = "LIVE";
      countdownLabel.textContent = "Game in progress";
      bingoButton.disabled = false;
      bingoButton.textContent = "BINGO!";
    } else if (status === "completed") {
      countdown.textContent = "Finished";
      countdownLabel.textContent = "Match completed";
      bingoButton.disabled = true;
      bingoButton.textContent = "MATCH FINISHED";
      if (match.winner) {
        showWinnerPopup({
          name: match.winner.displayName || "Winner",
          boardNumber: match.winner.boardNumber,
          card: match.winner.card
        }, calledNumbers, match.winner.isYou === true ||
          String(match.winner.telegramId || "") === playerId);
      }
      clearInterval(gameRoomPoll);
    } else {
      countdown.textContent = "Waiting";
      countdownLabel.textContent = "Match status: " + status;
      bingoButton.disabled = true;
      bingoButton.textContent = "WAITING TO START";
    }
  } catch (error) {
    console.error("Tournament game room refresh error:", error);
    const selectionScreen = document.getElementById("selectionScreen");
    const liveScreen = document.getElementById("liveGameScreen");
    if (selectionScreen && liveScreen) {
      selectionScreen.hidden = false;
      liveScreen.hidden = true;
      document.getElementById("selectionMessage").textContent =
        error.message || "Unable to load your tournament match. Please refresh.";
      document.getElementById("selectionTimer").textContent = "WAITING";
    }
  }
}
// ===================================
// BOARD SELECTION
// ===================================

function renderBoardChoices(selection, match, playerCard) {
  const container = document.getElementById("boardChoices");
  if (!selection || !Array.isArray(selection.availableBoards)) return;

  const serverSelectedNumber = Number(selection.selectedBoardNumber) || null;
  const matchId = match && match.matchId;
  if (pendingBoardMatchId !== matchId) {
    pendingBoardMatchId = matchId;
    pendingBoardNumber = serverSelectedNumber;
  } else if (!pendingBoardNumber && serverSelectedNumber) {
    pendingBoardNumber = serverSelectedNumber;
  }

  const selectedNumber = Number(pendingBoardNumber) || null;
  const displayMatchNumber = match && (match.matchNumber || match.groupNumber);
  document.getElementById("selectionMatchId").textContent =
    displayMatchNumber ? "#" + String(displayMatchNumber) : "—";
  document.getElementById("selectionBoardNumber").textContent =
    selectedNumber ? "#" + selectedNumber : "—";
  document.getElementById("selectionAvailableCount").textContent =
    selection.availableBoards.filter(board => board.available).length;

  container.innerHTML = "";
  selection.availableBoards.forEach(board => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "board-choice";
    button.textContent = board.boardNumber;

    if (!board.available && Number(board.boardNumber) !== selectedNumber) {
      button.classList.add("unavailable");
      button.disabled = true;
      button.setAttribute("aria-label", "Board " + board.boardNumber + " unavailable");
    }
    if (selectedNumber === Number(board.boardNumber)) {
      button.classList.add("selected");
      button.setAttribute("aria-pressed", "true");
    } else {
      button.setAttribute("aria-pressed", "false");
    }

    button.addEventListener("click", () => {
      if (!board.available || button.disabled) return;
      pendingBoardNumber = Number(board.boardNumber);
      document.getElementById("selectionBoardNumber").textContent = "#" + pendingBoardNumber;
      document.getElementById("selectionMessage").textContent =
        "Board #" + pendingBoardNumber + " previewed. Tap JOIN NOW to confirm.";
      container.querySelectorAll(".board-choice").forEach(choice => {
        const active = Number(choice.textContent) === pendingBoardNumber;
        choice.classList.toggle("selected", active);
        choice.setAttribute("aria-pressed", active ? "true" : "false");
      });
      loadSelectionBoardPreview(pendingBoardNumber);
      const joinButton = document.getElementById("joinSelectedBoard");
      joinButton.disabled = false;
      joinButton.dataset.selectedBoard = String(pendingBoardNumber);
    });
    container.appendChild(button);
  });

  if (selectedNumber) loadSelectionBoardPreview(selectedNumber);
  else renderSelectionBoardPreview(null);
  const joinButton = document.getElementById("joinSelectedBoard");
  joinButton.disabled = !selectedNumber;
  joinButton.dataset.selectedBoard = selectedNumber ? String(selectedNumber) : "";
  document.getElementById("selectionMessage").textContent = selectedNumber
    ? "Board #" + selectedNumber + " previewed. Tap JOIN NOW to confirm."
    : "Choose an available board to preview it. JOIN NOW confirms your choice.";
}

// Keep board previews cached and update the existing preview in place.
// This prevents the preview from flashing "Loading" on every game-room poll.
const selectionBoardPreviewCache = new Map();
const selectionBoardPreviewRequests = new Map();
let renderedSelectionPreviewBoardNumber = null;
let selectionPreviewRequest = 0;

async function loadSelectionBoardPreview(boardNumber) {
  const number = Number(boardNumber);
  const preview = document.getElementById("selectionBoardPreview");
  if (!preview || !number) return;
  if (renderedSelectionPreviewBoardNumber === number) return;

  if (selectionBoardPreviewCache.has(number)) {
    renderSelectionBoardPreview(selectionBoardPreviewCache.get(number), number);
    return;
  }
  if (selectionBoardPreviewRequests.has(number)) return;

  const previewRequest = ++selectionPreviewRequest;
  const request = (async () => {
    try {
      const response = await fetch(API_URL + "/api/player/board/" + encodeURIComponent(number), {
        headers: tg?.initData ? { "X-Telegram-Init-Data": tg.initData } : {}
      });
      const data = await response.json();
      if (!response.ok || !data.success || !data.board) {
        throw new Error(data.error || "Unable to load this board preview.");
      }
      selectionBoardPreviewCache.set(number, data.board);
      if (previewRequest === selectionPreviewRequest && Number(pendingBoardNumber) === number) {
        renderSelectionBoardPreview(data.board, number);
      }
    } catch (error) {
      console.error("Board preview error:", error);
      if (previewRequest === selectionPreviewRequest && Number(pendingBoardNumber) === number) {
        document.getElementById("selectionMessage").textContent =
          "Could not load board #" + number + ". Please tap it again.";
      }
    } finally {
      selectionBoardPreviewRequests.delete(number);
    }
  })();
  selectionBoardPreviewRequests.set(number, request);
}

function renderSelectionBoardPreview(card, boardNumber = null) {
  const preview = document.getElementById("selectionBoardPreview");
  if (!preview || !card || !Array.isArray(card.rows) || card.rows.length !== 5) return;

  const fragment = document.createDocumentFragment();
  card.rows.forEach((row, rowIndex) => {
    row.forEach((value, colIndex) => {
      const isFree = rowIndex === 2 && colIndex === 2;
      const cell = document.createElement("span");
      cell.className = "selection-preview-cell" + (isFree ? " free" : "");
      cell.textContent = isFree ? "★" : String(value);
      fragment.appendChild(cell);
    });
  });
  preview.replaceChildren(fragment);
  renderedSelectionPreviewBoardNumber = Number(boardNumber) || null;
}

async function confirmSelectedBoard() {
  const button = document.getElementById("joinSelectedBoard");
  const selectedNumber = Number(button.dataset.selectedBoard);
  if (!selectedNumber) return;

  button.disabled = true;
  button.textContent = "Joining...";
  try {
    const response = await fetch(`${API_URL}/api/play-bingo/join`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Init-Data": tg.initData
      },
      body: JSON.stringify({ boardNumbers: [selectedNumber] })
    });
    const result = await response.json();
    if (!response.ok || !result.success || !result.match) {
      throw new Error(result.error || "The server could not join your cartela.");
    }

    confirmedBoardNumber = selectedNumber;
    pendingBoardNumber = selectedNumber;
    returningToBoardSelection = false;
    button.textContent = "Board Confirmed ✓";
    document.getElementById("selectionMessage").textContent =
      "Board #" + selectedNumber + " confirmed. Entering the game room...";
    await openGameRoom();
  } catch (error) {
    document.getElementById("selectionMessage").textContent = error.message;
    button.disabled = false;
    button.textContent = "Join Now";
  }
}

async function confirmTournamentSelectedBoard() {
  const button = document.getElementById("joinSelectedBoard");
  const selectedNumber = Number(button.dataset.selectedBoard);
  if (!selectedNumber || !tg || !tg.initData) return;

  button.disabled = true;
  button.textContent = "Selecting...";
  try {
    const response = await fetch(`${API_URL}/api/player/select-board`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Init-Data": tg.initData
      },
      body: JSON.stringify({ boardNumber: selectedNumber })
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      throw new Error(result.error || "The server could not select this board.");
    }

    confirmedBoardNumber = selectedNumber;
    pendingBoardNumber = selectedNumber;
    returningToBoardSelection = false;
    button.textContent = "Board Confirmed ✓";
    document.getElementById("selectionMessage").textContent =
      "Board #" + selectedNumber + " confirmed. Opening your tournament room...";
    await refreshTournamentGameRoom();
  } catch (error) {
    document.getElementById("selectionMessage").textContent = error.message;
    button.disabled = false;
    button.textContent = "Join Now";
  }
}
function formatSelectionTime(endsAt) {
  const remaining = Math.max(0, Number(endsAt || 0) - Date.now());
  const seconds = Math.ceil(remaining / 1000);
  return String(Math.floor(seconds / 60)).padStart(2, "0") + ":" +
    String(seconds % 60).padStart(2, "0");
}

// ===================================
// SHARED SELECTION COUNTDOWN
// ===================================

function updateSelectionCountdown(endsAt) {
  const timer = document.getElementById("selectionTimer");

  if (!endsAt) {
    timer.textContent = "00:00";
    return;
  }

  const remaining = Math.max(0, Number(endsAt) - Date.now());

  const seconds = Math.ceil(remaining / 1000);
  const minutesText = String(Math.floor(seconds / 60)).padStart(2, "0");
  const secondsText = String(seconds % 60).padStart(2, "0");

  timer.textContent = `${minutesText}:${secondsText}`;

  if (remaining <= 0) {
    document.getElementById("selectionMessage").textContent =
      "Selection closed. Starting your match...";
  }
}

// ===================================
// RENDER PERMANENT PLAYER CARD
// ===================================

function renderPlayerCard(playerCard, drawnNumbers, markedNumbers, canMark) {
  const grid = document.getElementById("playerCardGrid");
  const card = playerCard.card;
  if (!card) return;

  document.getElementById("playerBoardNumber").textContent = playerCard.boardNumber;

  const manuallyMarked = locallyMarkedNumbers;
  const cardKey = String(localMarkMatchId || "") + ":" + String(playerCard.boardNumber) + ":" + JSON.stringify(card);
  if (grid.dataset.cardKey === cardKey) {
    grid.querySelectorAll(".player-cell[data-number]").forEach(cell => {
      cell.disabled = !canMark;
    });
    return;
  }
  grid.dataset.cardKey = cardKey;
  grid.innerHTML = "";

  // The real player's card reflects only the numbers they manually marked.
  for (let row = 0; row < 5; row++) {
    ["B", "I", "N", "G", "O"].forEach(letter => {
      const number = Number(card[letter]?.[row] ?? 0);
      const cell = document.createElement("button");
      cell.type = "button";
      cell.className = "player-cell";
      if (number === 0) {
        cell.textContent = "★";
        cell.classList.add("free", "marked");
        cell.disabled = true;
      } else {
        cell.textContent = number;
        cell.dataset.number = String(number);
        cell.dataset.marked = manuallyMarked.has(number) ? "true" : "false";
        if (manuallyMarked.has(number)) cell.classList.add("marked");
        cell.disabled = !canMark;
        cell.setAttribute("aria-pressed", manuallyMarked.has(number) ? "true" : "false");
      }
      grid.appendChild(cell);
    });
  }
}

// ===================================
// RENDER CALLED NUMBERS
// ===================================


 
// Manual marks are local-only. No Firebase write or server request is made.
document.getElementById("playerCardGrid").addEventListener("click", event => {
  const cell = event.target.closest(".player-cell[data-number]");
  if (!cell || cell.disabled) return;
  const number = Number(cell.dataset.number);
  if (locallyMarkedNumbers.has(number)) {
    locallyMarkedNumbers.delete(number);
  } else {
    locallyMarkedNumbers.add(number);
  }
  const isMarked = locallyMarkedNumbers.has(number);
  cell.dataset.marked = isMarked ? "true" : "false";
  cell.classList.toggle("marked", isMarked);
  cell.setAttribute("aria-pressed", isMarked ? "true" : "false");
});

// ===================================
// GAME ROOM CONTROLS
// ===================================

async function claimBingo() {
  const button = document.getElementById("bingoBtn");
  if (adminGameRoomPreview) {
    button.disabled = true;
    button.textContent = "PREVIEW ONLY";
    return;
  }
  if (!tg || !tg.initData || button.disabled) return;

  button.disabled = true;
  button.textContent = "VERIFYING BINGO...";
  try {
    const stateResponse = await fetch(`${API_URL}/api/play-bingo/state`, {
      headers: { "X-Telegram-Init-Data": tg.initData }
    });
    const state = await stateResponse.json();
    if (!stateResponse.ok || !state.joined || !state.match) {
      throw new Error(state.error || "Your Play Bingo match could not be loaded.");
    }
    const playerId = String(tg?.initDataUnsafe?.user?.id || "");
    const player = state.match.players?.[playerId];
    if (!player) throw new Error("Your player record is missing.");
    const markedNumbers = {};
    (player.boardNumbers || []).forEach(number => {
      const board = player.boards?.[number] || player.boards?.[String(number)];
      (board?.rows || []).forEach((row, rowIndex) => {
        row.forEach((value, colIndex) => {
          if (locallyMarkedNumbers.has(Number(value))) {
            markedNumbers[number + ":" + rowIndex + ":" + colIndex] = true;
          }
        });
      });
    });

    const response = await fetch(`${API_URL}/api/play-bingo/claim`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Init-Data": tg.initData
      },
      body: JSON.stringify({ markedNumbers })
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      throw new Error(result.error || "BINGO could not be confirmed.");
    }
    button.textContent = "BINGO CONFIRMED ✓";
    await refreshGameRoom();
  } catch (error) {
    alert(error.message);
    button.disabled = false;
    button.textContent = "BINGO!";
  }
}

async function claimTournamentBingo() {
  const button = document.getElementById("bingoBtn");
  if (adminGameRoomPreview) {
    button.disabled = true;
    button.textContent = "PREVIEW ONLY";
    return;
  }
  if (!tg || !tg.initData || button.disabled) return;

  button.disabled = true;
  button.textContent = "VERIFYING BINGO...";
  try {
    const response = await fetch(`${API_URL}/api/player/claim-bingo`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Init-Data": tg.initData
      },
      body: JSON.stringify({})
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      throw new Error(result.error || "BINGO could not be confirmed.");
    }
    button.textContent = "BINGO CONFIRMED ✓";
    await refreshTournamentGameRoom();
  } catch (error) {
    alert(error.message);
    button.disabled = false;
    button.textContent = "BINGO!";
  }
}
async function leaveGameRoom() {
  if (adminGameRoomPreview) {
    adminGameRoomPreview = false;
    const room = document.getElementById("gameRoom");
    room.hidden = true;
    document.querySelector(".app").classList.remove("game-active", "admin-game-room-preview");
    history.replaceState({}, document.title, window.location.pathname);
    showTab("home");
    return;
  }

  if (!tg || !tg.initData) return;
  try {
    const response = await fetch(`${API_URL}/api/play-bingo/leave`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Telegram-Init-Data": tg.initData
      },
      body: JSON.stringify({})
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      throw new Error(result.error || "Unable to leave this match.");
    }
    clearInterval(gameRoomPoll);
    gameRoomPoll = null;
    confirmedBoardNumber = null;
    pendingBoardNumber = null;
    locallyMarkedNumbers = new Set();
    localMarkMatchId = null;
    document.getElementById("gameRoom").hidden = true;
    document.querySelector(".app").classList.remove("game-active");
    showTab("home");
  } catch (error) {
    alert(error.message);
  }
}

async function leaveTournamentGameRoom() {
  if (gameRoomPoll) clearInterval(gameRoomPoll);
  gameRoomPoll = null;
  document.getElementById("gameRoom").hidden = true;
  document.querySelector(".app").classList.remove("game-active");
  showTab(gameReturnTab || "brackets");
}
document.getElementById("refreshBoardSelection")
  .addEventListener("click", () => activeGameRoomType === "tournament"
    ? refreshTournamentGameRoom() : refreshGameRoom());

document.getElementById("joinSelectedBoard")
  .addEventListener("click", () => activeGameRoomType === "tournament"
    ? confirmTournamentSelectedBoard() : confirmSelectedBoard());

document.getElementById("bingoBtn")
  .addEventListener("click", () => activeGameRoomType === "tournament"
    ? claimTournamentBingo() : claimBingo());

document.getElementById("refreshGameBtn")
  .addEventListener("click", () => activeGameRoomType === "tournament"
    ? refreshTournamentGameRoom() : refreshGameRoom());

document.getElementById("leaveGameBtn")
  .addEventListener("click", () => activeGameRoomType === "tournament"
    ? leaveTournamentGameRoom() : leaveGameRoom());

function renderCalledNumbers(drawnNumbers) {
  const board = document.getElementById("calledNumbersBoard");
  const callsKey = (drawnNumbers || []).join(",");
  if (board.dataset.callsKey === callsKey) return;
  board.dataset.callsKey = callsKey;
  const called = new Set((drawnNumbers || []).map(Number));
  board.innerHTML = "";

  // 15 rows x 5 columns: B=1–15, I=16–30, N=31–45, G=46–60, O=61–75.
  for (let row = 0; row < 15; row++) {
    for (let column = 0; column < 5; column++) {
      const number = column * 15 + row + 1;
      const cell = document.createElement("div");
      cell.className = "called-number";
      if (called.has(number)) cell.classList.add("called");
      cell.textContent = number;
      const newestCalledNumber = Number((drawnNumbers || []).slice(-1)[0]);
      if (called.has(number) && newestCalledNumber === number) {
        cell.classList.add("is-new-call");
        setTimeout(() => cell.classList.remove("is-new-call"), 4000);
      }
      board.appendChild(cell);
    }
  }
}

function renderRecentCalls(drawnNumbers) {
  const container = document.getElementById("recentCalls");
  if (!container) return;
  const callsKey = (drawnNumbers || []).join(",");
  if (container.dataset.callsKey === callsKey) return;
  container.dataset.callsKey = callsKey;
  const recent = (drawnNumbers || []).slice(-5).reverse();
  container.innerHTML = recent.map(number => {
    const value = Number(number);
    const letter = value <= 15 ? "B" : value <= 30 ? "I" : value <= 45 ? "N" : value <= 60 ? "G" : "O";
    return `<span class="recent-call recent-${letter.toLowerCase()}">${letter}${value}</span>`;
  }).join("");
}


// Live daily registration countdown — Addis Ababa time (UTC+3).
let lastRegistrationTargetDate = null;
function updateRegistrationCountdown() {
  const timeElement = document.getElementById("registrationCountdownTime");
  if (!timeElement) return;
  const now = new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Africa/Addis_Ababa", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const values = {};
  parts.forEach(part => { if (part.type !== "literal") values[part.type] = Number(part.value); });
  const todayStartUtc = Date.UTC(values.year, values.month - 1, values.day);
  const minutesToday = values.hour * 60 + values.minute;
  const todayClose = todayStartUtc + (16 * 60 + 20 - 180) * 60000;
  const nextOpen = todayStartUtc + (16 * 60 + 30 - 180) * 60000;
  const tomorrowClose = todayStartUtc + (24 * 60 + 16 * 60 + 20 - 180) * 60000;
  let targetTime;
  let noticeText;
  if (minutesToday < 16 * 60 + 20) {
    targetTime = todayClose; noticeText = "ምዝገባ ከቀኑ 10:20 ሰዓት ይዘጋል።";
  } else if (minutesToday < 16 * 60 + 30) {
    targetTime = nextOpen; noticeText = "NEXT TOURNAMENT REGISTRATION OPENS IN";
  } else {
    targetTime = tomorrowClose; noticeText = "ምዝገባ ከቀኑ 10:20 ሰዓት ይዘጋል።";
  }
  const notice = document.querySelector(".tournament-card .notice");
  if (notice) notice.textContent = noticeText;
  if (minutesToday >= 16 * 60 + 20 && minutesToday < 16 * 60 + 30) {
    registerButton.disabled = true;
    registerButton.classList.remove("registered");
    registerButton.textContent = "PREPARING NEXT TOURNAMENT";
  }
  const targetDate = minutesToday >= 16 * 60 + 30
    ? new Date(todayStartUtc + 86400000).toISOString().slice(0, 10)
    : `${values.year}-${String(values.month).padStart(2, "0")}-${String(values.day).padStart(2, "0")}`;
  if (lastRegistrationTargetDate && targetDate !== lastRegistrationTargetDate) loadTournament();
  lastRegistrationTargetDate = targetDate;
  const remainingSeconds = Math.max(0, Math.floor((targetTime - now.getTime()) / 1000));
  const hours = String(Math.floor(remainingSeconds / 3600)).padStart(2, "0");
  const minutes = String(Math.floor((remainingSeconds % 3600) / 60)).padStart(2, "0");
  const seconds = String(remainingSeconds % 60).padStart(2, "0");
  timeElement.textContent = `${hours}:${minutes}:${seconds}`;
}
updateRegistrationCountdown();
setInterval(updateRegistrationCountdown, 1000);
// Uses the real player Game Room markup and CSS with local sample data only.
function renderAdminGameRoomPreview() {
  const room = document.getElementById("gameRoom");
  const selectionScreen = document.getElementById("selectionScreen");
  const liveScreen = document.getElementById("liveGameScreen");
  if (!room || !selectionScreen || !liveScreen) return;

  homeTabPane.style.display = "none";
  Object.values(tabPanes).forEach(pane => { pane.hidden = true; });
  room.hidden = false;
  document.querySelector(".app").classList.add("game-active", "admin-game-room-preview");
  selectionScreen.hidden = true;
  liveScreen.hidden = false;

  const calls = [7, 18, 33, 49, 62, 12, 27, 44, 58];
  const sampleCard = {
    B: [3, 7, 11, 12, 14],
    I: [17, 18, 22, 26, 29],
    N: [31, 34, 0, 39, 43],
    G: [47, 49, 52, 56, 60],
    O: [62, 65, 68, 71, 74]
  };

  localMarkMatchId = "ADMIN-PREVIEW";
  locallyMarkedNumbers = new Set();
  renderPlayerCard({ boardNumber: 42, card: sampleCard }, calls, [], true);
  renderCalledNumbers(calls);
  renderRecentCalls(calls);

  document.getElementById("gameId").textContent = "#08";
  document.getElementById("gamePlayers").textContent = "24";
  document.getElementById("gameCountdown").textContent = "LIVE";
  document.getElementById("callsCount").textContent = String(calls.length);
  document.getElementById("gameWatching").textContent = "6";
  document.getElementById("gameCountdownLabel").textContent = "LIVE MATCH";
  document.getElementById("latestCall").textContent = "G58";
  document.getElementById("bingoBtn").disabled = true;
  document.getElementById("bingoBtn").textContent = "PREVIEW ONLY";
}

async function startAdminGameRoomPreview() {
  const params = new URLSearchParams(window.location.search);
  const token = params.get("adminPreview");
  if (!token) return;

  try {
    const response = await fetch(API_URL + "/api/admin/game-room-preview/" + encodeURIComponent(token), {
      cache: "no-store"
    });
    const result = await response.json();
    if (!response.ok || !result.success) {
      throw new Error(result.error || "Preview link is invalid or expired.");
    }

    adminGameRoomPreview = true;
    history.replaceState({}, document.title, window.location.pathname);
    renderAdminGameRoomPreview();
  } catch (error) {
    console.error("Admin Game Room preview could not start:", error);
    alert(error.message);
  }
}

// Restore the last screen for this browser tab after a refresh.
function restoreAppViewState() {
  if (new URLSearchParams(window.location.search).has("adminPreview")) return;

  let savedState = null;
  try {
    savedState = JSON.parse(sessionStorage.getItem(APP_VIEW_STATE_KEY) || "null");
  } catch (error) {
    console.warn("Saved app view state could not be read:", error);
  }

  const validTabs = ["home", "matches", "brackets", "history", "info", "profile"];
  const tab = validTabs.includes(savedState?.tab) ? savedState.tab : "home";
  selectedTournamentMode = savedState?.mode === "weekly" ? "weekly" : "daily";

  tournamentModeButtons.forEach(button => {
    const active = button.dataset.tournamentMode === selectedTournamentMode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-pressed", active ? "true" : "false");
  });

  // Always begin at the top; do not inherit a browser-restored mid-page offset.
  window.scrollTo(0, 0);

  if (tab === "matches" && savedState?.spectatorMatchId) {
    openSpectatorMatch(String(savedState.spectatorMatchId));
  } else {
    showTab(tab);
  }
}

restoreAppViewState();
startAdminGameRoomPreview();
