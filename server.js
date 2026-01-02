import "dotenv/config";
import express from "express";
import fetch from "node-fetch";

const app = express();

/* ================== CONFIG ================== */
function requiredEnv(name) {
  const v = process.env[name];
  if (!v) throw new Error("Missing required env var: " + name);
  return v;
}

const PORT = Number(process.env.PORT || 8787);

const RIOT_API_KEY = requiredEnv("RIOT_API_KEY");
const RIOT_GAME_NAME = requiredEnv("RIOT_GAME_NAME");
const RIOT_TAG_LINE = requiredEnv("RIOT_TAG_LINE");

const RIOT_PLATFORM_ROUTING = requiredEnv("RIOT_PLATFORM_ROUTING"); // e.g. euw1
const RIOT_REGIONAL_ROUTING = requiredEnv("RIOT_REGIONAL_ROUTING"); // e.g. europe

const RIOT_RANK_QUEUE = process.env.RIOT_RANK_QUEUE || "RANKED_SOLO_5x5";
const POLL_SECONDS = Number(process.env.POLL_SECONDS || 240);

const HISTORY_COUNT = Number(process.env.HISTORY_COUNT || 10);
const MATCH_FETCH_COUNT = Number(process.env.MATCH_FETCH_COUNT || 20); // pobieramy trochę więcej, żeby sesja była sensowna

// Session reset mode: "gap" (przerwa) lub "day" (reset o północy Warsaw)
const SESSION_MODE = String(process.env.SESSION_MODE || "gap").toLowerCase(); // gap | day
const SESSION_GAP_MINUTES = Number(process.env.SESSION_GAP_MINUTES || 60);

// minimalne opóźnienie między requestami match detail (chroni przed 429 burst)
const MATCH_DETAIL_DELAY_MS = Number(process.env.MATCH_DETAIL_DELAY_MS || 90);

// Jak często frontend odpyta /widget.json
const UI_POLL_MS = Number(process.env.UI_POLL_MS || 30000);

// Slajdy: czas na slajd
const SLIDE_MS = Number(process.env.SLIDE_MS || 9500);

/* ================== HTTP ================== */
function riotHeaders() {
  return { "X-Riot-Token": RIOT_API_KEY };
}

async function httpGetJson(url, headers = {}) {
  const r = await fetch(url, { headers });
  const text = await r.text().catch(() => "");
  if (!r.ok) throw new Error("HTTP " + r.status + " for " + url + ": " + text.slice(0, 260));
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    throw new Error("Invalid JSON from " + url + ": " + text.slice(0, 260));
  }
}

async function riotGet(url) {
  return httpGetJson(url, riotHeaders());
}

