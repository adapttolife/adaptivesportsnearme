// src/beta-landing.js — Ardia-inspired sunlit beta front door for
// adaptivesportsnearme.com while PRELAUNCH=true.
//
// Gives first-time visitors a real interactive glimpse of what sits behind the
// beta sign-in gate (zero /api/* calls; built purely from verified public
// examples), while keeping the approved beta-tester sign-in form right above
// the fold.

import { HOME_CARD } from "./share-cards.js";

const SPORTS = {
  pickleball: ["Pickleball", "#F6B700", "#1A1A1A", "yellow"],
  waterskiing: ["Water skiing", "#00C7B1", "#1A1A1A", "teal"],
  basketball: ["Basketball", "#FF5C39", "#1A1A1A", "coral"],
  tennis: ["Tennis", "#F6B700", "#1A1A1A", "yellow"],
  swimming: ["Swimming", "#00C7B1", "#1A1A1A", "teal"],
  skiing: ["Skiing", "#00C7B1", "#1A1A1A", "teal"],
  equestrian: ["Horseback riding", "#1A1A1A", "#F3F3F3", "ink"],
  sledhockey: ["Sled hockey", "#00C7B1", "#1A1A1A", "teal"],
  cycling: ["Cycling", "#F6B700", "#1A1A1A", "yellow"],
  rowing: ["Rowing", "#00C7B1", "#1A1A1A", "teal"],
  sailing: ["Sailing", "#00C7B1", "#1A1A1A", "teal"],
  multi: ["Multi-sport", "#FF5C39", "#1A1A1A", "coral"],
};

const TILES = [
  "pickleball",
  "waterskiing",
  "basketball",
  "tennis",
  "swimming",
  "skiing",
  "equestrian",
  "sledhockey",
];

// Public state totals shown as context chips when filtering preview examples.
const STATES = {
  CA: ["California", "140"],
  FL: ["Florida", "92"],
  TX: ["Texas", "91"],
  GA: ["Georgia", "88"],
  NY: ["New York", "86"],
  CO: ["Colorado", "85"],
  VA: ["Virginia", "82"],
  IL: ["Illinois", "82"],
  NC: ["North Carolina", "68"],
  PA: ["Pennsylvania", "60"],
  WI: ["Wisconsin", "49"],
  MA: ["Massachusetts", "42"],
  WA: ["Washington", "34"],
};

