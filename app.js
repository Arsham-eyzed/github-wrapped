"use strict";

/* ---------------------------------------------------------------------
 * GitHub REST API access (unauthenticated, client-side only).
 *
 * No backend, by design: this is a static page (GitHub Pages). Everything
 * below only uses endpoints that work anonymously. That rules out the
 * GraphQL contributionsCollection (needs a token) which is how tools like
 * github-readme-stats get true full-year commit counts -- so instead of
 * faking a "full year in review," this sticks to two honest buckets:
 *   - all-time facts from the profile + repo list (always accurate)
 *   - recent-activity facts from /events/public, which GitHub caps at the
 *     last ~90 days / 300 events. We show the real date range covered
 *     rather than pretending it's a full year.
 * ------------------------------------------------------------------- */

const API = "https://api.github.com";

class GithubWrappedError extends Error {}

async function ghFetch(path) {
  const res = await fetch(API + path, {
    headers: { Accept: "application/vnd.github+json" },
  });
  if (res.ok) return res.json();

  if (res.status === 404) {
    throw new GithubWrappedError("That GitHub username doesn't exist.");
  }
  if (res.status === 403 && res.headers.get("x-ratelimit-remaining") === "0") {
    const resetEpoch = Number(res.headers.get("x-ratelimit-reset") || 0);
    const mins = resetEpoch
      ? Math.max(1, Math.ceil((resetEpoch * 1000 - Date.now()) / 60000))
      : 60;
    throw new GithubWrappedError(
      `GitHub's public API rate limit was hit (this happens fast since it's ` +
        `shared by everyone on your network, unauthenticated). Try again in ` +
        `about ${mins} minute${mins === 1 ? "" : "s"}.`
    );
  }
  throw new GithubWrappedError(`GitHub API error (status ${res.status}).`);
}

async function fetchTopRepos(username) {
  // The plain /users/{u}/repos endpoint only sorts by created/updated/pushed/
  // full_name -- there's no "by stars" option, and capping at ~200 repos by
  // recency would silently miss a user's actual best repos if they have more
  // than that (verified against a 1,100-repo account: its top-starred repos
  // weren't anywhere near the 200 most-recently-pushed). The Search API does
  // support sort=stars, so results are already ranked correctly even when we
  // only take the top 100 -- the only stars this can undercount are from the
  // long tail of low-star repos, which barely move the total anyway.
  const data = await ghFetch(
    `/search/repositories?q=user:${encodeURIComponent(username)}&sort=stars&order=desc&per_page=100`
  );
  return data.items || [];
}

async function fetchRecentEvents(username) {
  const events = [];
  for (const page of [1, 2, 3]) {
    const batch = await ghFetch(
      `/users/${encodeURIComponent(username)}/events/public?per_page=100&page=${page}`
    );
    events.push(...batch);
    if (batch.length < 100) break;
  }
  return events;
}

/* ---------------------------------------------------------------------
 * Stat computation
 * ------------------------------------------------------------------- */

function topLanguage(repos) {
  const counts = new Map();
  for (const r of repos) {
    if (!r.language) continue;
    counts.set(r.language, (counts.get(r.language) || 0) + 1);
  }
  let best = null;
  for (const [lang, count] of counts) {
    if (!best || count > best.count) best = { lang, count };
  }
  return best ? best.lang : null;
}

function mostStarredRepo(repos) {
  return repos.reduce(
    (best, r) => (!best || r.stargazers_count > best.stargazers_count ? r : best),
    null
  );
}

function dateKeyUTC(iso) {
  return iso.slice(0, 10); // "YYYY-MM-DDT..." -> "YYYY-MM-DD", already UTC from the API
}