function isRateLimitError(err) {
  return typeof err?.message === "string" && err.message.indexOf("HTTP 429") >= 0;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/* ================== DDragon ================== */
let DDRAGON_VERSION = "15.24.1";
let lastDdragonCheck = 0;

async function ensureDdragonVersion() {
  const now = Date.now();
  if (now - lastDdragonCheck < 12 * 60 * 60 * 1000) return;
  lastDdragonCheck = now;
  try {
    const versions = await httpGetJson("https://ddragon.leagueoflegends.com/api/versions.json");
    if (Array.isArray(versions) && versions[0]) DDRAGON_VERSION = versions[0];
  } catch {
    // jeśli nie uda się pobrać, zostaje ostatnia znana
  }
}

function champIconUrl(championName) {
  return (
    "https://ddragon.leagueoflegends.com/cdn/" +
    encodeURIComponent(DDRAGON_VERSION) +
    "/img/champion/" +
    encodeURIComponent(championName) +
    ".png"
  );
}

/* ================== RIOT API ================== */
async function getAccountByRiotId() {
  const url =
    "https://" +
    RIOT_REGIONAL_ROUTING +
    ".api.riotgames.com/riot/account/v1/accounts/by-riot-id/" +
    encodeURIComponent(RIOT_GAME_NAME) +
    "/" +
    encodeURIComponent(RIOT_TAG_LINE);
  return riotGet(url);
}

async function getLeagueEntriesByPuuid(puuid) {
  const url =
    "https://" +
    RIOT_PLATFORM_ROUTING +
    ".api.riotgames.com/lol/league/v4/entries/by-puuid/" +
    encodeURIComponent(puuid);
  return riotGet(url);
}

async function getMatchIdsByPuuid(puuid, count) {
  const url =
    "https://" +
    RIOT_REGIONAL_ROUTING +
    ".api.riotgames.com/lol/match/v5/matches/by-puuid/" +
    encodeURIComponent(puuid) +
    "/ids?start=0&count=" +
    Number(count || 20);
  return riotGet(url);
}

async function getMatch(matchId) {
  const url =
    "https://" +
    RIOT_REGIONAL_ROUTING +
    ".api.riotgames.com/lol/match/v5/matches/" +
    encodeURIComponent(matchId);
  return riotGet(url);
}

/* ================== HELPERS ================== */
function platformToRegionShort(platform) {
  const p = String(platform || "").toLowerCase();
  if (p === "euw1") return "EUW";
  if (p === "eun1") return "EUNE";
  if (p === "na1") return "NA";
  if (p === "kr") return "KR";
  return String(platform || "").toUpperCase();
}

function pickRank(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const e = list.find((x) => x && x.queueType === RIOT_RANK_QUEUE);
  if (!e) return { queue: RIOT_RANK_QUEUE, tier: "UNRANKED", rank: "", lp: 0, wins: 0, losses: 0 };
  return {
    queue: RIOT_RANK_QUEUE,
    tier: e.tier,
    rank: e.rank,
    lp: e.leaguePoints,
    wins: e.wins,
    losses: e.losses,
  };
}

function pctInt(w, g) {
  if (!g) return 0;
  return Math.round((w / g) * 100);
}

function extractParticipant(match, puuid) {
  const info = match && match.info ? match.info : null;
  const participants = info && Array.isArray(info.participants) ? info.participants : [];
  const p = participants.find((x) => x && x.puuid === puuid);
  if (!p) return null;

  const gameStart = typeof info.gameStartTimestamp === "number" ? info.gameStartTimestamp : null;
  const gameEnd = typeof info.gameEndTimestamp === "number" ? info.gameEndTimestamp : null;

  return {
    championName: p.championName,
    win: !!p.win,
    kills: p.kills ?? 0,
    deaths: p.deaths ?? 0,
    assists: p.assists ?? 0,
    gameStart: gameStart,
    gameEnd: gameEnd,
  };
}

/* ================== SESSION LOGIC ================== */
function warsawMidnightMs(now = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Warsaw",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(now);
  const y = Number(parts.find((p) => p.type === "year")?.value);
  const m = Number(parts.find((p) => p.type === "month")?.value);
  const d = Number(parts.find((p) => p.type === "day")?.value);

  const utcMid = Date.UTC(y, m - 1, d, 0, 0, 0);

  const hourFmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Warsaw",
    hour: "2-digit",
    hour12: false,
  });
  const hourInWarsaw = Number(hourFmt.format(new Date(utcMid)));

  return utcMid - hourInWarsaw * 60 * 60 * 1000;
}

function aggregateSession(items) {
  let wins = 0,
    losses = 0,
    k = 0,
    d = 0,
    a = 0;

  for (const m of items) {
    if (!m) continue;
    if (m.win) wins++;
    else losses++;
    k += m.kills ?? 0;
    d += m.deaths ?? 0;
    a += m.assists ?? 0;
  }

  const kda = ((k + a) / Math.max(1, d)).toFixed(1);
  return { wins, losses, games: wins + losses, kda, kills: k, deaths: d, assists: a };
}

function computeSessionDay(matchParts) {
  const midnight = warsawMidnightMs(new Date());
  const items = matchParts
    .filter((x) => x && typeof x.gameStart === "number" && x.gameStart >= midnight)
    .sort((a, b) => (b.gameStart ?? 0) - (a.gameStart ?? 0));
  return aggregateSession(items);
}

function computeSessionGap(matchParts) {
  const gapMs = SESSION_GAP_MINUTES * 60 * 1000;

  const items = matchParts
    .filter((x) => x && typeof x.gameStart === "number")
    .map((x) => {
      const end = typeof x.gameEnd === "number" ? x.gameEnd : x.gameStart;
      return { ...x, _end: end };
    })
    .sort((a, b) => (b.gameStart ?? 0) - (a.gameStart ?? 0));

  if (!items.length) return aggregateSession([]);

  let cutoff = items.length;

  for (let i = 0; i < items.length - 1; i++) {
    const newer = items[i];
    const older = items[i + 1];
    const gap = (newer.gameStart ?? 0) - (older._end ?? 0);
    if (gap > gapMs) {
      cutoff = i + 1;
      break;
    }
  }

  return aggregateSession(items.slice(0, cutoff));
}