// Verified public sample listings (no gated API calls).
const SAMPLES = [
  [
    "amp",
    "AMP Adaptive Sports",
    "Elkhorn",
    "WI",
    "Program",
    ["waterskiing", "skiing"],
    "Adaptive water skiing on Lauderdale Lakes near Elkhorn and adaptive snow skiing at Wilmot Mountain.",
    "https://adaptivemobilityproviders.org/",
    "",
  ],
  [
    "wheelie",
    "Chicago Pickleball: Wheelie Big Dills",
    "Chicago area",
    "IL",
    "Team",
    ["pickleball"],
    "A wheelchair pickleball crew that plays at Open Court clubs around Chicago. Adapt To Life funds and supports the crew.",
    "https://adapttolife.org/pickleball",
    "Chicago",
  ],
  [
    "glasa",
    "Great Lakes Adaptive Sports Association (GLASA)",
    "Lake Forest",
    "IL",
    "Organization",
    ["basketball", "tennis", "pickleball", "swimming", "sledhockey"],
    "Adaptive sports include wheelchair basketball, tennis, pickleball, swim and sled hockey.",
    "https://glasa.org/sports-programs/",
    "Chicago",
  ],
  [
    "dare2tri",
    "Dare2tri",
    "Chicago",
    "IL",
    "Program",
    ["swimming", "cycling"],
    "Paratriathlon programs and camps include adaptive swim and cycling practice.",
    "https://dare2tri.org/events/events-category/program/",
    "Chicago",
  ],
  [
    "wasa",
    "Wisconsin Adaptive Sports Association",
    "Brookfield",
    "WI",
    "Organization",
    ["basketball"],
    "Wisconsin organization offering recreational and competitive adaptive sports, including wheelchair basketball.",
    "https://www.wasa.org/",
    "",
  ],
  [
    "chicago-freeze",
    "Chicago Freeze Sled Hockey",
    "Chicago",
    "IL",
    "Team",
    ["sledhockey"],
    "Shirley Ryan AbilityLab and the Chicago Park District run the Chicago Freeze sled hockey program.",
    "https://www.sralab.org/sled-hockey",
    "Chicago",
  ],
  [
    "equestrian-connection",
    "Equestrian Connection",
    "Lake Forest",
    "IL",
    "Program",
    ["equestrian"],
    "Equine-assisted programs in Lake Forest, including hippotherapy and therapeutic riding.",
    "https://www.equestrianconnection.org/",
    "Chicago",
  ],
  [
    "asc",
    "Adaptive Sports Center",
    "Mt. Crested Butte",
    "CO",
    "Program",
    ["skiing"],
    "Adaptive ski instruction on Mt. Crested Butte, with equipment including mono-skis and bi-skis.",
    "https://www.adaptivesports.org/adventures/winter-adventures/adaptive-skiing",
    "",
  ],
  [
    "caf",
    "Challenged Athletes Foundation",
    "San Diego",
    "CA",
    "Grant resource",
    [],
    "Grant program helping athletes with physical disabilities cover sports equipment and participation costs.",
    "https://www.challengedathletes.org/blogs/2027-annual-grant-program-guide/",
    "",
  ],
  [
    "spaulding",
    "Spaulding Adaptive Sports Centers",
    "Boston",
    "MA",
    "Program",
    ["cycling", "swimming", "pickleball"],
    "Boston-area programming includes adaptive cycling, swimming and pickleball.",
    "https://sasc.spauldingrehab.org/",
    "",
  ],
  [
    "texas-rowing",
    "Texas Rowing For All",
    "Austin",
    "TX",
    "Program",
    ["rowing"],
    "Adaptive rowing and paddling programs in Austin.",
    "https://www.texasrowingforall.org/",
    "",
  ],
  [
    "shake-a-leg",
    "Shake-A-Leg Miami",
    "Miami",
    "FL",
    "Program",
    ["sailing"],
    "Adaptive sailing and paddling from Coconut Grove on Biscayne Bay.",
    "https://www.shakealegmiami.org/adaptive-sailing",
    "",
  ],
  [
    "nwaba",
    "Northwest Association for Blind Athletes",
    "Vancouver",
    "WA",
    "Program",
    ["cycling", "swimming", "skiing"],
    "Sports Outreach includes kayaking, tandem biking, swimming and skiing for people who are blind or have low vision.",
    "https://nwaba.org/programs/sports-outreach/",
    "",
  ],
];

const esc = (v) =>
  String(v).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );

function sportsWords(keys) {
  const names = keys.map((k, i) =>
    i === 0 ? SPORTS[k][0] : SPORTS[k][0].toLowerCase(),
  );
  if (names.length <= 1) return names[0] || "";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names[0]}, ${names[1]}, and ${names.length - 2} more`;
}

function renderRow([id, title, place, state, kind, sports, summary, source, near]) {
  const stateName = STATES[state]?.[0] || "";
  const location = state && place !== stateName ? `${place}, ${state}` : place;
  const plateKey = sports[0] || "multi";
  const tone = SPORTS[plateKey][3];
  const meta = [sportsWords(sports) || kind, location].join(" · ");
  const search = [
    title,
    place,
    near,
    state,
    stateName,
    kind,
    ...sports.map((k) => SPORTS[k][0]),
    summary,
  ].join(" ");
  const places = [place, near, state, stateName].join(" ");
  return `<li class="asnm-row" data-demo-sample="${esc(id)}" data-state="${esc(state)}" data-sports="${esc(sports.join(" "))}" data-plate="${esc(plateKey)}" data-city="${esc(place)}" data-places="${esc(places)}" data-search="${esc(search)}">
    <h5 class="asnm-row__h">
      <button type="button" class="asnm-row__btn" aria-expanded="false" aria-controls="asnm-row-${esc(id)}" data-row-toggle>
        <span class="asnm-row__plate" data-row-plate data-tone="${tone}"><i class="asnm-fig" data-fig="${esc(plateKey)}" aria-hidden="true"></i></span>
        <span class="asnm-row__body">
          <strong class="asnm-row__name">${esc(title)}</strong>
          <span class="asnm-row__meta">${esc(meta)}</span>
        </span>
        <span class="asnm-row__chev" aria-hidden="true"></span>
      </button>
    </h5>
    <div class="asnm-row__panel" id="asnm-row-${esc(id)}" data-row-panel inert>
      <div class="asnm-row__panel-in">
        <div class="asnm-row__detail">
          <p class="asnm-row__kind">${esc(kind)}</p>
          <p>${esc(summary)}</p>
          <a href="${esc(source)}" target="_blank" rel="noopener">Visit ${esc(title)}<span class="asnm-sr"> (opens the program&rsquo;s own site)</span></a>
        </div>
      </div>
    </div>
  </li>`;
}

function renderTiles() {
  const list = TILES.map((key) => {
    const [name, , , tone] = SPORTS[key];
    const n = SAMPLES.filter((s) => s[5].includes(key)).length;
    return `<label class="asnm-st" data-sport-tile="${key}">
      <input type="radio" name="sport" value="${key}">
      <span class="asnm-st__plate" data-tone="${tone}"><i class="asnm-fig" data-fig="${key}" aria-hidden="true"></i></span>
      <span class="asnm-st__name">${esc(name)}</span>
      <span class="asnm-st__n">${n} ${n === 1 ? "example" : "examples"}</span>
    </label>`;
  }).join("");
  return `${list}<label class="asnm-st asnm-st--all" data-sport-tile="">
    <input type="radio" name="sport" value="" checked>
    <span class="asnm-st__plate asnm-st__allbox">All sports</span>
    <span class="asnm-st__name">Every sport</span>
    <span class="asnm-st__n">${SAMPLES.length} examples</span>
  </label>`;
}

export function renderBetaLandingHtml(authScript) {
  const heroFigs = TILES.map(
    (k) => `<i class="asnm-fig${k === "basketball" ? " is-on" : ""}" data-fig="${k}" data-hero-fig></i>`,
  ).join("");
  const emblemList = TILES.map(
    (k) => `<li><i class="asnm-fig" data-fig="${k}"></i></li>`,
  ).join("");
  const sportsCfg = Object.fromEntries(
    Object.entries(SPORTS).map(([k, [name, t, d]]) => [k, [name, t, d]]),
  );
  const configJson = JSON.stringify({ states: STATES, sports: sportsCfg }).replace(/</g, "\\u003c");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="theme-color" content="#f1ece2">
<title>Adaptive Sports Near Me | Early Access Beta</title>
<meta name="robots" content="noindex">
<meta name="description" content="Find adaptive sports programs, grants, and events near you. Preview what is inside the Adaptive Sports Near Me beta or sign in with your approved email.">
<meta property="og:title" content="Adaptive Sports Near Me">
<meta property="og:description" content="Find your place in adaptive sports. 2,200+ adaptive sports programs, grants, and events across all 50 states.">
<meta property="og:url" content="https://adaptivesportsnearme.com/">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Adaptive Sports Near Me">
<meta property="og:image" content="https://adaptivesportsnearme.com${HOME_CARD}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="Adaptive Sports Near Me: Find your place in adaptive sports. An oil-painted morning on Lauderdale Lakes with an adaptive sit-skier towed across turquoise water past a cedar dock with cheering friends. 2,200+ programs, grants and events, always free.">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:image" content="https://adaptivesportsnearme.com${HOME_CARD}">
<meta name="twitter:image:alt" content="Adaptive Sports Near Me: Find your place in adaptive sports. An oil-painted morning on Lauderdale Lakes with an adaptive sit-skier towed across turquoise water past a cedar dock with cheering friends. 2,200+ programs, grants and events, always free.">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Sofia+Sans:ital,wght@0,400..900;1,500&family=Sofia+Sans+Extra+Condensed:wght@700;900&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/beta/beta-landing.css?v=16">
<link rel="modulepreload" href="/beta/hero-world.js?v=11">
<link rel="preload" as="image" href="/beta/art/hero-cast-v1.webp?v=4" type="image/webp">
<link rel="preload" as="fetch" href="/beta/art/hero-cast-v1.json?v=4" crossorigin="anonymous">
</head>
<body>
<header class="beta-nav">
  <div class="wrap beta-nav__inner">
    <a class="beta-nav__brand" href="/">
      <img src="/app/logo.svg" alt="" width="34" height="32">
      <span>Adaptive Sports Near Me</span>
    </a>
    <nav class="beta-nav__links" aria-label="Page sections">
      <a class="beta-nav__hide-sm" href="#preview">Preview</a>
      <a class="beta-nav__hide-md" href="#inside">What&rsquo;s inside</a>
      <button type="button" class="beta-nav__cta" data-open-access>Request beta</button>
    </nav>
  </div>
</header>

<main>
  <!-- BAND 1: Living Lauderdale Lakes Hero + Beta Tester Sign-In -->
  <section class="asnm-hero" aria-labelledby="beta-title">
    <div class="asnm-hero__scene" aria-hidden="true">
      <div class="asnm-hero__canvas">
        <picture class="asnm-hero__morning">
          <source media="(max-width: 640px)" srcset="/beta/art/hero-day-v1-tall-660.webp" width="660" height="1183">
          <source media="(max-width: 1300px)" srcset="/beta/art/hero-day-v1-1280.webp" width="1280" height="714">
          <img src="/beta/art/hero-day-v1-1920.webp" width="1920" height="1072" fetchpriority="high" decoding="async" alt="">
        </picture>
        <picture class="asnm-hero__dawn">
          <source media="(max-width: 640px)" srcset="/beta/art/hero-dawn-v1-tall-660.webp" width="660" height="1183">
          <source media="(max-width: 1300px)" srcset="/beta/art/hero-dawn-v1-1280.webp" width="1280" height="714">
          <img src="/beta/art/hero-dawn-v1-1920.webp" width="1920" height="1072" decoding="async" alt="">
        </picture>
        <canvas class="asnm-hero__world" aria-hidden="true"></canvas>
      </div>
    </div>

    <div class="wrap beta-hero-grid">
      <div class="beta-hero-copy">
        <p class="asnm-hero__kicker">Early access &middot; Always free</p>
        <h1 id="beta-title" class="asnm-hero__title">Find your place in adaptive sports.</h1>
        <p class="asnm-hero__pill">A free directory of 2,200+ adaptive sports programs, grants, and events across all 50 states.</p>
        <div class="asnm-hero__actions">
          <a href="#preview" class="asnm-btn-split">Preview what&rsquo;s inside <span class="asnm-btn-split__meta">Try live</span></a>
          <button type="button" class="asnm-btn-split asnm-btn-split--paper" data-open-access>Request beta access <span class="asnm-btn-split__meta">Free</span></button>
        </div>
        <ul class="asnm-hero__emblems" aria-hidden="true">${emblemList}</ul>
      </div>

      <section class="beta-card" aria-labelledby="beta-login-title">
        <p class="beta-card__eyebrow">Approved beta testers</p>
        <h2 id="beta-login-title">Welcome, beta tester</h2>
        <p class="beta-card__lede">Enter your approved email and we will send a one-time sign-in link.</p>
        <form id="beta-login">
          <label for="email">Email address</label>
          <input id="email" name="email" type="email" autocomplete="email" placeholder="you@example.com" required>
          <button type="submit">Email me a sign-in link</button>
          <p role="status" id="status"></p>
        </form>
        <p class="beta-card__foot">
          <span>Not on the beta list yet?</span>
          <button type="button" class="beta-card__req" data-open-access>Request access</button>
        </p>
      </section>
    </div>
  </section>

  <!-- BAND 2: Interactive Directory Glimpse on 4-World Painted Plate -->
  <section class="paint-band paint-noon asnm-demo" id="preview" aria-labelledby="previewTitle">
    <div class="wrap">
      <div class="asnm-sec-head">
        <p class="asnm-eyebrow">Glimpse inside the beta</p>
        <h2 id="previewTitle" class="asnm-h2">See what&rsquo;s behind the sign-in.</h2>
        <p class="asnm-sub">Watch the real directory work, then search a city or tap a sport to try it yourself.</p>
      </div>

      <div class="asnm-plate-wrap">
        <p class="asnm-cue" hidden data-demo-enhanced>
          <span class="asnm-cue__tour">Watch it work. <span><span class="asnm-cue__wide">Click or tap inside to take over</span><span class="asnm-cue__narrow">Tap to take over</span></span></span>
          <span class="asnm-cue__live">Live preview. <span><span class="asnm-cue__wide">Search a city or pick a sport</span><span class="asnm-cue__narrow">Pick a sport</span></span></span>
        </p>
        <div class="asnm-plate" data-world="town" data-sport="">
          <div class="asnm-plate__bg" aria-hidden="true">
            <div class="asnm-plate__scenery">
              <i class="asnm-sky" data-w="lake"></i>
              <i class="asnm-sky" data-w="meadow"></i>
              <i class="asnm-sky" data-w="alpine"></i>
              <i class="asnm-sky" data-w="town"></i>
              <i class="asnm-plate__wash"></i>
              <i class="asnm-orb"></i>
              <i class="asnm-land" data-w="lake"><i class="asnm-land__far"></i><i class="asnm-land__near"></i></i>
              <i class="asnm-land" data-w="meadow"><i class="asnm-land__far"></i><i class="asnm-land__near"></i></i>
              <i class="asnm-land" data-w="alpine"><i class="asnm-land__far"></i><i class="asnm-land__near"></i></i>
              <i class="asnm-land" data-w="town"><i class="asnm-land__far"></i><i class="asnm-land__near"></i></i>
              <i class="asnm-oil"></i>
              <canvas class="asnm-plate__fx" aria-hidden="true"></canvas>
            </div>
          </div>

          <div class="asnm-win" data-win>
            <p class="asnm-win__strip">Preview running on real public examples. Sign in above to search all 2,200+ listings, or <button type="button" data-open-access>request beta access</button>.</p>
            <div class="asnm-win__bar">
              <button type="button" class="asnm-win__menu" data-win-menu aria-label="Open directory menu" aria-expanded="false" aria-controls="asnm-demo-drawer"></button>
              <span class="asnm-win__brand"><img class="asnm-win__logo" src="/app/logo-cream.svg" alt="" width="30" height="28"><span class="asnm-win__word"><span>Adaptive Sports</span> <span>Near Me</span></span></span>
              <span class="asnm-win__grow"></span>
              <a class="asnm-win__add" href="https://adapttolife.org/contact?rsn=program" target="_blank" rel="noopener">+ Add</a>
            </div>

            <div class="asnm-win__view" data-view>
              <div class="asnm-win__page" data-page>
                <form id="asnm-demo-filters" role="search" aria-label="Search preview examples">
                  <div class="asnm-hb" data-hero>
                    <div class="asnm-hb__art" aria-hidden="true">${heroFigs}</div>
                    <div class="asnm-hb__text">
                      <h3 class="asnm-hb__title"><span data-hero-title>Find your place in adaptive sports.</span></h3>
                      <p class="asnm-hb__lede">Programs, grants, and events near you. Real examples from inside the beta.</p>
                      <div class="asnm-wf" data-wf hidden data-demo-enhanced>
                        <label class="asnm-wf__label" for="asnm-demo-query">City, state, or ZIP</label>
                        <div class="asnm-wf__row" data-wf-row>
                          <input id="asnm-demo-query" name="q" type="text" placeholder="Try Chicago, Wisconsin, or skiing..." maxlength="100" autocomplete="off" spellcheck="false" enterkeyhint="search">
                          <button type="submit" class="asnm-wf__btn">Search</button>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div class="asnm-hs" role="radiogroup" aria-labelledby="asnm-pick-h" data-sports hidden data-demo-enhanced>
                    <h4 class="asnm-sh" id="asnm-pick-h">Pick a sport</h4>
                    <div class="asnm-st-rail" data-rail>${renderTiles()}</div>
                  </div>
                </form>

                <div class="asnm-res" data-res>
                  <div class="asnm-res__head">
                    <h4 class="asnm-sh asnm-res__title" id="asnm-demo-results" tabindex="-1"><span data-res-title>Examples from the directory</span></h4>
                    <div class="asnm-res__side">
                      <p class="asnm-res__chip" data-res-chip hidden></p>
                      <p class="asnm-res__status" role="status" aria-atomic="true" hidden data-demo-enhanced></p>
                    </div>
                  </div>
                  <p class="asnm-res__note" data-res-note hidden></p>
                  <ul class="asnm-rows" aria-labelledby="asnm-demo-results" role="list" data-rows>${SAMPLES.map(renderRow).join("")}</ul>
                  <div class="asnm-res__actions">
                    <button type="button" class="asnm-demo__btn" data-demo-more hidden>Show more examples</button>
                    <button type="button" class="asnm-demo__btn asnm-demo__btn--quiet" data-demo-reset hidden>Clear filters</button>
                  </div>
                  <div class="asnm-res__foot">
                    <p>Want to search all <strong>2,200+</strong> programs by ZIP code, map, grants, and events?</p>
                    <div class="asnm-res__foot-links">
                      <button type="button" class="asnm-demo__btn" data-open-access>Request beta access</button>
                      <a href="#email" class="asnm-res__signin" data-focus-signin>Beta tester sign in</a>
                    </div>
                  </div>
                </div>
              </div>
            </div>

            <div class="asnm-drawer" id="asnm-demo-drawer" data-win-drawer hidden>
              <div class="asnm-drawer__scrim" data-win-drawer-close></div>
              <nav class="asnm-drawer__panel" aria-label="Directory preview menu">
                <div class="asnm-drawer__head">
                  <span class="asnm-drawer__title">Adaptive Sports Near Me</span>
                  <button type="button" class="asnm-drawer__close" data-win-drawer-close aria-label="Close directory menu">&times;</button>
                </div>
                <div class="asnm-drawer__body">
                  <div class="asnm-drawer__sec">
                    <p class="asnm-drawer__h">Try in this preview</p>
                    <button type="button" class="asnm-drawer__item" data-drawer-act="search">
                      <span class="asnm-drawer__label">Programs near you</span>
                      <span class="asnm-drawer__sub">Search a city, state, or ZIP</span>
                    </button>
                    <button type="button" class="asnm-drawer__item" data-drawer-act="sports">
                      <span class="asnm-drawer__label">Sports</span>
                      <span class="asnm-drawer__sub">Pick a sport in the preview</span>
                    </button>
                    <button type="button" class="asnm-drawer__item" data-drawer-query="Wisconsin">
                      <span class="asnm-drawer__label">Wisconsin examples</span>
                      <span class="asnm-drawer__sub">Water skiing, basketball, and more</span>
                    </button>
                    <button type="button" class="asnm-drawer__item" data-drawer-query="Chicago">
                      <span class="asnm-drawer__label">Chicago examples</span>
                      <span class="asnm-drawer__sub">Pickleball, swimming, and more</span>
                    </button>
                    <button type="button" class="asnm-drawer__item" data-drawer-act="reset">
                      <span class="asnm-drawer__label">Show all examples</span>
                      <span class="asnm-drawer__sub">Reset search and sport filters</span>
                    </button>
                  </div>
                  <div class="asnm-drawer__sec">
                    <p class="asnm-drawer__h">Inside the full beta</p>
                    <button type="button" class="asnm-drawer__item" data-drawer-act="access">
                      <span class="asnm-drawer__row"><span class="asnm-drawer__label">Grants</span><span class="asnm-drawer__tag">Beta</span></span>
                      <span class="asnm-drawer__sub">Money for gear, travel, and fees</span>
                    </button>
                    <button type="button" class="asnm-drawer__item" data-drawer-act="access">
                      <span class="asnm-drawer__row"><span class="asnm-drawer__label">Events</span><span class="asnm-drawer__tag">Beta</span></span>
                      <span class="asnm-drawer__sub">Clinics, tryouts, games, and meetups</span>
                    </button>
                    <button type="button" class="asnm-drawer__item" data-drawer-act="access">
                      <span class="asnm-drawer__row"><span class="asnm-drawer__label">Guides</span><span class="asnm-drawer__tag">Beta</span></span>
                      <span class="asnm-drawer__sub">Getting started, and life beyond sports</span>
                    </button>
                  </div>
                </div>
                <div class="asnm-drawer__foot">
                  <button type="button" class="asnm-drawer__cta" data-drawer-act="signin">Beta tester sign in</button>
                  <button type="button" class="asnm-drawer__link" data-drawer-act="access">Request beta access</button>
                </div>
              </nav>
            </div>

            <span class="asnm-cur" data-cursor aria-hidden="true">
              <img class="asnm-cur__arrow" src="/beta/art/cursor-arrow.svg" alt="" width="22" height="22">
              <span class="asnm-cur__dot"></span>
            </span>
          </div>
          <div class="asnm-plate__fg" aria-hidden="true"><i data-w="lake"></i><i data-w="meadow"></i><i data-w="alpine"></i><i data-w="town"></i></div>
        </div>

        <p class="asnm-demo__controls" hidden data-demo-enhanced>
          <button type="button" class="asnm-tour__btn" data-tour-toggle>Play tour</button>
        </p>
      </div>

      <div class="asnm-cols">
        <div class="asnm-col">
          <h3>Search by place and sport</h3>
          <p>Type a city, state, or ZIP to see programs near you, with an interactive map and distance sort.</p>
        </div>
        <div class="asnm-col">
          <h3>Every listing shows its check date</h3>
          <p>See when each listing was last checked, then head straight to the program&rsquo;s own site.</p>
        </div>
        <div class="asnm-col">
          <h3>Always free</h3>
          <p>Free for athletes and families to search. Free for every adaptive sports program to be listed.</p>
        </div>
      </div>
    </div>
  </section>

  <!-- BAND 3: Everything Inside the Beta -->
  <section class="paint-band paint-golden paint-edge-a" id="inside" aria-labelledby="insideTitle">
    <div class="wrap">
      <div class="asnm-sec-head">
        <p class="asnm-eyebrow">Inside the full beta</p>
        <h2 id="insideTitle" class="asnm-h2">Built to get you playing.</h2>
        <p class="asnm-sub">Everything beta testers can explore once they sign in.</p>
      </div>

      <div class="asnm-bench-grid">
        <article class="asnm-card">
          <p class="asnm-card__k">Programs</p>
          <p class="asnm-card__num">2,200+</p>
          <p class="asnm-card__l">adaptive sports programs</p>
        </article>
        <article class="asnm-card">
          <p class="asnm-card__k">Reach</p>
          <p class="asnm-card__num">50</p>
          <p class="asnm-card__l">states and D.C.</p>
        </article>
        <article class="asnm-card">
          <p class="asnm-card__k">Sports</p>
          <p class="asnm-card__num">120+</p>
          <p class="asnm-card__l">adaptive sports tracked</p>
        </article>
        <article class="asnm-card">
          <p class="asnm-card__k">Cost</p>
          <p class="asnm-card__num">Free</p>
          <p class="asnm-card__l">to search and to list</p>
        </article>
      </div>

      <div class="beta-pillars">
        <article class="beta-pillar">
          <span class="beta-pillar__icon" style="--tone: #00c7b1" aria-hidden="true"><i class="asnm-fig" data-fig="waterskiing"></i></span>
          <h3>Local programs &amp; map</h3>
          <p>Find clubs, clinics, and teams near your ZIP code across water skiing, pickleball, wheelchair basketball, snow skiing, and more.</p>
        </article>
        <article class="beta-pillar">
          <span class="beta-pillar__icon" style="--tone: #f6b700" aria-hidden="true"><i class="asnm-fig" data-fig="grant"></i></span>
          <h3>Grants for gear &amp; travel</h3>
          <p>Browse funding programs that help cover sports wheelchairs, sit-skis, entry fees, and competition travel.</p>
        </article>
        <article class="beta-pillar">
          <span class="beta-pillar__icon" style="--tone: #ff5c39" aria-hidden="true"><i class="asnm-fig" data-fig="event"></i></span>
          <h3>Events &amp; sport guides</h3>
          <p>See upcoming clinics, tryouts, and adaptive tournaments, plus plain-English guides on how to get started.</p>
        </article>
      </div>
    </div>
  </section>

  <!-- BAND 4: Sunrise Close — Rising Impasto Sun + Rallying Pickleball Court -->
  <section class="paint-band paint-sunrise paint-edge-b asnm-close" id="join" aria-labelledby="closeTitle">
    <div class="wrap asnm-close-grid">
      <div>
        <p class="asnm-eyebrow">Join the beta</p>
        <h2 id="closeTitle" class="asnm-close__title">Help us<br><span>build it.</span></h2>
        <p class="asnm-close__lead">Beta testers search real programs near them and tell us what is missing or out of date. Request an invite below, or email Karen at <a href="mailto:VetsGetGoing@gmail.com?subject=Adaptive%20Sports%20Near%20Me%20beta%20access">VetsGetGoing@gmail.com</a>.</p>
        <div class="asnm-close__actions">
          <a href="https://adapttolife.org/contact?rsn=beta" target="_blank" rel="noopener" class="asnm-btn-split">Request beta access <span class="asnm-btn-split__meta">Free</span></a>
          <a href="#email" class="asnm-close__signin" data-focus-signin>Already approved? Sign in above</a>
        </div>
      </div>

      <div class="asnm-close__stage" aria-hidden="true">
        <i class="asnm-close__halo"></i>
        <div class="asnm-close__sun">
          <img src="/beta/art/asnm-sun-disc.webp" width="260" height="260" loading="lazy" decoding="async" alt="">
        </div>
        <div class="asnm-close__hills">
          <img class="asnm-close__plaque-static" src="/beta/art/asnm-court-plaque.webp" width="540" height="371" loading="lazy" decoding="async" alt="">
          <img class="asnm-close__plaque-live" src="/beta/art/asnm-court-plaque-noball.webp" width="540" height="371" loading="lazy" decoding="async" alt="">
          <i class="asnm-close__ball-shadow"></i>
          <i class="asnm-close__ball"></i>
        </div>
      </div>
    </div>
  </section>
</main>

<footer class="beta-foot">
  <div class="wrap beta-foot__inner">
    <span class="beta-foot__brand"><img src="/app/logo-cream.svg" alt="" width="26" height="24"><span>Made with <span role="img" aria-label="love">❤️</span> by <a href="https://adapttolife.org" target="_blank" rel="noopener">Adapt To Life</a>, a 501(c)(3) nonprofit. Follow along on <a href="https://www.instagram.com/adapt_to_life_org/" target="_blank" rel="noopener">Instagram</a>.</span></span>
    <div class="beta-foot__links">
      <a href="https://adapttolife.org/adaptive-sports-near-me" target="_blank" rel="noopener">About the project</a>
      <a href="https://github.com/adapttolife/adaptivesportsnearme" target="_blank" rel="noopener">Open source (MIT)</a>
    </div>
  </div>
</footer>

<div class="beta-access-dialog" id="beta-access-dialog" role="dialog" aria-modal="true" aria-labelledby="beta-access-title" hidden>
  <section class="beta-access-dialog__card">
    <h2 id="beta-access-title">Beta access is by invitation</h2>
    <p>Request beta access through Adapt To Life, or email Karen at <a href="mailto:VetsGetGoing@gmail.com">VetsGetGoing@gmail.com</a> to get added to the beta tester list.</p>
    <div class="beta-access-dialog__actions">
      <a class="beta-access-dialog__primary" href="https://adapttolife.org/contact?rsn=beta" target="_blank" rel="noopener">Request beta access</a>
      <button id="beta-access-close" type="button">Close</button>
    </div>
  </section>
</div>

${authScript}
<script type="application/json" data-demo-config>${configJson}</script>
<script src="/beta/beta-landing.js?v=21" defer></script>
</body>
</html>`;
}