function computeStreaks(commitDateKeys) {
  const days = [...new Set(commitDateKeys)].sort();
  if (days.length === 0) return { current: 0, longest: 0 };

  let longest = 1;
  let run = 1;
  for (let i = 1; i < days.length; i++) {
    const prev = new Date(days[i - 1] + "T00:00:00Z");
    const cur = new Date(days[i] + "T00:00:00Z");
    const diffDays = Math.round((cur - prev) / 86400000);
    run = diffDays === 1 ? run + 1 : 1;
    longest = Math.max(longest, run);
  }

  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const daySet = new Set(days);
  let anchor = daySet.has(today) ? today : daySet.has(yesterday) ? yesterday : null;
  let current = 0;
  if (anchor) {
    let cursor = new Date(anchor + "T00:00:00Z");
    while (daySet.has(cursor.toISOString().slice(0, 10))) {
      current++;
      cursor = new Date(cursor.getTime() - 86400000);
    }
  }
  return { current, longest };
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

function computeStats(profile, repos, events) {
  const totalStars = repos.reduce((sum, r) => sum + (r.stargazers_count || 0), 0);
  const starred = mostStarredRepo(repos);
  const lang = topLanguage(repos);

  // GitHub's public events API payload for PushEvent no longer includes a
  // commit list or distinct_size (verified against several real accounts,
  // not just documentation) -- so individual commit counts aren't reliably
  // available here. Counting push events themselves is what's honest.
  const pushEvents = events.filter((e) => e.type === "PushEvent");
  const commitDateKeys = pushEvents.map((e) => dateKeyUTC(e.created_at));
  const pushesInWindow = pushEvents.length;
  const { current, longest } = computeStreaks(commitDateKeys);

  const weekdayCounts = new Array(7).fill(0);
  for (const e of events) weekdayCounts[new Date(e.created_at).getUTCDay()]++;
  const busiestIdx = weekdayCounts.indexOf(Math.max(...weekdayCounts));
  const busiestDay = events.length ? WEEKDAYS[busiestIdx] : null;

  const prsOpened = events.filter(
    (e) => e.type === "PullRequestEvent" && e.payload?.action === "opened"
  ).length;
  const issuesOpened = events.filter(
    (e) => e.type === "IssuesEvent" && e.payload?.action === "opened"
  ).length;

  const eventDates = events.map((e) => new Date(e.created_at));
  const windowStart = eventDates.length
    ? new Date(Math.min(...eventDates)).toISOString().slice(0, 10)
    : null;
  const windowEnd = eventDates.length
    ? new Date(Math.max(...eventDates)).toISOString().slice(0, 10)
    : null;

  return {
    login: profile.login,
    name: profile.name,
    avatarUrl: profile.avatar_url,
    memberSince: new Date(profile.created_at).getUTCFullYear(),
    publicRepos: profile.public_repos,
    followers: profile.followers,
    totalStars,
    topLanguage: lang,
    mostStarredRepo: starred && starred.stargazers_count > 0 ? starred : null,
    pushesInWindow,
    currentStreak: current,
    longestStreak: longest,
    busiestDay,
    prsOpened,
    issuesOpened,
    windowStart,
    windowEnd,
    hasRecentActivity: events.length > 0,
  };
}

/* ---------------------------------------------------------------------
 * Card rendering (canvas) -- this single drawing routine is both what's
 * shown on the page and the exact source for the PNG download, so there's
 * no separate "export" step that could drift from the on-screen version.
 * ------------------------------------------------------------------- */

const PALETTE = {
  page: "#0d0d0d",
  surface: "#1a1a19",
  tile: "#222220",
  primary: "#ffffff",
  secondary: "#c3c2b7",
  muted: "#898781",
  border: "rgba(255,255,255,0.10)",
  accent: "#3987e5",
  accent2: "#9085e9",
  gold: "#eda100",
};

function formatCompact(n) {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(1).replace(/\.0$/, "") + "M";
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, "") + "K";
  return String(n);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function loadImage(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("avatar failed to load"));
    img.src = url;
  });
}