/* ================== RANK BADGES (your hosted icons) ================== */
function badgeForTier(tier) {
  const t = String(tier || "").toUpperCase();
  if (t === "EMERALD") return "https://i.ibb.co/rfMcq5Qq/6.png";
  if (t === "DIAMOND") return "https://i.ibb.co/pvByFtMv/7.png";
  if (t === "MASTER") return "https://i.ibb.co/TB9d8r7K/Master.webp";
  return "";
}

/* ================== CACHE ================== */
let CACHE = { updatedAt: 0, data: null, error: null };
let refreshing = false;

async function refresh() {
  if (refreshing) return;
  refreshing = true;

  try {
    await ensureDdragonVersion();

    const account = await getAccountByRiotId();
    if (!account || !account.puuid) throw new Error("Account lookup failed (no puuid).");

    const entries = await getLeagueEntriesByPuuid(account.puuid);
    const rank = pickRank(entries);

    const seasonGames = (rank.wins ?? 0) + (rank.losses ?? 0);
    const seasonWinrateInt = pctInt(rank.wins ?? 0, seasonGames);

    // match ids
    const matchIds = await getMatchIdsByPuuid(account.puuid, MATCH_FETCH_COUNT);

    // detale meczów sekwencyjnie (bez burst), przerywamy na 429
    const detailed = [];
    const ids = Array.isArray(matchIds) ? matchIds.slice(0, MATCH_FETCH_COUNT) : [];

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      try {
        const m = await getMatch(id);
        detailed.push(m);
      } catch (e) {
        if (isRateLimitError(e)) break;
        // inne błędy ignorujemy, jedziemy dalej
      }
      await sleep(MATCH_DETAIL_DELAY_MS);
    }

    const parts = detailed.map((m) => extractParticipant(m, account.puuid)).filter(Boolean);

    const lastN = parts
      .sort((a, b) => (b.gameStart ?? 0) - (a.gameStart ?? 0))
      .slice(0, HISTORY_COUNT)
      .map((p) => ({
        championName: p.championName,
        championIcon: champIconUrl(p.championName),
        win: p.win,
      }));

    const session = SESSION_MODE === "day" ? computeSessionDay(parts) : computeSessionGap(parts);

    CACHE.data = {
      updatedAt: Date.now(),
      player: {
        riotId: RIOT_GAME_NAME + "#" + RIOT_TAG_LINE,
        region: platformToRegionShort(RIOT_PLATFORM_ROUTING),
      },
      rank: {
        queue: rank.queue,
        tier: rank.tier,
        rank: rank.rank,
        lp: rank.lp,
        wins: rank.wins,
        losses: rank.losses,
        display: rank.tier === "UNRANKED" ? "UNRANKED" : String(rank.tier) + " " + String(rank.rank),
        badge: badgeForTier(rank.tier),
      },
      matchHistory: { lastN: lastN, count: HISTORY_COUNT },
      session: {
        mode: SESSION_MODE,
        wins: session.wins,
        losses: session.losses,
        games: session.games,
        kda: session.kda,
        kills: session.kills,
        deaths: session.deaths,
        assists: session.assists,
      },
      season: {
        games: seasonGames,
        winrate: seasonWinrateInt,
        wins: rank.wins ?? 0,
        losses: rank.losses ?? 0,
      },
    };

    CACHE.error = null;
    CACHE.updatedAt = Date.now();
  } catch (e) {
    // jeśli 429 — nie kasuj danych, tylko ustaw błąd informacyjny
    if (isRateLimitError(e)) {
      CACHE.error = "Rate limit exceeded (429). Poczekaj chwilę – widget odświeży się sam.";
      CACHE.updatedAt = Date.now();
    } else {
      CACHE.error = String(e?.message || e);
      CACHE.updatedAt = Date.now();
    }
  } finally {
    refreshing = false;
  }
}

refresh();
setInterval(refresh, POLL_SECONDS * 1000);