async function drawCard(canvas, stats) {
  const ctx = canvas.getContext("2d");
  const W = canvas.width;
  const H = canvas.height;

  // Background: dark surface + a soft accent wash top-left to bottom-right.
  ctx.fillStyle = PALETTE.page;
  ctx.fillRect(0, 0, W, H);
  const grad = ctx.createLinearGradient(0, 0, W, H);
  grad.addColorStop(0, "rgba(57,135,229,0.18)");
  grad.addColorStop(1, "rgba(144,133,233,0.10)");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, W, H);

  const pad = 56;

  // Header: avatar + username + name
  let avatar = null;
  try {
    avatar = await loadImage(stats.avatarUrl + "&s=160");
  } catch (_) {
    /* avatar is optional; card still renders without it */
  }
  const avatarSize = 88;
  if (avatar) {
    ctx.save();
    ctx.beginPath();
    ctx.arc(pad + avatarSize / 2, pad + avatarSize / 2, avatarSize / 2, 0, Math.PI * 2);
    ctx.closePath();
    ctx.clip();
    ctx.drawImage(avatar, pad, pad, avatarSize, avatarSize);
    ctx.restore();
  }

  const textX = pad + avatarSize + 24;
  ctx.textBaseline = "alphabetic";
  ctx.fillStyle = PALETTE.primary;
  ctx.font = "700 30px system-ui, -apple-system, Segoe UI, sans-serif";
  ctx.fillText(stats.name || `@${stats.login}`, textX, pad + 38);
  ctx.fillStyle = PALETTE.secondary;
  ctx.font = "400 19px system-ui, -apple-system, Segoe UI, sans-serif";
  ctx.fillText(`@${stats.login} · on GitHub since ${stats.memberSince}`, textX, pad + 68);

  ctx.textAlign = "right";
  ctx.fillStyle = PALETTE.muted;
  ctx.font = "600 15px system-ui, -apple-system, Segoe UI, sans-serif";
  ctx.fillText("GITHUB WRAPPED", W - pad, pad + 24);
  ctx.textAlign = "left";

  // Hero figure: total stars earned.
  const heroY = pad + avatarSize + 78;
  ctx.fillStyle = PALETTE.muted;
  ctx.font = "600 17px system-ui, -apple-system, Segoe UI, sans-serif";
  ctx.fillText("STARS EARNED, ALL TIME", pad, heroY);

  ctx.fillStyle = PALETTE.gold;
  ctx.font = "800 96px system-ui, -apple-system, Segoe UI, sans-serif";
  ctx.fillText(`⭐ ${formatCompact(stats.totalStars)}`, pad, heroY + 96);

  // Stat tile grid.
  const tiles = [
    ["📦", "Public repos", formatCompact(stats.publicRepos)],
    ["👥", "Followers", formatCompact(stats.followers)],
    ["🔥", "Longest streak", `${stats.longestStreak}d`],
    [
      "🧠",
      "Top language",
      stats.topLanguage || "—",
    ],
    ["🚀", "Recent pushes", formatCompact(stats.pushesInWindow)],
    ["📅", "Busiest day", stats.busiestDay ? stats.busiestDay.slice(0, 3) : "—"],
  ];

  const gridY = heroY + 130;
  const gap = 18;
  const cols = 3;
  const tileW = (W - pad * 2 - gap * (cols - 1)) / cols;
  const tileH = 118;

  tiles.forEach(([icon, label, value], i) => {
    const col = i % cols;
    const row = Math.floor(i / cols);
    const x = pad + col * (tileW + gap);
    const y = gridY + row * (tileH + gap);

    ctx.fillStyle = PALETTE.tile;
    roundRect(ctx, x, y, tileW, tileH, 14);
    ctx.fill();
    ctx.strokeStyle = PALETTE.border;
    ctx.lineWidth = 1;
    roundRect(ctx, x + 0.5, y + 0.5, tileW - 1, tileH - 1, 14);
    ctx.stroke();

    ctx.font = "28px system-ui, -apple-system, Segoe UI, sans-serif";
    ctx.fillText(icon, x + 20, y + 42);

    ctx.fillStyle = PALETTE.muted;
    ctx.font = "600 14px system-ui, -apple-system, Segoe UI, sans-serif";
    ctx.fillText(label.toUpperCase(), x + 20, y + 68);

    ctx.fillStyle = PALETTE.primary;
    ctx.font = "700 30px system-ui, -apple-system, Segoe UI, sans-serif";
    ctx.fillText(String(value), x + 20, y + 100);
  });

  // Footer: honest data-window disclosure + most-starred repo shoutout.
  const footerY = gridY + 2 * (tileH + gap) + 36;
  ctx.fillStyle = PALETTE.secondary;
  ctx.font = "500 16px system-ui, -apple-system, Segoe UI, sans-serif";
  if (stats.mostStarredRepo) {
    ctx.fillText(
      `🏆 Most-starred repo: ${stats.mostStarredRepo.name} (${formatCompact(
        stats.mostStarredRepo.stargazers_count
      )} ⭐)`,
      pad,
      footerY
    );
  }

  ctx.fillStyle = PALETTE.muted;
  ctx.font = "400 13px system-ui, -apple-system, Segoe UI, sans-serif";
  const windowLabel = stats.hasRecentActivity
    ? `Recent-activity stats cover public events from ${stats.windowStart} to ${stats.windowEnd} (GitHub's public API only exposes recent history without a login).`
    : "No recent public activity found in GitHub's public event history.";
  ctx.fillText(windowLabel, pad, footerY + 26);
  ctx.fillText("github-wrapped — generated in your browser, nothing stored.", pad, footerY + 46);
}