/* ================== HTML BUILDER (no template literals required in logs) ================== */
function buildWidgetHtml() {
  const html = []
    .concat([
      "<!doctype html>",
      "<html lang=\"pl\">",
      "<head>",
      "<meta charset=\"utf-8\"/>",
      "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"/>",
      "<title>LoL Pink Widget</title>",
      "<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\">",
      "<link rel=\"preconnect\" href=\"https://fonts.gstatic.com\" crossorigin>",
      "<link href=\"https://fonts.googleapis.com/css2?family=Sora:wght@500;600;700;800&family=Inter:wght@500;600;700;800&display=swap\" rel=\"stylesheet\">",
      "<style>",
      ":root{",
      "  --bgA: rgba(5,5,7,0.90);",
      "  --bgB: rgba(12,12,16,0.58);",
      "  --txt: rgba(255,255,255,0.92);",
      "  --muted: rgba(255,255,255,0.60);",
      "  --pink: rgba(255,105,180,0.95);",
      "  --pink2: rgba(255,70,150,0.95);",
      "  --pinkSoft: rgba(255,105,180,0.22);",
      "  --stroke: rgba(255,255,255,0.12);",
      "  --shadow: 0 16px 46px rgba(0,0,0,0.58);",
      "",
      "  --win: rgba(78,255,155,0.95);",
      "  --win2: rgba(22,200,120,0.95);",
      "  --loss: rgba(255,70,70,0.98);",
      "  --loss2: rgba(140,0,0,0.98);",
      "  --warn: rgba(255,190,90,0.95);",
      "",
      "  --W: 420px;",
      "  --H: 78px;",
      "  --padX: 12px;",
      "",
      "  --orb: 7px;",
      "  --edgeInset: 2px;",
      "}",
      "",
      "html,body{margin:0;background:transparent;font-family:Inter,system-ui,Segoe UI,Arial;color:var(--txt);}",
      "",
      ".bar{",
      "  width: var(--W);",
      "  height: var(--H);",
      "  border-radius: 14px;",
      "  background:",
      "    radial-gradient(320px 150px at 25% 30%, rgba(255,105,180,0.12), transparent 65%),",
      "    radial-gradient(260px 120px at 85% 10%, rgba(255,105,180,0.08), transparent 60%),",
      "    linear-gradient(180deg, var(--bgB), var(--bgA));",
      "  border: 1px solid var(--stroke);",
      "  box-shadow: var(--shadow);",
      "  overflow:hidden;",
      "  position:relative;",
      "  backdrop-filter: blur(10px);",
      "  box-sizing:border-box;",
      "}",
      "",
      ".bar:before{",
      "  content:\"\";",
      "  position:absolute; inset:0;",
      "  background-image:",
      "    radial-gradient(circle at 20% 25%, rgba(255,255,255,0.06), transparent 45%),",
      "    radial-gradient(circle at 80% 15%, rgba(255,255,255,0.04), transparent 55%);",
      "  opacity:.22;",
      "  pointer-events:none;",
      "}",
      "",
      "/* subtle bottom accent */",
      ".line{",
      "  position:absolute; left:0; right:0; bottom:0; height:2px;",
      "  background: linear-gradient(90deg, transparent, var(--pink), transparent);",
      "  opacity:.85;",
      "  pointer-events:none;",
      "  animation: linePulse 3.6s ease-in-out infinite;",
      "  z-index:2;",
      "}",
      "@keyframes linePulse{",
      "  0%,100%{ opacity:.55; filter: blur(0px); }",
      "  50%{ opacity:.95; filter: blur(0.2px); }",
      "}",
      "",
      "/* orbiting pink orb around border (gentle) */",
      ".orbTrack{ position:absolute; inset:0; border-radius:14px; pointer-events:none; z-index:3; }",
      ".orb{",
      "  position:absolute;",
      "  width: var(--orb); height: var(--orb); border-radius:999px;",
      "  left: var(--edgeInset); top: var(--edgeInset);",
      "  transform: translate(-50%,-50%);",
      "  background: radial-gradient(circle at 35% 35%, rgba(255,255,255,0.85), var(--pink) 45%, rgba(255,105,180,0.0) 70%);",
      "  filter: drop-shadow(0 0 10px rgba(255,105,180,0.55)) drop-shadow(0 0 18px rgba(255,105,180,0.18));",
      "  animation: borderOrbit 10.5s linear infinite, orbBreathe 1.8s ease-in-out infinite;",
      "}",
      "@keyframes orbBreathe{ 0%,100%{ transform: translate(-50%,-50%) scale(1); } 50%{ transform: translate(-50%,-50%) scale(1.12); } }",
      "@keyframes borderOrbit{",
      "  0% { left: calc(var(--edgeInset)); top: calc(var(--edgeInset)); }",
      "  24% { left: calc(100% - var(--edgeInset)); top: calc(var(--edgeInset)); }",
      "  25% { left: calc(100% - var(--edgeInset)); top: calc(var(--edgeInset)); }",
      "  49% { left: calc(100% - var(--edgeInset)); top: calc(100% - var(--edgeInset)); }",
      "  50% { left: calc(100% - var(--edgeInset)); top: calc(100% - var(--edgeInset)); }",
      "  74% { left: calc(var(--edgeInset)); top: calc(100% - var(--edgeInset)); }",
      "  75% { left: calc(var(--edgeInset)); top: calc(100% - var(--edgeInset)); }",
      "  99% { left: calc(var(--edgeInset)); top: calc(var(--edgeInset)); }",
      "  100%{ left: calc(var(--edgeInset)); top: calc(var(--edgeInset)); }",
      "}",
      "",
      ".err{ position:absolute; left:10px; bottom:6px; font-size:10px; color: rgba(255,170,210,0.95); z-index:6; user-select:none; }",
      "",
      ".slide{",
      "  position:absolute; inset:0;",
      "  opacity:0;",
      "  transform: translateY(10px);",
      "  transition: opacity 1150ms cubic-bezier(.18,.88,.22,1), transform 1150ms cubic-bezier(.18,.88,.22,1);",
      "  pointer-events:none;",
      "  z-index:4;",
      "}",
      ".slide.active{ opacity:1; transform: translateY(0); }",
      "",
      ".pad{",
      "  height:100%;",
      "  display:flex;",
      "  align-items:center;",
      "  justify-content:space-between;",
      "  padding: 0 var(--padX);",
      "  gap: 10px;",
      "  box-sizing:border-box;",
      "  position:relative;",
      "  z-index:4;",
      "}",
      "",
      ".left,.right{ display:flex; align-items:center; gap:10px; min-width:0; }",
      ".right{ justify-content:flex-end; }",
      "",
      ".stack{ display:flex; flex-direction:column; gap:4px; min-width:0; }",
      ".label{ font-family:Sora,Inter,system-ui; font-size:11px; letter-spacing:.18em; text-transform:uppercase; color: rgba(255,255,255,0.58); line-height:1; user-select:none; }",
      ".big{ font-family:Sora,Inter,system-ui; font-size:20px; font-weight:850; letter-spacing:-0.02em; line-height:1.05; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }",
      ".muted{ color: var(--muted); font-size:13px; font-weight:800; }",
      "",
      ".sep{ width:1px; height:52px; background: rgba(255,255,255,0.10); border-radius:999px; flex:0 0 auto; }",
      "",
      ".emblem{",
      "  width: 50px; height: 50px;",
      "  border-radius: 12px;",
      "  border: 1px solid rgba(255,255,255,0.10);",
      "  background: rgba(0,0,0,0.30);",
      "  display:flex; align-items:center; justify-content:center;",
      "  overflow:hidden;",
      "  flex:0 0 auto;",
      "  box-shadow: inset 0 0 0 1px rgba(255,105,180,0.10);",
      "}",
      ".emblem img{ width: 48px; height: 48px; object-fit:contain; }",
      "",
      ".mhWrap{ display:flex; flex-direction:column; gap:9px; width:100%; }",
      ".mhRow{ display:flex; align-items:center; gap:6px; }",
      "",
      ".champ{",
      "  width: 26px; height: 26px;",
      "  border-radius: 9px;",
      "  overflow:hidden;",
      "  position:relative;",
      "  flex:0 0 auto;",
      "  background: rgba(0,0,0,0.34);",
      "  border: 1px solid rgba(255,255,255,0.10);",
      "}",
      ".champ img{ width:100%; height:100%; object-fit:cover; transform:scale(1.07); }",
      ".champ.win{ box-shadow: 0 0 0 2px rgba(78,255,155,0.70) inset; }",
      ".champ.loss{ box-shadow: 0 0 0 2px rgba(255,70,70,0.92) inset; }",
      ".resultbar{ position:absolute; left:0; right:0; bottom:0; height:4px; opacity:.95; }",
      ".resultbar.win{ background: linear-gradient(90deg, var(--win), var(--win2)); }",
      ".resultbar.loss{ background: linear-gradient(90deg, var(--loss), var(--loss2)); }",
      ".mark{",
      "  position:absolute; right:2px; top:2px;",
      "  width:13px; height:13px; border-radius:7px;",
      "  background: rgba(0,0,0,0.48);",
      "  display:flex; align-items:center; justify-content:center;",
      "  font-size:10px; font-weight:950;",
      "  border: 1px solid rgba(255,255,255,0.10);",
      "}",
      ".mark.win{ color: rgba(78,255,155,0.95); }",
      ".mark.loss{ color: rgba(255,70,70,0.95); }",
      "",
      ".sessionWL{ font-family:Sora,Inter; font-size:28px; font-weight:900; letter-spacing:-0.03em; line-height:1; }",
      ".sessionKDA{ font-family:Sora,Inter; font-size:21px; font-weight:900; letter-spacing:-0.02em; line-height:1.1; }",
      "",
      ".wr-red{ color: rgba(255,70,70,0.95); }",
      ".wr-yellow{ color: rgba(255,190,90,0.95); }",
      ".wr-green{ color: rgba(78,255,155,0.95); }",
      "</style>",
      "</head>",
      "<body>",
      "<div class=\"bar\">",
      "  <div class=\"orbTrack\"><div class=\"orb\"></div></div>",
      "  <div class=\"line\"></div>",
      "",
      "  <div class=\"slide active\" id=\"s1\">",
      "    <div class=\"pad\">",
      "      <div class=\"left\" style=\"flex:1 1 auto; min-width:0;\">",
      "        <div class=\"stack\" style=\"min-width:0;\">",
      "          <div class=\"label\">SUMMONER</div>",
      "          <div class=\"big\" id=\"riotId\">—</div>",
      "        </div>",
      "      </div>",
      "      <div class=\"sep\"></div>",
      "      <div class=\"right\" style=\"flex:0 0 auto;\">",
      "        <div class=\"stack\" style=\"width:86px;\">",
      "          <div class=\"label\">REGION</div>",
      "          <div class=\"big\" id=\"region\">—</div>",
      "        </div>",
      "      </div>",
      "    </div>",
      "    <div class=\"err\" id=\"err1\"></div>",
      "  </div>",
      "",
      "  <div class=\"slide\" id=\"s2\">",
      "    <div class=\"pad\">",
      "      <div class=\"left\" style=\"flex:1 1 auto; min-width:0;\">",
      "        <div class=\"emblem\" id=\"rankEmblemBox\"><img id=\"rankEmblem\" alt=\"rank\"/></div>",
      "        <div class=\"stack\" style=\"min-width:0;\">",
      "          <div class=\"label\">RANGA</div>",
      "          <div class=\"big\" id=\"rankText\">—</div>",
      "        </div>",
      "      </div>",
      "      <div class=\"sep\"></div>",
      "      <div class=\"right\" style=\"flex:0 0 auto;\">",
      "        <div class=\"stack\" style=\"width:72px;\">",
      "          <div class=\"label\">LP</div>",
      "          <div class=\"big\" id=\"lp\">—</div>",
      "        </div>",
      "      </div>",
      "    </div>",
      "    <div class=\"err\" id=\"err2\"></div>",
      "  </div>",
      "",
      "  <div class=\"slide\" id=\"s3\">",
      "    <div class=\"pad\">",
      "      <div class=\"mhWrap\">",
      "        <div class=\"label\" id=\"mhLabel\">LAST 10 GAMES</div>",
      "        <div class=\"mhRow\" id=\"mh\"></div>",
      "      </div>",
      "    </div>",
      "    <div class=\"err\" id=\"err3\"></div>",
      "  </div>",
      "",
      "  <div class=\"slide\" id=\"s4\">",
      "    <div class=\"pad\">",
      "      <div class=\"left\" style=\"flex:0 0 auto;\">",
      "        <div class=\"stack\" style=\"width:140px;\">",
      "          <div class=\"label\">SESSION W/L</div>",
      "          <div class=\"sessionWL\" id=\"sessWL\">—</div>",
      "        </div>",
      "      </div>",
      "      <div class=\"sep\"></div>",
      "      <div class=\"right\" style=\"flex:1 1 auto; min-width:0;\">",
      "        <div class=\"stack\" style=\"min-width:0;\">",
      "          <div class=\"label\">SESSION KDA</div>",
      "          <div class=\"sessionKDA\"><span id=\"sessKDA\">—</span> <span class=\"muted\" id=\"sessKDAraw\">—</span></div>",
      "        </div>",
      "      </div>",
      "    </div>",
      "    <div class=\"err\" id=\"err4\"></div>",
      "  </div>",
      "",
      "  <div class=\"slide\" id=\"s5\">",
      "    <div class=\"pad\">",
      "      <div class=\"left\" style=\"flex:0 0 auto;\">",
      "        <div class=\"stack\" style=\"width:150px;\">",
      "          <div class=\"label\">SEASON GAMES</div>",
      "          <div class=\"big\" id=\"seasonGames\">—</div>",
      "        </div>",
      "      </div>",
      "      <div class=\"sep\"></div>",
      "      <div class=\"right\" style=\"flex:1 1 auto;\">",
      "        <div class=\"stack\">",
      "          <div class=\"label\">SEASON WINRATE</div>",
      "          <div class=\"big\"><span id=\"seasonWR\">—</span><span class=\"muted\">%</span></div>",
      "        </div>",
      "      </div>",
      "    </div>",
      "    <div class=\"err\" id=\"err5\"></div>",
      "  </div>",
      "",
      "</div>",
      "",
      "<script>",
      "  var SLIDES = [\"s1\",\"s2\",\"s3\",\"s4\",\"s5\"];",
      "  var SLIDE_MS = " + String(SLIDE_MS) + ";",
      "  var UI_POLL_MS = " + String(UI_POLL_MS) + ";",
      "  var idx = 0;",
      "",
      "  function showSlide(next){",
      "    idx = next % SLIDES.length;",
      "    for (var i=0;i<SLIDES.length;i++){",
      "      var el = document.getElementById(SLIDES[i]);",
      "      if (el) el.classList.toggle(\"active\", i===idx);",
      "    }",
      "  }",
      "  setInterval(function(){ showSlide(idx+1); }, SLIDE_MS);",
      "",
      "  function winrateClass(wr){",
      "    if (wr <= 48) return \"wr-red\";",
      "    if (wr >= 52) return \"wr-green\";",
      "    return \"wr-yellow\";",
      "  }",
      "",
      "  async function refresh(){",
      "    var d = await (await fetch(\"/widget.json\", { cache: \"no-store\" })).json();",
      "    var err = d.ok ? \"\" : (d.error || \"Brak danych\");",
      "    var ids = [\"err1\",\"err2\",\"err3\",\"err4\",\"err5\"];",
      "    for (var i=0;i<ids.length;i++){",
      "      var e = document.getElementById(ids[i]);",
      "      if (e) e.textContent = err;",
      "    }",
      "",
      "    var riotId = document.getElementById(\"riotId\"); if (riotId) riotId.textContent = (d.player && d.player.riotId) ? d.player.riotId : \"—\";",
      "    var region = document.getElementById(\"region\"); if (region) region.textContent = (d.player && d.player.region) ? d.player.region : \"—\";",
      "",
      "    var rankText = document.getElementById(\"rankText\"); if (rankText) rankText.textContent = (d.rank && d.rank.display) ? String(d.rank.display).toUpperCase() : \"UNRANKED\";",
      "    var lp = document.getElementById(\"lp\");",
      "    if (lp){",
      "      if (d.rank && d.rank.tier && d.rank.tier !== \"UNRANKED\") lp.textContent = String(d.rank.lp || 0) + \" LP\";",
      "      else lp.textContent = \"—\";",
      "    }",
      "",
      "    var badgeUrl = (d.rank && d.rank.badge) ? d.rank.badge : \"\";",
      "    var emblemBox = document.getElementById(\"rankEmblemBox\");",
      "    var emblem = document.getElementById(\"rankEmblem\");",
      "    if (emblemBox && emblem){",
      "      if (badgeUrl){ emblemBox.style.display = \"flex\"; emblem.src = badgeUrl; }",
      "      else { emblemBox.style.display = \"none\"; }",
      "    }",
      "",
      "    var n = (d.matchHistory && typeof d.matchHistory.count === \"number\") ? d.matchHistory.count : 10;",
      "    var mhLabel = document.getElementById(\"mhLabel\"); if (mhLabel) mhLabel.textContent = \"LAST \" + n + \" GAMES\";",
      "",
      "    var mh = document.getElementById(\"mh\");",
      "    if (mh){",
      "      mh.innerHTML = \"\";",
      "      var list = (d.matchHistory && Array.isArray(d.matchHistory.lastN)) ? d.matchHistory.lastN : [];",
      "      for (var i=0;i<list.length;i++){",
      "        var m = list[i];",
      "        var wrap = document.createElement(\"div\");",
      "        wrap.className = \"champ \" + (m.win ? \"win\" : \"loss\");",
      "        wrap.innerHTML = \"<img alt=\\\"\" + m.championName + \"\\\" src=\\\"\" + m.championIcon + \"\\\">\" +",
      "          \"<div class=\\\"mark \" + (m.win ? \"win\" : \"loss\") + \"\\\">\" + (m.win ? \"✓\" : \"✕\") + \"</div>\" +",
      "          \"<div class=\\\"resultbar \" + (m.win ? \"win\" : \"loss\") + \"\\\"></div>\";",
      "        mh.appendChild(wrap);",
      "      }",
      "    }",
      "",
      "    var sw = (d.session && typeof d.session.wins === \"number\") ? d.session.wins : 0;",
      "    var sl = (d.session && typeof d.session.losses === \"number\") ? d.session.losses : 0;",
      "    var sessWL = document.getElementById(\"sessWL\");",
      "    if (sessWL){",
      "      sessWL.innerHTML = \"<span style=\\\"color: var(--win);\\\">\" + sw + \"</span>\" +",
      "        \"<span style=\\\"color: rgba(255,255,255,0.80);\\\">-</span>\" +",
      "        \"<span style=\\\"color: var(--loss);\\\">\" + sl + \"</span>\";",
      "    }",
      "",
      "    var sessKDA = document.getElementById(\"sessKDA\"); if (sessKDA) sessKDA.textContent = (d.session && d.session.kda) ? d.session.kda : \"0.0\";",
      "    var sessKDAraw = document.getElementById(\"sessKDAraw\");",
      "    if (sessKDAraw){",
      "      var k = (d.session && typeof d.session.kills === \"number\") ? d.session.kills : 0;",
      "      var de = (d.session && typeof d.session.deaths === \"number\") ? d.session.deaths : 0;",
      "      var a = (d.session && typeof d.session.assists === \"number\") ? d.session.assists : 0;",
      "      sessKDAraw.textContent = \"(\" + k + \"/\" + de + \"/\" + a + \")\";",
      "    }",
      "",
      "    var seasonGames = document.getElementById(\"seasonGames\"); if (seasonGames) seasonGames.textContent = String((d.season && d.season.games) ? d.season.games : 0);",
      "",
      "    var wr = (d.season && typeof d.season.winrate === \"number\") ? d.season.winrate : 0;",
      "    var seasonWR = document.getElementById(\"seasonWR\");",
      "    if (seasonWR){",
      "      seasonWR.textContent = String(wr);",
      "      seasonWR.classList.remove(\"wr-red\",\"wr-yellow\",\"wr-green\");",
      "      seasonWR.classList.add(winrateClass(wr));",
      "    }",
      "  }",
      "",
      "  refresh();",
      "  setInterval(refresh, UI_POLL_MS);",
      "</script>",
      "</body>",
      "</html>",
    ])
    .join("\n");

  return html;
}

/* ================== ROUTES ================== */
app.get("/", (req, res) => res.redirect("/widget"));

app.get("/widget.json", (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: !!CACHE.data && !CACHE.error, error: CACHE.error, ...(CACHE.data || {}), updatedAt: CACHE.updatedAt });
});

app.get("/widget", (req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.end(buildWidgetHtml());
});

app.listen(PORT, () => {
  console.log("OK: http://127.0.0.1:" + PORT + "/widget");
  console.log("JSON: http://127.0.0.1:" + PORT + "/widget.json");
});