/* ---------------------------------------------------------------------
 * UI wiring
 * ------------------------------------------------------------------- */

const form = document.getElementById("lookup-form");
const input = document.getElementById("username-input");
const generateBtn = document.getElementById("generate-btn");
const statusEl = document.getElementById("status");
const resultEl = document.getElementById("result");
const canvas = document.getElementById("card-canvas");
const downloadBtn = document.getElementById("download-btn");
const copyLinkBtn = document.getElementById("copy-link-btn");
const shareXBtn = document.getElementById("share-x-btn");
const disclaimerEl = document.getElementById("disclaimer");

let lastStats = null;

function setStatus(text, isError) {
  statusEl.textContent = text || "";
  statusEl.classList.toggle("error", Boolean(isError));
}

async function runLookup(username) {
  username = username.trim().replace(/^@/, "");
  if (!username) return;

  generateBtn.disabled = true;
  resultEl.hidden = true;
  setStatus("Fetching public data from GitHub…");

  try {
    const profile = await ghFetch(`/users/${encodeURIComponent(username)}`);
    setStatus("Loading repos…");
    const repos = await fetchTopRepos(username);
    setStatus("Loading recent activity…");
    const events = await fetchRecentEvents(username);

    const stats = computeStats(profile, repos, events);
    lastStats = stats;

    setStatus("Drawing your card…");
    await drawCard(canvas, stats);

    disclaimerEl.textContent = stats.hasRecentActivity
      ? `Recent-activity numbers (pushes, streak, busiest day) cover ${stats.windowStart} → ${stats.windowEnd} — GitHub's public API only exposes recent history without signing in. Everything else is all-time.`
      : "This account has no recent public activity, so streak/push numbers are empty.";

    resultEl.hidden = false;
    setStatus("");

    const url = new URL(window.location.href);
    url.searchParams.set("u", username);
    window.history.replaceState({}, "", url);
    shareXBtn.href =
      "https://twitter.com/intent/tweet?text=" +
      encodeURIComponent(`My GitHub Wrapped ⭐ ${formatCompact(stats.totalStars)} stars, 🔥 ${stats.longestStreak} day streak\n`) +
      "&url=" +
      encodeURIComponent(url.toString());
  } catch (err) {
    console.error(err);
    setStatus(
      err instanceof GithubWrappedError ? err.message : "Something went wrong. Please try again.",
      true
    );
  } finally {
    generateBtn.disabled = false;
  }
}

form.addEventListener("submit", (e) => {
  e.preventDefault();
  runLookup(input.value);
});

downloadBtn.addEventListener("click", () => {
  if (!lastStats) return;
  const link = document.createElement("a");
  link.download = `github-wrapped-${lastStats.login}.png`;
  link.href = canvas.toDataURL("image/png");
  link.click();
});

copyLinkBtn.addEventListener("click", async () => {
  const original = copyLinkBtn.textContent;
  try {
    await navigator.clipboard.writeText(window.location.href);
    copyLinkBtn.textContent = "Copied!";
  } catch (_) {
    // Clipboard access can be denied by browser settings/permissions policy
    // -- fail visibly instead of doing nothing when the button is clicked.
    copyLinkBtn.textContent = "Couldn't copy — select from address bar";
  }
  setTimeout(() => (copyLinkBtn.textContent = original), 2000);
});

const initialUser = new URL(window.location.href).searchParams.get("u");
if (initialUser) {
  input.value = initialUser;
  runLookup(initialUser);
}
