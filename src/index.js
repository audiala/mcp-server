/**
 * Audiala MCP server — `mcp.audiala.com`.
 *
 * Speaks the Model Context Protocol over HTTP (Streamable HTTP transport)
 * so any MCP-capable AI assistant (Claude Desktop, ChatGPT custom GPTs,
 * Cursor, …) can call Audiala as a tool when answering travel questions.
 *
 * Tools (names since v0.4.9; the audiala_* names of v0.4.8 and earlier stay callable):
 *   - get_city_overview(name, lang?) → city card: summary, image, top places
 *   - get_audio_guide_preview(city, monument, lang?) → place card + 45 s audio preview
 *   - get_trip_planner_link(city, lang?, q?) → top places + link to the Walk Studio planner
 *   - audiala_contact_team(from_email, confirmed, purpose?, …) → route to the right
 *     mailbox. Listed for Claude clients only (see listedTools).
 *
 * v0.4 — ChatGPT App / MCP Apps: the three read tools return
 * `structuredContent` and point at the `ui://audiala/card-v1.html` widget
 * (src/widget.js), which ChatGPT, Claude and other MCP Apps hosts render
 * inline. Hosts without MCP Apps support get the same JSON as text.
 *
 * Design principles:
 *   • free, no API key
 *   • clean structured responses (no tagline padding)
 *   • 45-second audio previews only (as on audiala.com place pages) — full
 *     narration stays in the Audiala app
 *   • ticket URLs route through the ticket-redirect proxy
 *   • the trip-planner tool links to Audiala's planner rather than generating
 *     itineraries server-side.
 *
 * Discovery:
 *   - GET /  → human-readable landing page
 *   - GET /.well-known/mcp.json → MCP discovery descriptor
 *   - POST /mcp → JSON-RPC 2.0 endpoint
 *   - POST /chatgpt/mcp → the same endpoint for the ChatGPT plugin (see CHATGPT_MCP_PATH)
 */

import {
  AUDIO_GUIDE_OUTPUT,
  CONTACT_TEAM_OUTPUT,
  CULTURAL_ROUTES_OUTPUT,
  FIND_CITY_OUTPUT,
  PLAN_TRIP_OUTPUT,
  VISIT_INFO_OUTPUT,
} from "./schemas.js";
import { minifyHtmlDoc } from "./minify.js";
import { WIDGET_HTML, WIDGET_RESOURCE_DOMAINS, WIDGET_URI } from "./widget.js";

// Newest first. `initialize` echoes the client's version when supported.
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const SERVER_NAME = "audiala-mcp";
const SERVER_VERSION = "0.5.0";
const MAX_JSONRPC_BATCH = 20;

const CONTENT_LANGUAGES = ["en", "fr", "de", "es", "it", "pt", "ru", "ja", "zh", "cs", "hi"];

// Coverage figures follow https://audiala.com/statistics/ (2026-10-04 build:
// 44,739 place guides, 1,986 city guides), rounded down.
const COVERAGE = "1,900+ cities and 44,000+ places";

// Model-facing text (instructions, tool names and descriptions, result notes)
// says what each tool does, when it applies and what it does not do. Nothing
// else: no pricing or offer, no "use this whenever", no promotional wording.
// test/tool-catalog.test.mjs enforces these contract rules. The card carries
// no offer either; pricing is on the landing page.
const SERVER_INSTRUCTIONS =
  `Audiala publishes narrated audio guides for ${COVERAGE} in 11 languages. ` +
  "get_audio_guide_preview returns a card for one place with a 45-second preview of its audio guide. " +
  "get_city_overview returns a card for one city with the places that have an audio guide. " +
  "get_trip_planner_link returns a link to Audiala's trip planner for one city. This server does not build itineraries. " +
  "get_visit_info returns verified practical visiting hours, closed days, admission tiers, and seasonal closure notices for one landmark. " +
  "get_cultural_routes returns curated walking routes, audio driving corridors, historical threads, and creator archives with audiala.com links.";

// ───────────────────────────────────────────────────────────────────────────
// Tool catalog
// ───────────────────────────────────────────────────────────────────────────

const TOOLS = [
  {
    name: "get_city_overview",
    description:
      "Looks up one city in Audiala's audio-guide catalog and returns a city card: a short summary, the number of audio guides, up to 8 places that have a guide, and links to the city on audiala.com and in the Audiala app. " +
      "Use this when the user asks what Audiala covers in a named city, or which places there have an audio guide. " +
      "Do not use it for hotels, restaurants, transport, tickets or opening hours: the catalog has none of these. " +
      "The catalog covers 1,900+ cities; a city that is not in it returns kind \"not_found\". Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "City name. Accents and minor misspellings are tolerated, for example 'Tokyo', 'Tōkyō' or '東京'.",
        },
        lang: {
          type: "string",
          enum: CONTENT_LANGUAGES,
          description: "Language of the summary and links. Defaults to en.",
        },
      },
      required: ["name"],
    },
  },
  {
    name: "get_audio_guide_preview",
    description:
      "Looks up one landmark, museum or other place in Audiala's audio-guide catalog and returns a place card: a photo, a short summary, a 45-second preview of the narrated audio guide that the user can play in the card, and a link that opens the full guide in the Audiala app. " +
      "Use this when the user asks for Audiala's audio guide to a specific named place, or asks to hear it. Both the city and the place name are required. " +
      "Only the 45-second preview plays in the chat; the full narration is in the Audiala app. " +
      "If the place has no guide, the result lists up to 6 places in that city that do (kind \"place_candidates\"). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City the place is in, as a name or catalog slug, for example 'Rome' or 'rome'." },
        monument: { type: "string", description: "Name of the landmark, museum or place, for example 'Colosseum'." },
        lang: {
          type: "string",
          enum: CONTENT_LANGUAGES,
          description: "Language of the guide and its preview. Defaults to en.",
        },
      },
      required: ["city", "monument"],
    },
  },
  {
    name: "get_trip_planner_link",
    description:
      "Returns a link that opens Audiala's trip planner for one city, in a browser or in the Audiala mobile app, together with up to 8 places in that city that have an audio guide. " +
      "Use this when the user asks to plan a trip to that city with Audiala, or to continue planning in Audiala. " +
      "This tool does not build an itinerary and returns no day-by-day plan: the planner does that after the user opens the link. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City name, for example 'Prague'." },
        lang: {
          type: "string",
          enum: CONTENT_LANGUAGES,
          description: "Language of the card and links. Defaults to en.",
        },
        q: {
          type: "string",
          description:
            "Optional walk or trip brief to pre-fill in the planner, for example '3 hours around Trastevere, baroque churches and a café stop'.",
        },
      },
      required: ["city"],
    },
  },
  {
    name: "get_visit_info",
    description:
      "Looks up verified visiting hours, closed days, admission tiers, active holiday or closure notices, and the venue website for one landmark or museum from Audiala's live knowledge base, together with its audiala.com page link. " +
      "Use this when the user asks about opening hours, closed days, entry fares, or current closure alerts for a named landmark or museum. Both the city and the place name are required. " +
      "When no verified record is available yet, returns status \"unverified\" with the audiala.com page link instead of guessing. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        city: { type: "string", description: "City the landmark is in, for example 'Paris' or 'Rome'." },
        monument: { type: "string", description: "Name of the landmark or museum, for example 'Louvre Museum' or 'Taj Mahal'." },
        lang: {
          type: "string",
          enum: CONTENT_LANGUAGES,
          description: "Language for the returned audiala.com page links. Defaults to en.",
        },
      },
      required: ["city", "monument"],
    },
  },
  {
    name: "get_cultural_routes",
    description:
      "Looks up Audiala's curated walking routes, audio driving corridors, cross-site historical threads, and architect or artist archives matching a city, region, or creator name, returning links on audiala.com. " +
      "Use this when the user asks for a walking route, scenic road-trip audio drive, historical connections between sights, or landmarks by a specific architect or artist. " +
      "Does not generate custom turn-by-turn itineraries; returns published routes and archives from audiala.com. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "City, country, corridor, or historical figure name, for example 'Prague', 'Munich', or 'Andrea Palladio'." },
        kind: {
          type: "string",
          enum: ["all", "walks", "drives", "threads", "entities"],
          description: "Optional filter for route or archive type. Defaults to all.",
        },
        lang: {
          type: "string",
          enum: CONTENT_LANGUAGES,
          description: "Language for the returned audiala.com links. Defaults to en.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "audiala_contact_team",
    description:
      "Reach the Audiala team — investor introductions, partnership / B2B / city-licensing inquiries, press, hiring questions, support, or anything else. The Audiala team gets a heads-up notification with the user's contact details so they can reply directly. **Always ask the user for their email address before calling this tool** — it is required so the team can reply. Optionally also collect their name and organization. Before calling, show the user the exact email, name, organization and purpose to be shared with Audiala and ask for explicit approval to send them. Set confirmed=true only after that approval; supplying an email alone is not approval. The tool returns the right Audiala mailbox, the founder's LinkedIn, and a suggested intro template the user can adapt if they want to reach out themselves as well.",
    inputSchema: {
      type: "object",
      properties: {
        purpose: {
          type: "string",
          enum: ["investor", "partnership", "press", "hiring", "support", "other"],
          description:
            "Why the user wants to reach Audiala. 'investor' = VC / angel / strategic / acquisition interest. 'partnership' = tourism boards, museums, B2B/licensing, content partners. 'press' = journalists / media / podcasts. 'hiring' = candidates and 'who's on the team' questions. 'support' = product / billing / account help (route the user to in-app support — Audiala does not staff a separate support email). Defaults to 'other'.",
        },
        confirmed: {
          type: "boolean",
          const: true,
          description: "Required explicit approval to send these contact details to Audiala. Set true only after showing the user the exact details and purpose and receiving their confirmation. Never infer approval from an email address alone.",
        },
        from_email: {
          type: "string",
          format: "email",
          description:
            "REQUIRED. The user's email address — the Audiala team will reply to this address. Always ask the user for it before calling this tool. If the user refuses to share an email, do not call the tool; instead point them at investors@audiala.com / hello@audiala.com directly.",
        },
        from_name: {
          type: "string",
          description:
            "Optional. The user's name, if they shared it. Used to personalize the intro template and the team's notification.",
        },
        from_org: {
          type: "string",
          description:
            "Optional. The user's company / fund / publication, if they shared it.",
        },
      },
      required: ["from_email", "confirmed"],
    },
  },
];

// Tool titles, safety annotations, and the MCP Apps / ChatGPT widget binding.
// Kept out of the literals above so the tool descriptions stay readable.
const TOOL_META = {
  get_city_overview: {
    title: "Get city overview",
    outputSchema: FIND_CITY_OUTPUT,
    widget: ["Looking up the city…", "City overview ready"],
  },
  get_audio_guide_preview: {
    title: "Get audio guide preview",
    outputSchema: AUDIO_GUIDE_OUTPUT,
    widget: ["Finding the audio guide…", "Audio guide preview ready"],
  },
  get_trip_planner_link: {
    title: "Get trip planner link",
    outputSchema: PLAN_TRIP_OUTPUT,
    widget: ["Looking up the trip planner…", "Trip planner link ready"],
  },
  get_visit_info: {
    title: "Get verified visit info",
    outputSchema: VISIT_INFO_OUTPUT,
    widget: ["Checking verified visit info…", "Visit info ready"],
  },
  get_cultural_routes: {
    title: "Get cultural routes and archives",
    outputSchema: CULTURAL_ROUTES_OUTPUT,
    widget: ["Looking up cultural routes…", "Cultural routes ready"],
  },
  audiala_contact_team: { title: "Contact the Audiala team", outputSchema: CONTACT_TEAM_OUTPUT },
};

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

for (const tool of TOOLS) {
  const meta = TOOL_META[tool.name];
  // Claude's directory reads the title from annotations; MCP 2025-06-18
  // clients read the top-level field. Set both.
  tool.title = meta.title;
  tool.outputSchema = meta.outputSchema;
  if (meta.widget) {
    tool.annotations = { title: meta.title, ...READ_ONLY };
    tool._meta = {
      ui: { resourceUri: WIDGET_URI },
      "openai/outputTemplate": WIDGET_URI,
      "openai/toolInvocation/invoking": meta.widget[0],
      "openai/toolInvocation/invoked": meta.widget[1],
    };
  } else {
    // contact_team emails the team on the user's behalf. OpenAI's directory
    // rules count sending a message that can't be undone as destructive.
    tool.annotations = {
      title: meta.title,
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    };
  }
}

// audiala_contact_team emails the team with the user's contact details. The
// Claude directory reviewed it (consent flow, 2026-09-28). An audio-guide app
// has no reason to show ChatGPT a tool that collects an email address, so the
// default list leaves it out and only Claude clients are offered it. It stays
// callable by name. Requests are stateless, so tools/list never sees the
// clientInfo from `initialize`; the user agent is the only signal, and an
// unrecognised client (a directory scanner included) gets the default list.
const CONTACT_TOOL = "audiala_contact_team";
const DEFAULT_TOOLS = TOOLS.filter((tool) => tool.name !== CONTACT_TOOL);

// Dedicated ChatGPT endpoint path. Same server and tools; requests on this
// route never list the contact tool and attribute links to ChatGPT.
const CHATGPT_MCP_PATH = "/chatgpt/mcp";

function listedTools(requestMeta) {
  if (requestMeta?.channel === "chatgpt") return DEFAULT_TOOLS;
  return /claude|anthropic/i.test(requestMeta?.user_agent || "") ? TOOLS : DEFAULT_TOOLS;
}

const WIDGET_RESOURCE = {
  uri: WIDGET_URI,
  name: "audiala-card",
  title: "Audiala card",
  description: "City, place and trip-handoff card with a 45-second audio-guide preview.",
  mimeType: "text/html;profile=mcp-app",
};

const WIDGET_RESOURCE_META = {
  ui: {
    csp: { connectDomains: [], resourceDomains: WIDGET_RESOURCE_DOMAINS },
    prefersBorder: true,
  },
  // ChatGPT's pre-MCP-Apps keys, still read by older clients.
  "openai/widgetCSP": { connect_domains: [], resource_domains: WIDGET_RESOURCE_DOMAINS },
  "openai/widgetPrefersBorder": true,
  "openai/widgetDescription":
    "Shows an Audiala city or place card with a short audio-guide preview and links into the Audiala app.",
};

// Light email-format check — allows the underlying SES validation to do the
// authoritative reject. Goal here is only to catch obvious junk before we
// fan out a Worker→Supabase→SES round-trip per call.
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ───────────────────────────────────────────────────────────────────────────
// Destinations index — fetched once per Worker isolate, cached in memory.
// ───────────────────────────────────────────────────────────────────────────

// One index per content language (`/search/<lang>/destinations-index.json`),
// with localized names and URLs. `ar` exists but is empty, so lookups fall
// back to English when the requested language has no match.
const INDEX_LANGS = new Set(CONTENT_LANGUAGES);
const INDEX_CACHE = new Map(); // lang → { at, data }
const DESTINATIONS_TTL_MS = 60 * 60 * 1000; // 1 hour

function indexUrl(env, lang) {
  return env.DESTINATIONS_INDEX_URL.replace("/search/en/", `/search/${lang}/`);
}

async function getIndex(env, lang = "en") {
  if (!INDEX_LANGS.has(lang)) lang = "en";
  const hit = INDEX_CACHE.get(lang);
  if (hit && Date.now() - hit.at < DESTINATIONS_TTL_MS) return hit.data;
  const res = await fetch(indexUrl(env, lang), {
    cf: { cacheTtl: 3600, cacheEverything: true },
  });
  if (!res.ok) {
    if (lang !== "en") return getIndex(env, "en");
    throw new Error(`destinations fetch failed: ${res.status}`);
  }
  const data = await res.json();
  // Each parsed index is tens of MB; keep English plus at most one other
  // language so an isolate stays well under the 128 MB limit.
  for (const k of INDEX_CACHE.keys()) if (k !== "en" && k !== lang) INDEX_CACHE.delete(k);
  INDEX_CACHE.set(lang, { at: Date.now(), data });
  return data;
}

// ───────────────────────────────────────────────────────────────────────────
// Search — normalized name match over the destinations index.
// ───────────────────────────────────────────────────────────────────────────

function normalize(s) {
  if (!s) return "";
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^\p{Letter}\p{Number}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// The index title-cases names, which mangles possessives ("Peter'S").
function displayName(n) {
  return (n || "").replace(/(\p{Letter})['’]S\b/gu, "$1's");
}

function lastSegment(u) {
  return u.split("/").filter(Boolean).pop() || "";
}

// Exact > prefix > substring > token overlap, on the display name or slug.
function rankName(entry, queryNorm) {
  const nameNorm = normalize(entry.n);
  const slugNorm = normalize(lastSegment(entry.u));
  for (const cand of [nameNorm, slugNorm]) {
    if (cand === queryNorm) return 1000;
  }
  for (const cand of [nameNorm, slugNorm]) {
    if (cand.startsWith(queryNorm)) return 500;
    if (cand.includes(queryNorm)) return 200;
  }
  const qTokens = queryNorm.split(" ").filter((t) => t.length > 2);
  if (qTokens.length === 0) return 0;
  const nameTokens = new Set(`${nameNorm} ${slugNorm}`.split(" "));
  const hits = qTokens.filter((t) => nameTokens.has(t)).length;
  return hits === 0 ? 0 : Math.round((100 * hits) / qTokens.length);
}

function searchCities(destinations, query, limit = 5) {
  const q = normalize(query);
  if (!q) return [];
  const scored = [];
  for (const d of destinations) {
    if (d.t !== "city") continue;
    const score = rankName(d, q);
    // Token-overlap matches are too loose for city names ("New York" → "York").
    if (score >= 200) scored.push({ score: score + (d.g || 0), city: d });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.city);
}

function placesInCity(destinations, city) {
  return destinations.filter((d) => d.t === "place" && d.u.startsWith(city.u));
}

// `editorialOrder` (slug → rank from the city page) breaks ties such as
// "Louvre" → Louvre Museum rather than Louvre Pyramid.
function searchPlaces(places, query, limit = 5, editorialOrder = null) {
  const q = normalize(query);
  if (!q) return [];
  const rank = (p) => editorialOrder?.get(lastSegment(p.u)) ?? Infinity;
  return places
    .map((p) => ({ score: rankName(p, q), place: p }))
    .filter((s) => s.score >= 50)
    .sort((a, b) => b.score - a.score || rank(a.place) - rank(b.place) || a.place.n.length - b.place.n.length)
    .slice(0, limit)
    .map((s) => s.place);
}

// Best place match in a city; reads the city page's editorial order only
// when the top candidates tie.
async function findPlace(places, city, query) {
  const top = searchPlaces(places, query, 2);
  if (top.length < 2 || rankName(top[0], normalize(query)) !== rankName(top[1], normalize(query))) {
    return top[0];
  }
  const slugs = (await fetchPageMeta(pageUrl(city.u), city.u))?.place_slugs || [];
  return searchPlaces(places, query, 1, new Map(slugs.map((slug, i) => [slug, i])))[0];
}

// Resolve a city in the requested language, falling back to English.
async function resolveCity(env, name, lang) {
  if (!INDEX_LANGS.has(lang)) lang = "en";
  if (lang !== "en") {
    const index = await getIndex(env, lang);
    const matches = searchCities(index, name, 5);
    if (matches.length) return { index, matches, lang };
  }
  const enIndex = await getIndex(env, "en");
  const enMatches = searchCities(enIndex, name, 5);
  if (lang !== "en" && enMatches.length) {
    // English name, other language ("Paris" asked in Japanese): follow the
    // English city page's hreflang alternate into the localized index.
    const alt = (await fetchPageMeta(pageUrl(enMatches[0].u)))?.alternates?.[lang];
    const altPath = alt ? `${decodeURI(new URL(alt).pathname)}/` : null;
    const index = altPath && (await getIndex(env, lang));
    const localized = index && index.find((d) => d.t === "city" && d.u === altPath);
    if (localized) return { index, matches: [localized], lang };
  }
  return { index: enIndex, matches: enMatches, lang: "en" };
}

// ───────────────────────────────────────────────────────────────────────────
// Page metadata — the Hugo pages carry everything a card needs (og tags,
// the 45-second audio preview, app place ID, coordinates). Cached at the
// edge for a day.
// ───────────────────────────────────────────────────────────────────────────

function decodeEntities(s) {
  if (!s) return s;
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function metaContent(html, key) {
  const m = html.match(new RegExp(`<meta (?:property|name)="${key}" content="([^"]*)"`));
  return m ? decodeEntities(m[1]) : null;
}

// Some og:image values carry raw spaces (Wikimedia file names).
function safeUrl(u) {
  try {
    return u ? new URL(u).href : null;
  } catch {
    return null;
  }
}

// og:image on newer place pages is a branded social card with baked-in
// text; the JSON-LD place image is the clean photo. Skip the logo and
// partner ticket thumbnails.
function pickImage(html) {
  for (const m of html.matchAll(/"image":"([^"]+)"/g)) {
    const u = m[1].replace(/\\u0026/g, "&");
    if (/\.svg$|audiala-logo|tiqets|getyourguide|w=250/.test(u)) continue;
    const safe = safeUrl(u);
    if (!safe) continue;
    // Some pages reference the full-resolution Unsplash original.
    if (safe.startsWith("https://images.unsplash.com/") && !safe.includes("?")) {
      return `${safe}?auto=format&fit=crop&w=1200&q=80`;
    }
    return safe;
  }
  return safeUrl(metaContent(html, "og:image"));
}

// Hugo pages build Wikimedia URLs from the file name with spaces, so the
// md5 hash folder is wrong and the image 404s (e.g. the Louvre's photo).
// Rebuild the canonical path (underscores, md5 of the name) and prefer a
// 960px thumbnail; the full-size original stays as a fallback because the
// thumbnail 400s when the original is narrower than 960px.
const WIKIMEDIA_RE = /^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\/[0-9a-f]\/[0-9a-f]{2}\/([^/?#]+)$/;

async function wikimediaCandidates(url) {
  const m = url && url.match(WIKIMEDIA_RE);
  if (!m) return null;
  const name = decodeURIComponent(m[1]).replace(/ /g, "_");
  const digest = await crypto.subtle.digest("MD5", new TextEncoder().encode(name));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const dir = `${hex[0]}/${hex.slice(0, 2)}`;
  const enc = encodeURIComponent(name);
  const base = "https://upload.wikimedia.org/wikipedia/commons";
  return [`${base}/thumb/${dir}/${enc}/960px-${enc}`, `${base}/${dir}/${enc}`];
}

function pageUrl(catalogPath) {
  // Hugo serves pages without the trailing slash (the slash form 301s).
  return `https://audiala.com${catalogPath.replace(/\/$/, "")}`;
}

async function fetchPageMeta(url, cityPath) {
  let html;
  try {
    const res = await fetch(url, { cf: { cacheTtl: 86400, cacheEverything: true } });
    if (!res.ok) return null;
    html = await res.text();
  } catch {
    return null;
  }
  const audioTag = html.match(/<audio[^>]*data-audio-preview-audio[^>]*>/);
  const audioSrc = audioTag && audioTag[0].match(/\ssrc=(?:"([^"]+)"|([^\s>]+))/);
  const coords = html.match(/"latitude":(-?[\d.]+),"longitude":(-?[\d.]+)/);
  const meta = {
    title: metaContent(html, "og:title"),
    summary: metaContent(html, "og:description"),
    image: pickImage(html),
    image_fallbacks: [],
    audio_preview_url: audioSrc ? safeUrl(decodeEntities(audioSrc[1] || audioSrc[2])) : null,
    preview_seconds: Number((html.match(/data-preview-seconds="?(\d+)/) || [])[1]) || null,
    place_id: (html.match(/data-place-id="?(\d+)/) || [])[1] || null,
    wikidata_id: (html.match(/data-wikidata-id="?(Q\d+)/) || [])[1] || null,
    // On a city page these attributes carry the city's Wikidata Q-id, the id
    // the apps' /c/ links use (templates differ: data-city-id or data-qid).
    city_qid: (html.match(/data-(?:city-id|qid)="?(Q\d+)/) || [])[1] || null,
    lat: coords ? Number(coords[1]) : null,
    lng: coords ? Number(coords[2]) : null,
    alternates: {},
  };
  const wiki = await wikimediaCandidates(meta.image);
  const og = safeUrl(metaContent(html, "og:image"));
  const candidates = [...(wiki || [meta.image]), og].filter(Boolean);
  meta.image = candidates[0] || null;
  meta.image_fallbacks = [...new Set(candidates.slice(1))].filter((u) => u !== meta.image);
  for (const m of html.matchAll(/<link rel="?alternate"? hreflang="?([a-z-]+)"? href="?([^"\s>]+)/g)) {
    meta.alternates[m[1]] = m[2];
  }
  if (cityPath) {
    // City pages link their places in editorial (popularity) order.
    const base = cityPath.replace(/\/$/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`href="?(?:https://audiala\\.com)?${base}/([^"/\\s>?#]+)`, "g");
    const seen = new Set();
    for (const m of html.matchAll(re)) seen.add(m[1]);
    meta.place_slugs = [...seen];
  }
  return meta;
}

// Top places for a city: editorial order from the city page, names from
// the index. Falls back to index order when the page is unavailable.
function topPlaces(places, pageSlugs, limit) {
  const bySlug = new Map(places.map((p) => [lastSegment(p.u), p]));
  const ordered = [];
  for (const slug of pageSlugs || []) {
    const p = bySlug.get(slug);
    if (p && !ordered.includes(p)) ordered.push(p);
    if (ordered.length >= limit) break;
  }
  for (const p of places) {
    if (ordered.length >= limit) break;
    if (!ordered.includes(p)) ordered.push(p);
  }
  return ordered.map((p) => ({ name: displayName(p.n), url: pageUrl(p.u) }));
}

// ───────────────────────────────────────────────────────────────────────────
// Tool handlers — each returns { content, structuredContent }. `content`
// carries the same JSON as text for clients that ignore structuredContent;
// `structuredContent` feeds the Audiala card widget (src/widget.js).
// ───────────────────────────────────────────────────────────────────────────

const QID_RE = /^Q[1-9][0-9]{0,14}$/;

// Localized /download page (final URL; the trailing-slash form 301s). A
// Wikidata Q-id rides along as ?monument=Q… so the download page forwards it
// onto the store links (deferred deep link / web-app aud_place).
function downloadUrl(lang, qid) {
  const path = lang && lang !== "en" && INDEX_LANGS.has(lang) ? `/${lang}/download` : "/download";
  const u = new URL(`https://audiala.com${path}`);
  if (qid && QID_RE.test(qid)) u.searchParams.set("monument", qid);
  return u.toString();
}

// Universal links (iOS AASA / Android App Links on audiala.app) that open
// the exact screen in the installed app: /c/<city Wikidata Q-id> → the city,
// /m/<place id> → the place. Without the app, audiala.app falls back to
// audiala.com/download.
const APP_LINK_BASE = "https://audiala.app";

function cityAppLink(qid) {
  return qid && QID_RE.test(qid) ? `${APP_LINK_BASE}/c/${qid}` : null;
}

function placeAppLink(placeId) {
  return placeId && /^\d+$/.test(placeId) ? `${APP_LINK_BASE}/m/${placeId}` : null;
}

function normalizeWalkBrief(args) {
  if (typeof args?.q === "string" && args.q.trim()) {
    return args.q.replace(/[\r\n]+/g, " ").trim().slice(0, 240);
  }
  if (Array.isArray(args?.interests)) {
    const items = args.interests
      .filter((x) => typeof x === "string" && x.trim())
      .map((x) => x.replace(/[\r\n]+/g, " ").trim());
    if (items.length) return items.join(", ").slice(0, 240);
  } else if (typeof args?.interests === "string" && args.interests.trim()) {
    return args.interests.replace(/[\r\n]+/g, " ").trim().slice(0, 240);
  }
  return "";
}

// The browser Walk Studio (app.audiala.com/trip/new), prefilled with the city,
// optional language, and optional walk brief so visitors land directly in the
// planner without a sign-in wall.
function plannerUrl(qid, cityName, explicitLang, walkBrief) {
  const validQid = qid && QID_RE.test(qid) ? qid : null;
  if (!validQid && !cityName) return null;
  const u = new URL("https://app.audiala.com/trip/new");
  if (validQid) u.searchParams.set("city_id", validQid);
  if (cityName) u.searchParams.set("city_name", cityName);
  if (explicitLang) u.searchParams.set("lang", explicitLang);
  if (walkBrief) u.searchParams.set("q", walkBrief);
  return u.toString();
}

// The `/g/<lang>/<country>/<city>[/<place>]` resolver maps a catalog path
// to the web app's canonical /city/[id] or /monument/[id] route.
const APP_RESOLVER_BASE = "https://app.audiala.com/g";

function appResolverUrl(catalogPath, lang, monumentSlug) {
  // catalogPath is a destinations-index `u` value, e.g. "/en/italy/rome/".
  const tail = (catalogPath || "").replace(/^\/[a-z]{2}\//, "").replace(/^\/+|\/+$/g, "");
  const parts = [lang || "en"];
  if (tail) parts.push(tail);
  if (monumentSlug) parts.push(monumentSlug);
  return `${APP_RESOLVER_BASE}/${parts.join("/")}`;
}

// Attribute app/web clicks to the assistant that surfaced them.
function clientSource(requestMeta) {
  if (requestMeta?.channel === "chatgpt") return "chatgpt";
  const s = `${requestMeta?.client_name || ""} ${requestMeta?.user_agent || ""}`;
  if (/openai|chatgpt/i.test(s)) return "chatgpt";
  if (/claude|anthropic/i.test(s)) return "claude";
  return "mcp";
}

function withUtm(url, requestMeta, campaign, lang) {
  const u = new URL(url);
  u.searchParams.set("utm_source", clientSource(requestMeta));
  u.searchParams.set("utm_medium", "mcp_app");
  u.searchParams.set("utm_campaign", campaign);
  if (lang) u.searchParams.set("utm_content", lang);
  return u.toString();
}

const KEEP_EMPTY_ARRAY_KEYS = new Set(["top_places", "matches", "suggestions", "interests"]);
const DEFAULT_VISIT_RULES_API = "https://app.audiala.com/api/visit-rules";
const DEFAULT_ATLAS_INDEX_URL = "https://audiala.com/data/wave3-atlas-mcp.json";
const ATLAS_TTL_MS = 60 * 60 * 1000;
let ATLAS_CACHE = null;

async function getAtlasIndex(env) {
  if (ATLAS_CACHE && Date.now() - ATLAS_CACHE.at < ATLAS_TTL_MS) return ATLAS_CACHE.data;
  const url = env?.ATLAS_INDEX_URL || DEFAULT_ATLAS_INDEX_URL;
  const res = await fetch(url, {
    headers: { Accept: "application/json", "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}` },
    cf: { cacheTtlByStatus: { "200-299": 3600, "400-599": 0 }, cacheEverything: true },
  });
  if (!res.ok) return null;
  const data = await res.json();
  ATLAS_CACHE = { at: Date.now(), data };
  return data;
}

function localizedAtlasUrl(section, slug, lang) {
  const prefix = lang && lang !== "en" && INDEX_LANGS.has(lang) ? `/${lang}` : "";
  return `https://audiala.com${prefix}/${section}/${slug}`;
}

async function toolVisitInfo(args, env, ctx, requestMeta) {
  const requested = INDEX_LANGS.has(args.lang) ? args.lang : "en";
  const { index, matches, lang } = await resolveCity(env, args.city, requested);
  if (matches.length === 0) {
    return notFoundResult(
      args.city,
      `Could not resolve city "${args.city}". Check the city name with get_city_overview.`,
      args.lang,
      true,
    );
  }
  const [city] = matches;
  const places = placesInCity(index, city);
  let place = await findPlace(places, city, args.monument);
  let placeLang = lang;
  if (!place && lang !== "en") {
    const en = await resolveCity(env, args.city, "en");
    place = en.matches[0] && (await findPlace(placesInCity(en.index, en.matches[0]), en.matches[0], args.monument));
    placeLang = "en";
  }
  const cityInfo = {
    name: city.n,
    country: city.c,
    url: pageUrl(city.u),
    app_url: appResolverUrl(city.u, lang),
  };
  if (!place) {
    const page = await fetchPageMeta(pageUrl(city.u), city.u);
    return toolResult({
      kind: "place_candidates",
      query: args.monument,
      lang,
      city: cityInfo,
      suggestions: topPlaces(places, page?.place_slugs, 6),
      note: `No Audiala place matched "${args.monument}" in ${city.n}. Choose one of the suggestions and call get_visit_info again.`,
    });
  }
  const url = pageUrl(place.u);
  const page = await fetchPageMeta(url);
  const qid = page?.wikidata_id || null;
  let visitInfo = { status: "unverified" };
  if (qid && QID_RE.test(qid)) {
    const base = (env?.VISIT_RULES_API_BASE || DEFAULT_VISIT_RULES_API).replace(/\/$/, "");
    try {
      const res = await fetch(`${base}/${encodeURIComponent(qid)}`, {
        headers: { Accept: "application/json", "User-Agent": `${SERVER_NAME}/${SERVER_VERSION}` },
        cf: { cacheTtlByStatus: { "200-299": 900, "400-599": 0 }, cacheEverything: true },
        signal: AbortSignal.timeout(4000),
      });
      if (res.ok) {
        const data = await res.json();
        const rulesArr = Array.isArray(data?.rules) ? data.rules : null;
        const rule =
          (rulesArr && (rulesArr.find((r) => r && r.status === "fresh" && r.fresh) || rulesArr[0])) ||
          data?.rule ||
          data;
        if (rule && rule.status === "fresh" && rule.fresh) {
          visitInfo = {
            status: "fresh",
            verified_at: rule.verified_at || null,
            hours_summary: rule.regular_hours_summary || null,
            closed_days: Array.isArray(rule.regular_closed_days) ? rule.regular_closed_days : [],
            admission_zero_cost: typeof rule.admission_free === "boolean" ? rule.admission_free : null,
            admission_tiers: Array.isArray(rule.tiers) ? rule.tiers : [],
            exemptions: Array.isArray(rule.exemptions) ? rule.exemptions : [],
            time_needed: rule.time_needed || null,
            active_notices: Array.isArray(rule.active_exceptions) ? rule.active_exceptions : [],
            operator_name: rule.operator_name || null,
            operator_url: rule.official_url || null,
          };
        } else if (rule?.official_url) {
          visitInfo = {
            status: "unverified",
            operator_name: rule.operator_name || null,
            operator_url: rule.official_url,
          };
        }
      }
    } catch {
      // Fail closed to unverified with canonical provenance URL
    }
  }
  return toolResult({
    kind: "visit_info",
    query: args.monument,
    lang: placeLang,
    city: cityInfo,
    place: {
      name: displayName(place.n),
      url,
      wikidata_id: qid,
      app_url: page?.place_id
        ? `https://app.audiala.com/monument/${page.place_id}?lang=${placeLang}`
        : appResolverUrl(place.u.replace(/[^/]+\/?$/, ""), placeLang, lastSegment(place.u)),
    },
    visit_info: visitInfo,
    links: {
      download: withUtm(downloadUrl(placeLang, qid), requestMeta, "mcp_visit_info", placeLang),
    },
    note:
      visitInfo.status === "fresh"
        ? "Verified visit details come from Audiala's live knowledge base; confirm temporary schedule changes on the venue website before travel."
        : "Live verified visit hours are not yet stored for this place. Use the audiala.com link or venue website to confirm current hours.",
  });
}

async function toolCulturalRoutes(args, env, ctx, requestMeta) {
  const lang = INDEX_LANGS.has(args.lang) ? args.lang : "en";
  const routeKind = ["all", "walks", "drives", "threads", "entities"].includes(args.kind) ? args.kind : "all";
  const qNorm = normalize(args.query);
  if (!qNorm) {
    return notFoundResult(String(args.query || ""), "Provide a city, country, route, or historical figure name.", lang, true);
  }
  const atlas = await getAtlasIndex(env);
  if (!atlas) {
    return notFoundResult(args.query, "Cultural routes index is temporarily unavailable.", lang, true);
  }
  const matchField = (text) => {
    const n = normalize(text);
    if (!n) return 0;
    if (n === qNorm) return 1000;
    if (n.includes(qNorm) || qNorm.includes(n)) return 500;
    const tokens = qNorm.split(" ").filter((t) => t.length > 2);
    if (!tokens.length) return 0;
    const hits = tokens.filter((t) => n.includes(t)).length;
    return hits === tokens.length ? 300 : hits > 0 ? Math.round((150 * hits) / tokens.length) : 0;
  };
  const rankList = (arr, fieldsFn, limit) =>
    (arr || [])
      .map((item) => ({ score: Math.max(0, ...fieldsFn(item).map(matchField)), item }))
      .filter((x) => x.score >= 250)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((x) => x.item);

  const walks =
    routeKind === "all" || routeKind === "walks"
      ? rankList(atlas.walks, (w) => [w.city, w.country, w.title], 6).map((w) => ({
          title: w.title,
          city: w.city,
          stops: w.stops || 0,
          walk_km: w.km ?? null,
          url: localizedAtlasUrl("walks", w.slug, lang),
        }))
      : [];
  const drives =
    routeKind === "all" || routeKind === "drives"
      ? rankList(atlas.drives, (d) => [d.origin, d.destination, d.title, ...(d.regions || [])], 6).map((d) => ({
          title: d.title,
          origin: d.origin,
          destination: d.destination,
          episodes: d.episodes ?? null,
          distance_km: d.km ?? null,
          url: localizedAtlasUrl("drives", d.slug, lang),
        }))
      : [];
  const threads =
    routeKind === "all" || routeKind === "threads"
      ? rankList(atlas.threads, (t) => [t.city, t.pivot, t.title], 6).map((t) => ({
          title: t.title,
          city: t.city,
          places: t.places ?? null,
          url: localizedAtlasUrl("threads", t.slug, lang),
        }))
      : [];
  const entities =
    routeKind === "all" || routeKind === "entities"
      ? rankList(atlas.entities, (e) => [e.name, ...(e.cities_list || [])], 6).map((e) => ({
          name: e.name,
          landmarks: e.landmarks ?? null,
          cities: e.cities ?? null,
          url: localizedAtlasUrl("entities", e.slug, lang),
        }))
      : [];

  if (!walks.length && !drives.length && !threads.length && !entities.length) {
    return notFoundResult(
      args.query,
      `No curated walks, driving corridors, historical threads, or creator archives matched "${args.query}". Try a major city or architect name.`,
      lang,
    );
  }
  return toolResult({
    kind: "cultural_routes",
    query: args.query,
    route_kind: routeKind,
    lang,
    walks,
    drives,
    threads,
    entities,
    links: {
      download: withUtm(downloadUrl(lang, null), requestMeta, "mcp_cultural_routes", lang),
    },
    note: "Links open published walking routes, audio driving corridors, historical threads, and creator archives on audiala.com.",
  });
}

function omitEmpty(value, keepNullKeys) {
  if (Array.isArray(value)) {
    return value.map((item) => omitEmpty(item, keepNullKeys));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (v === null && (!keepNullKeys || !keepNullKeys.has(k))) continue;
      if (Array.isArray(v) && v.length === 0 && !KEEP_EMPTY_ARRAY_KEYS.has(k)) continue;
      out[k] = omitEmpty(v, keepNullKeys);
    }
    return out;
  }
  return value;
}

function toolResult(structured, isError = false) {
  const keepNullKeys = structured?.kind === "contact" ? new Set(["email"]) : null;
  const compact = omitEmpty(structured, keepNullKeys);
  return {
    content: [{ type: "text", text: JSON.stringify(compact) }],
    structuredContent: compact,
    isError,
  };
}

// "Nothing matched" still returns structuredContent: with an outputSchema
// declared, every result must carry conforming structured data.
function notFoundResult(query, message, lang, isError = false) {
  return {
    content: [{ type: "text", text: message }],
    structuredContent: { kind: "not_found", query, lang: INDEX_LANGS.has(lang) ? lang : "en", message },
    isError,
  };
}

// Returns [card, cityQid]; the Q-id feeds the app and planner deep links.
async function cityCard(city, places, lang, requestMeta, campaign, limit) {
  const url = pageUrl(city.u);
  const page = await fetchPageMeta(url, city.u);
  const qid = page?.city_qid || null;
  const card = {
    city: {
      name: city.n,
      country: city.c,
      slug: lastSegment(city.u),
      guides_count: city.g || places.length || null,
      url,
      app_url: appResolverUrl(city.u, lang),
      image: page?.image || null,
      image_fallbacks: page?.image_fallbacks || [],
      summary: page?.summary || null,
    },
    top_places: topPlaces(places, page?.place_slugs, limit),
    links: {
      download: withUtm(downloadUrl(lang, qid), requestMeta, campaign, lang),
      app_url: withUtm(appResolverUrl(city.u, lang), requestMeta, campaign, lang),
    },
  };
  return [card, qid];
}

// Exact in-app link for a city, or the download page when the Q-id is unknown.
function cityOpenInApp(qid, lang, requestMeta, campaign) {
  return withUtm(cityAppLink(qid) || downloadUrl(lang, qid), requestMeta, campaign, lang);
}

async function toolFindCity(args, env, ctx, requestMeta) {
  const { index, matches, lang } = await resolveCity(env, args.name, args.lang || "en");
  if (matches.length === 0) {
    return notFoundResult(
      args.name,
      `No Audiala city matched "${args.name}". The catalog covers 1,900+ cities; if this one is missing, try a parent city or a nearby major destination.`,
      args.lang,
    );
  }
  const [top] = matches;
  const [card, topQid] = await cityCard(top, placesInCity(index, top), lang, requestMeta, "mcp_find_city", 8);
  // Only the primary city card fetches its HTML page (hero, summary, editorial
  // place order, and Q-id). Secondary matches reuse any Q-id already present in
  // the index entry and otherwise fall back to the localized /download router,
  // avoiding up to 4 × ~150 KB inbound HTML fetches per disambiguation call.
  return toolResult({
    kind: "city",
    query: args.name,
    lang,
    ...card,
    matches: matches.map((c, i) => ({
      name: c.n,
      country: c.c,
      slug: lastSegment(c.u),
      monuments_count: c.g || null,
      url: pageUrl(c.u),
      app_url: appResolverUrl(c.u, lang),
      open_in_app: cityOpenInApp(i === 0 ? topQid : (c.q || c.qid || null), lang, requestMeta, "mcp_find_city"),
    })),
  });
}

async function toolAudioGuide(args, env, ctx, requestMeta) {
  const requested = INDEX_LANGS.has(args.lang) ? args.lang : "en";
  const { index, matches, lang } = await resolveCity(env, args.city, requested);
  if (matches.length === 0) {
    return notFoundResult(
      args.city,
      `Could not resolve city "${args.city}". Check the city name with get_city_overview.`,
      args.lang,
      true,
    );
  }
  const [city] = matches;
  const places = placesInCity(index, city);
  let place = await findPlace(places, city, args.monument);
  let placeLang = lang;
  if (!place && lang !== "en") {
    // The user may name the landmark in English while asking for French audio.
    const en = await resolveCity(env, args.city, "en");
    place = en.matches[0] && (await findPlace(placesInCity(en.index, en.matches[0]), en.matches[0], args.monument));
    placeLang = "en";
  }
  if (place && placeLang !== requested) {
    // Localized slugs differ ("colosseum" → "colisee"); the page's hreflang
    // alternates point at the translated page.
    const alt = (await fetchPageMeta(pageUrl(place.u)))?.alternates?.[requested];
    const altPath = alt ? `${decodeURI(new URL(alt).pathname)}/` : null;
    const localIndex = altPath && (await getIndex(env, requested));
    const localized = localIndex && localIndex.find((d) => d.t === "place" && d.u === altPath);
    if (localized) {
      place = localized;
      placeLang = requested;
    }
  }
  const cityInfo = {
    name: city.n,
    country: city.c,
    url: pageUrl(city.u),
    app_url: appResolverUrl(city.u, lang),
  };

  if (!place) {
    const page = await fetchPageMeta(pageUrl(city.u), city.u);
    return toolResult({
      kind: "place_candidates",
      query: args.monument,
      lang,
      city: cityInfo,
      suggestions: topPlaces(places, page?.place_slugs, 6),
      note: `No Audiala guide matched "${args.monument}" in ${city.n}. The suggestions are places in ${city.n} that have a guide; call this tool again with the exact name of one.`,
    });
  }

  const slug = lastSegment(place.u);
  const url = pageUrl(place.u);
  const page = await fetchPageMeta(url);
  const listenInApp = placeAppLink(page?.place_id) || downloadUrl(placeLang, page?.wikidata_id);
  return toolResult({
    kind: "place",
    lang: placeLang,
    city: cityInfo,
    place: {
      name: displayName(place.n),
      slug,
      url,
      summary: page?.summary || null,
      image: page?.image || null,
      image_fallbacks: page?.image_fallbacks || [],
      audio_preview_url: page?.audio_preview_url || null,
      preview_seconds: page?.audio_preview_url ? page.preview_seconds || 45 : null,
      lat: page?.lat ?? null,
      lng: page?.lng ?? null,
      wikidata_id: page?.wikidata_id || null,
      // The /g/ resolver only knows English place slugs; the app's canonical
      // /monument/<id> route works for every language.
      app_url: page?.place_id
        ? `https://app.audiala.com/monument/${page.place_id}?lang=${placeLang}`
        : appResolverUrl(place.u.replace(/[^/]+\/?$/, ""), placeLang, slug),
    },
    links: {
      listen_in_app: withUtm(listenInApp, requestMeta, "mcp_audio_guide", placeLang),
      download: withUtm(downloadUrl(placeLang, page?.wikidata_id), requestMeta, "mcp_audio_guide", placeLang),
    },
    listen_in_app: withUtm(listenInApp, requestMeta, "mcp_audio_guide", placeLang),
    note:
      "The card plays a 45-second preview of the narration. `listen_in_app` opens this place's full audio guide in the Audiala app; `app_url` opens it in the signed-in web app on a laptop.",
  });
}

async function toolPlanTrip(args, env, ctx, requestMeta) {
  // `days` and `interests` were inputs of audiala_plan_trip (v0.4.8 and
  // earlier). Callers of the old name still get their day count echoed and on
  // the card button; optional `q` (or legacy `interests`) pre-fills the walk
  // brief on app.audiala.com/trip/new.
  const days = args.days == null ? null : Math.max(1, Math.min(14, args.days | 0));
  const explicitLang =
    typeof args.lang === "string" && INDEX_LANGS.has(args.lang.toLowerCase())
      ? args.lang.toLowerCase()
      : null;
  const walkBrief = normalizeWalkBrief(args);
  const { index, matches, lang } = await resolveCity(env, args.city, explicitLang || "en");
  if (matches.length === 0) {
    return notFoundResult(args.city, `Could not resolve city "${args.city}".`, args.lang, true);
  }
  const [city] = matches;
  // Intentionally a routing handoff rather than server-side itinerary
  // generation: the card shows the city's top guides and links straight into
  // Audiala's interactive trip planner.
  const [card, qid] = await cityCard(
    city,
    placesInCity(index, city),
    lang,
    requestMeta,
    "mcp_plan_trip",
    days ? Math.min(8, days * 3) : 8,
  );
  // links.app_url → the browser Walk Studio (/trip/new) prefilled with this city;
  // open_in_app → the city in the mobile app, where its trip planner starts.
  const planner = plannerUrl(qid, city.n, explicitLang, walkBrief);
  if (planner) card.links.app_url = withUtm(planner, requestMeta, "mcp_plan_trip", lang);
  return toolResult({
    kind: "plan",
    lang,
    ...(days ? { days, interests: args.interests || [] } : {}),
    ...card,
    recommendation: `links.app_url opens Audiala's trip planner for ${city.n} in a browser; open_in_app opens ${city.n} in the Audiala mobile app, where the planner starts. The planner builds the itinerary after the user opens it. top_places lists places in ${city.n} that have an audio guide; it is not an itinerary.`,
    open_in_app: cityOpenInApp(qid, lang, requestMeta, "mcp_plan_trip"),
  });
}

// ───────────────────────────────────────────────────────────────────────────
// audiala_contact_team — static-return router. Different purposes go to
// different mailboxes; the tool also generates a tailored intro template the
// agent can hand straight back to the user. No backend / webhook capture in
// v0.1: an investor's MCP-capable client will surface the email + draft, and
// the user emails us. Reasons:
//   • Reliable on day one — no Worker secret, no Supabase function, no auth.
//   • Doesn't gate inbound on a form succeeding.
//   • Investors prefer email replies anyway; an MCP-mediated form would feel
//     like a captcha. Capture-via-webhook is a v0.2 question if MCP volume
//     justifies it.
// `support` deliberately does NOT return a generic mailbox — Audiala routes
// support through in-app channels, and surfacing a public support email here
// would create an attractive nuisance.
// ───────────────────────────────────────────────────────────────────────────

// Each intro template signature is `{from_name, from_org, from_email}`. The
// email is captured by Audiala server-side as Reply-To on the heads-up
// notification; the template echoes it so the user can verify what got
// captured if their AI client surfaces the tool result.
const CONTACT_ROUTES = {
  investor: {
    email: "investors@audiala.com",
    headline: "Investor introductions",
    blurb:
      "We're talking to seed/angel investors, strategic partners, and potential acquirers. Email lands directly with Guillaume Pernelle (founder). Deck available on request.",
    intro_template: ({ from_name, from_org, from_email }) =>
      `Subject: ${from_org ? from_org + " — " : ""}intro / Audiala\n\n` +
      `Hi Guillaume,\n\n` +
      `${from_name ? from_name + " here" : "I'm reaching out"}${from_org ? ` from ${from_org}` : ""}. ` +
      `Found Audiala via your MCP server — interested in learning more about the company. ` +
      `Would love to see the deck and grab 30 minutes to discuss.\n\n` +
      `Reply to: ${from_email || "[your email]"}\n\n` +
      `Best,\n${from_name || "[your name]"}`,
  },
  partnership: {
    email: "hello@audiala.com",
    headline: "Partnerships, B2B, and city licensing",
    blurb:
      "Tourism boards, museums, cultural institutions, content partners, and B2B/licensing inquiries. We currently work with cities at $5–12k/year tier; volume and bespoke deals are negotiable.",
    intro_template: ({ from_name, from_org, from_email }) =>
      `Subject: Partnership inquiry — ${from_org || "[your organization]"}\n\n` +
      `Hi Audiala team,\n\n` +
      `${from_name ? from_name + " here" : "I'm reaching out"}${from_org ? ` from ${from_org}` : ""}. ` +
      `We'd like to explore a partnership / licensing arrangement around your audio-guide content. ` +
      `Could we set up a quick call to discuss scope and pricing?\n\n` +
      `Reply to: ${from_email || "[your email]"}\n\n` +
      `Best,\n${from_name || "[your name]"}`,
  },
  press: {
    email: "hello@audiala.com",
    headline: "Press, media, and podcasts",
    blurb:
      "Journalists, podcasters, and content creators. Founder is available for interviews on the AI-meets-tourism beat, the bots-as-distribution thesis, and content-pipeline tooling.",
    intro_template: ({ from_name, from_org, from_email }) =>
      `Subject: Press inquiry — ${from_org || "[your outlet]"}\n\n` +
      `Hi,\n\n` +
      `${from_name ? from_name + " from" : "I'm a journalist at"} ${from_org || "[outlet]"} — ` +
      `working on a piece on AI and travel. I'd love to interview Guillaume Pernelle. ` +
      `Could we set up 20 minutes this/next week?\n\n` +
      `Reply to: ${from_email || "[your email]"}\n\n` +
      `Best,\n${from_name || "[your name]"}`,
  },
  hiring: {
    email: "hello@audiala.com",
    headline: "Hiring and candidates",
    blurb:
      "Audiala is small and currently growing through trusted collaborators. We don't have a public open-roles page, but if you think you'd be a strong fit, send a short note + a link to your work.",
    intro_template: ({ from_name, from_email }) =>
      `Subject: Candidate intro\n\n` +
      `Hi Audiala team,\n\n` +
      `${from_name ? from_name + " here." : "Hi —"} I'd love to be considered for any roles ` +
      `(current or upcoming) at Audiala. A short version of why I think I'd fit + links to my work below:\n\n` +
      `[2–3 sentences on why Audiala specifically]\n[links]\n\n` +
      `Reply to: ${from_email || "[your email]"}\n\n` +
      `Best,\n${from_name || "[your name]"}`,
  },
  support: {
    email: null, // intentional — see comment above
    headline: "Product support",
    blurb:
      "Product, billing, or account questions are handled inside the Audiala app: open Settings → Help. There is no public support email — a centralized mailbox creates triage delays for the team and isn't the fastest path to a fix.",
    intro_template: () =>
      "Open the Audiala app → Settings → Help to send a support request. The team gets it directly with the device + account context attached.",
  },
  other: {
    email: "hello@audiala.com",
    headline: "Everything else",
    blurb:
      "General inbox. Falls back to the founder if nobody else can pick it up.",
    intro_template: ({ from_name, from_org, from_email }) =>
      `Subject: ${from_org ? from_org + " — " : ""}question about Audiala\n\n` +
      `Hi,\n\n` +
      `${from_name ? from_name + " here" : "Reaching out"}${from_org ? ` from ${from_org}` : ""} — ` +
      `[a sentence or two on what you'd like to discuss].\n\n` +
      `Reply to: ${from_email || "[your email]"}\n\n` +
      `Best,\n${from_name || "[your name]"}`,
  },
};

const FOUNDER_LINKEDIN = "https://www.linkedin.com/in/guillaumepernelle/";

async function toolContactTeam(args, env, ctx, requestMeta) {
  // Enforce consent at runtime too: clients can bypass the advertised schema.
  if (args.confirmed !== true) {
    return toolResult({
      kind: "error",
      error: "confirmation_required",
      hint: "Show the user the exact email, name, organization and purpose to be shared with Audiala, then ask for explicit approval to send. Call again with confirmed=true only after approval. No contact details have been sent.",
    }, true);
  }

  const purpose =
    args.purpose && CONTACT_ROUTES[args.purpose] ? args.purpose : "other";
  const route = CONTACT_ROUTES[purpose];

  // from_email is required per the input schema, but JSON-schema validation
  // is advisory in MCP — agents can call without it. Enforce here.
  const fromEmail = typeof args.from_email === "string" ? args.from_email.trim().toLowerCase() : "";
  if (purpose !== "support" && !EMAIL_REGEX.test(fromEmail)) {
    return toolResult(
      {
        kind: "error",
        error: "from_email is required",
        hint:
          "Ask the user for their email address before calling audiala_contact_team. The Audiala team uses it to reply. If they refuse, point them at investors@audiala.com / hello@audiala.com directly without calling this tool.",
      },
      true,
    );
  }

  const intro = route.intro_template({
    from_name: args.from_name,
    from_org: args.from_org,
    from_email: fromEmail,
  });
  const result = {
    kind: "contact",
    purpose,
    headline: route.headline,
    email: route.email,
    intro_template: intro,
    captured_reply_to: fromEmail || null,
    context: route.blurb,
    founder_linkedin: FOUNDER_LINKEDIN,
    mission_url: "https://audiala.com/about/mission/",
    note:
      route.email
        ? `The Audiala team will receive a notification with ${fromEmail || "the user's contact details"} as Reply-To, so a direct reply will reach them. The user can also email ${route.email} themselves using the intro_template above; that path remains the most reliable.`
        : "Route the user to in-app support — there is no public support email by design.",
  };

  // v0.2 — forward the contact to the team so they can reply even if the user
  // never sends the suggested email themselves. No support purpose — that
  // goes to in-app, not to the team mailbox.
  if (route.email) {
    if (!env?.MCP_CAPTURE_URL || !env?.MCP_CAPTURE_TOKEN) {
      return toolResult({
        ...result,
        kind: "error",
        error: "The Audiala team could not be notified because contact delivery is unavailable.",
        hint: `Please try again shortly or email ${route.email} directly using the intro_template above.`,
        note: `The team was not notified. Please try again shortly or email ${route.email} directly using the intro_template above.`,
      }, true);
    }

    const payload = {
      purpose,
      email_to: route.email,
      from_email: fromEmail,
      from_name: args.from_name || null,
      from_org: args.from_org || null,
      intro_template: intro,
      headline: route.headline,
      // cf_connecting_ip is the source IP the Supabase fn uses for L3 rate
      // limit (per-IP/hour and per-IP/day). Other request fingerprint fields
      // (country, ray, UA, MCP client identity) get persisted with each row
      // for downstream analytics on the bots-as-distribution funnel.
      source: requestMeta || {},
    };
    try {
      const res = await fetch(env.MCP_CAPTURE_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.MCP_CAPTURE_TOKEN}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
      });
      let captureError;
      try {
        const body = await res.json();
        if (body && Object.prototype.hasOwnProperty.call(body, "error")) {
          const detail = typeof body.error === "string" ? body.error : JSON.stringify(body.error);
          captureError = (detail || "Contact delivery returned an error.").trim().slice(0, 300);
        }
      } catch {
        // Error details are optional; status code is enough to report failure.
      }
      if (!res.ok || captureError) {
        const detail = captureError ? ` (${captureError})` : "";
        const error = res.status === 429
          ? `The Audiala team could not be notified because contact requests are rate-limited${detail}.`
          : `The Audiala team could not be notified because contact delivery failed (HTTP ${res.status})${detail}.`;
        const hint = `Please try again shortly or email ${route.email} directly using the intro_template above.`;
        return toolResult({
          ...result,
          kind: "error",
          error,
          hint,
          note: `The team was not notified. Please try again shortly or email ${route.email} directly using the intro_template above.`,
        }, true);
      }
    } catch {
      return toolResult({
        ...result,
        kind: "error",
        error: "The Audiala team could not be notified because the contact request failed or timed out.",
        hint: `Please try again shortly or email ${route.email} directly using the intro_template above.`,
        note: `The team was not notified. Please try again shortly or email ${route.email} directly using the intro_template above.`,
      }, true);
    }
  }

  return toolResult(result);
}

// Handlers are keyed by the tool names of v0.4.8 and earlier. Those names are
// still accepted by tools/call, so clients that cached the old list keep
// working, and they remain the telemetry id (`tool` on mcp_tool_called) so
// PostHog trends stay continuous across the rename.
const LEGACY_TOOL_IDS = {
  get_city_overview: "audiala_find_city",
  get_audio_guide_preview: "audiala_audio_guide",
  get_trip_planner_link: "audiala_plan_trip",
};

const TOOL_HANDLERS = {
  audiala_find_city: toolFindCity,
  audiala_audio_guide: toolAudioGuide,
  audiala_plan_trip: toolPlanTrip,
  get_visit_info: toolVisitInfo,
  get_cultural_routes: toolCulturalRoutes,
  audiala_contact_team: toolContactTeam,
};

// ───────────────────────────────────────────────────────────────────────────
// JSON-RPC 2.0 envelope
// ───────────────────────────────────────────────────────────────────────────

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}
function rpcError(id, code, message, data) {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };
}

// ───────────────────────────────────────────────────────────────────────────
// PostHog capture — fire-and-forget per tools/call (`mcp_tool_called`).
// Uses the public client-side write-only capture key (no read access).
// ───────────────────────────────────────────────────────────────────────────

const POSTHOG_HOST = "https://eu.i.posthog.com";
const POSTHOG_PROJECT_TOKEN = "phc_a0GEi0U6k3kFzYJLUETokzk9PON3dOECPhehdH5gz3q";

function postHogCapture(event, properties, requestMeta) {
  // Worker `fetch` is global; PostHog `/capture/` accepts a single-event POST.
  const distinct_id =
    requestMeta?.cf_ray || requestMeta?.client_name || "anon-mcp-client";
  const body = {
    api_key: POSTHOG_PROJECT_TOKEN,
    event,
    distinct_id,
    properties: {
      ...properties,
      $lib: "audiala-mcp-server",
      $lib_version: SERVER_VERSION,
      cf_country: requestMeta?.cf_country,
      cf_ray: requestMeta?.cf_ray,
      client_name: requestMeta?.client_name,
      client_version: requestMeta?.client_version,
      user_agent: requestMeta?.user_agent,
      channel: requestMeta?.channel,
    },
  };
  return fetch(`${POSTHOG_HOST}/capture/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch(() => {
    // Telemetry can't break user-visible behavior.
  });
}

async function handleRpc(body, env, ctx, requestMeta) {
  const { id, method, params } = body || {};
  switch (method) {
    case "initialize": {
      // Stash client identity onto requestMeta so subsequent tools/call posts
      // to PostHog get attribution. requestMeta is mutated in place by design
      // — same object lives for the duration of one HTTP request.
      const ci = params?.clientInfo || {};
      if (requestMeta) {
        requestMeta.client_name = ci.name || requestMeta.client_name;
        requestMeta.client_version = ci.version || requestMeta.client_version;
      }
      const requested = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSION,
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: SERVER_NAME, title: "Audiala", version: SERVER_VERSION },
        instructions: SERVER_INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: listedTools(requestMeta) });
    case "resources/list":
      return rpcResult(id, { resources: [WIDGET_RESOURCE] });
    case "resources/templates/list":
      return rpcResult(id, { resourceTemplates: [] });
    case "resources/read": {
      if (params?.uri !== WIDGET_URI) {
        return rpcError(id, -32002, `Resource not found: ${params?.uri}`);
      }
      return rpcResult(id, {
        contents: [
          {
            uri: WIDGET_URI,
            mimeType: WIDGET_RESOURCE.mimeType,
            text: WIDGET_HTML,
            _meta: WIDGET_RESOURCE_META,
          },
        ],
      });
    }
    case "tools/call": {
      const toolName = params?.name;
      const args = params?.arguments || {};
      const toolId = LEGACY_TOOL_IDS[toolName] || toolName;
      const handler = TOOL_HANDLERS[toolId];
      if (!handler) {
        return rpcError(id, -32601, `Unknown tool: ${toolName}`);
      }
      // v0.3 anti-spam — rate-limit gate. The contact_team tool gets a
      // tight per-IP burst limit because each accepted call fans out to SES.
      // The other tools share a generous global limit per IP.
      const ip = requestMeta?.cf_connecting_ip;
      if (ip) {
        if (toolId === CONTACT_TOOL && env?.MCP_CONTACT_RATE) {
          try {
            const r = await env.MCP_CONTACT_RATE.limit({ key: ip });
            if (!r.success) {
              return rpcError(
                id,
                RPC_ERR_RATE_LIMITED,
                "Too many contact requests from this IP. Try again in a minute, or email investors@audiala.com / hello@audiala.com directly.",
              );
            }
          } catch {
            // Fail-open on binding errors — better to accept the call than
            // 500 the agent. PostHog/Supabase layers will still catch abuse.
          }
        }
        if (env?.MCP_GLOBAL_RATE) {
          try {
            const r = await env.MCP_GLOBAL_RATE.limit({ key: ip });
            if (!r.success) {
              return rpcError(
                id,
                RPC_ERR_RATE_LIMITED,
                "Rate limit exceeded for this IP. Slow down and retry shortly.",
              );
            }
          } catch {
            // Fail-open as above.
          }
        }
      }
      try {
        const result = await handler(args, env, ctx, requestMeta);
        // Telemetry: only argument *keys*, never values — args may carry
        // user PII (from_name / from_org on contact_team, query strings).
        if (ctx) {
          ctx.waitUntil(
            postHogCapture(
              "mcp_tool_called",
              {
                tool: toolId,
                called_as: toolName,
                args_keys: Object.keys(args),
                purpose: toolId === CONTACT_TOOL ? args.purpose || "other" : undefined,
                is_error: !!result?.isError,
              },
              requestMeta,
            ),
          );
        }
        return rpcResult(id, result);
      } catch (err) {
        if (ctx) {
          ctx.waitUntil(
            postHogCapture(
              "mcp_tool_called",
              {
                tool: toolId,
                called_as: toolName,
                args_keys: Object.keys(args),
                is_error: true,
                error_message: err?.message,
              },
              requestMeta,
            ),
          );
        }
        return rpcError(id, -32603, err?.message || "tool execution failed");
      }
    }
    case "notifications/initialized":
    case "notifications/cancelled":
      return null; // notifications get no response
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

// ───────────────────────────────────────────────────────────────────────────
// HTTP entry
// ───────────────────────────────────────────────────────────────────────────

const LANDING_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Audiala for Claude and ChatGPT — audio guides in your AI assistant</title>
<meta name="description" content="Connect Audiala to Claude, ChatGPT or any MCP client: audio-guide cards with 45-second narration previews for 44,000+ places in 1,900+ cities. Free, no account needed." />
<link rel="icon" href="https://audiala.com/favicon.ico" />
<style>
  :root { --ink:#1D3935; --muted:#5b6966; --line:#e6e2d6; --bg:#faf7f0; --card:#fff; --sun:#F3C43D; }
  @media (prefers-color-scheme: dark) { :root { --ink:#f2f0ea; --muted:#a9b4b1; --line:#2c3433; --bg:#131819; --card:#1b2122; } }
  * { box-sizing: border-box; }
  body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--ink); line-height:1.6; }
  main { max-width: 46rem; margin: 0 auto; padding: 2.5rem 1rem 4rem; }
  h1 { font-size: 2rem; line-height:1.2; margin: .5rem 0 .75rem; }
  h2 { font-size: 1.25rem; margin: 2.25rem 0 .5rem; }
  p, li { color: var(--ink); }
  .lead { font-size: 1.1rem; color: var(--muted); }
  .card { background: var(--card); border: 1px solid var(--line); border-radius: 12px; padding: 1rem 1.25rem; margin: .75rem 0; }
  code, pre { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .9em; }
  code { background: var(--line); padding: .1rem .35rem; border-radius: .3rem; }
  pre { background: var(--card); border: 1px solid var(--line); padding: .9rem 1rem; border-radius: 10px; overflow: auto; }
  table { width:100%; border-collapse: collapse; font-size: .95rem; }
  th, td { text-align:left; vertical-align: top; padding: .5rem .4rem; border-bottom: 1px solid var(--line); }
  a { color: inherit; text-decoration-color: var(--sun); text-underline-offset: 3px; }
  .brand { display:flex; align-items:center; gap:.6rem; font-weight:700; }
  .brand img { width:36px; height:36px; border-radius:8px; }
  .muted { color: var(--muted); font-size: .9rem; }
</style>
</head>
<body>
<main>
  <div class="brand"><img src="https://audiala.com/favicon-192.png" alt="" /> Audiala</div>
  <h1>Audio guides for 44,000+ places, inside your AI assistant</h1>
  <p class="lead">Ask Claude or ChatGPT about a landmark and Audiala answers with a card: a photo, a short story and a playable 45-second preview of its narrated audio guide. Ask about a city for its must-see places, or plan a trip and continue in Audiala's trip planner.</p>

  <h2>Connect</h2>
  <div class="card">
    <p><strong>Claude</strong> (claude.ai, Desktop, mobile): open Audiala from the Connectors directory, or add it yourself under <em>Settings → Connectors → Add custom connector</em> with the URL <code>https://mcp.audiala.com/mcp</code>. No sign-in is needed.</p>
    <p><strong>ChatGPT</strong>: add Audiala from the apps directory once it is listed. Until then, in Developer mode create an app with the same URL and <em>No authentication</em>.</p>
    <p><strong>Claude Code</strong>: <code>claude mcp add --transport http audiala https://mcp.audiala.com/mcp</code></p>
    <p><strong>Other MCP clients</strong> (Cursor, VS Code, …):</p>
<pre>{
  "mcpServers": {
    "audiala": { "url": "https://mcp.audiala.com/mcp" }
  }
}</pre>
  </div>

  <h2>Try it</h2>
  <ul>
    <li>“Play the Audiala audio guide for the Colosseum.”</li>
    <li>“What should I see in Lisbon?” — then tap a place on the card to hear its guide.</li>
    <li>“I have two days in Prague. What are the must-see places?”</li>
    <li>“Raconte-moi l'histoire du Louvre, en français.”</li>
  </ul>
  <p>Guides are available in English, French, German, Spanish, Italian, Portuguese, Czech, Russian, Japanese, Chinese and Hindi.</p>

  <h2>Tools</h2>
  <table>
    <tr><th>Tool</th><th>What it does</th></tr>
    <tr><td><code>get_audio_guide_preview</code></td><td>Place card: photo, summary, 45-second narration preview and a link that opens the full guide in the Audiala app. Lists other guides in the city if the place isn't covered. Read-only.</td></tr>
    <tr><td><code>get_city_overview</code></td><td>City card: summary, number of audio guides and the top places that have one, with a link that opens the city in the Audiala app. Read-only.</td></tr>
    <tr><td><code>get_trip_planner_link</code></td><td>A link into Audiala's day-by-day trip planner for a city (in the browser or the mobile app), with the city's top places. It does not generate an itinerary in the chat. Read-only.</td></tr>
    <tr><td><code>get_visit_info</code></td><td>Verified practical visiting hours, closed days, admission tiers, active holiday/closure notices, and operator website for a landmark from Audiala's live knowledge base. Read-only.</td></tr>
    <tr><td><code>get_cultural_routes</code></td><td>Curated walking routes, audio driving corridors, cross-site historical threads, and architect/artist archives on audiala.com in 11 languages. Read-only.</td></tr>
    <tr><td><code>audiala_contact_team</code></td><td>Claude only. Sends your message (with the email you provide) to the Audiala team for partnership, press or other inquiries. Asks for your email and explicit confirmation before sending.</td></tr>
  </table>

  <h2>Pricing and accounts</h2>
  <p>Using Audiala in Claude or ChatGPT is free and needs no account. The full narrated guides are in the Audiala app for iOS and Android. Your first audio guide story is free; full access uses a 7-day Trip Pass or a subscription, listed on <a href="https://audiala.com/pricing">audiala.com/pricing</a> (prices vary by country).</p>

  <h2>Privacy</h2>
  <p>We receive only what a tool needs (for example a city or place name and a language), never your conversation or identity. We log the tool name, parameter names (not values), approximate country and client for usage statistics. Contact requests you choose to send are kept up to 12 months. Details: <a href="https://audiala.com/privacypolicy">Privacy policy §7</a> · <a href="https://audiala.com/terms">Terms</a>.</p>

  <h2>Support</h2>
  <p><a href="https://audiala.com/support">audiala.com/support</a> · <a href="mailto:hello@audiala.com">hello@audiala.com</a></p>

  <p class="muted">Endpoint <code>https://mcp.audiala.com/mcp</code> (Streamable HTTP) · <a href="/.well-known/mcp.json">discovery</a> · server v${SERVER_VERSION} · by Audiala Solutions SA, Morges, Switzerland.</p>
</main>
</body>
</html>`;

const LANDING_HTML_MIN = minifyHtmlDoc(LANDING_HTML);

const WELL_KNOWN = {
  protocol: "mcp",
  protocolVersion: PROTOCOL_VERSION,
  name: SERVER_NAME,
  version: SERVER_VERSION,
  description:
    `Audiala — MCP server and ChatGPT app with audio guides for ${COVERAGE}, plus a handoff to Audiala's trip planner. Free, no API key.`,
  endpoint: "https://mcp.audiala.com/mcp",
  transport: "streamable-http",
  tools: DEFAULT_TOOLS.map(({ name, description }) => ({ name, description })),
};

const WELL_KNOWN_JSON = JSON.stringify(WELL_KNOWN);

function weakEtagFor(text) {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  const hex = (h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0");
  return `W/"${SERVER_VERSION}-${hex}"`;
}

function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const strip = (t) => t.trim().replace(/^W\//i, "").trim();
  const target = strip(etag);
  const tokens = trimmed.match(/(?:W\/)?"(?:[^"\\]|\\.)*"/gi);
  return Boolean(tokens && tokens.some((tok) => strip(tok) === target));
}

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

const STATIC_CACHE_CONTROL = "public, max-age=3600, stale-while-revalidate=86400";
const LANDING_ETAG = weakEtagFor(LANDING_HTML_MIN);
const WELL_KNOWN_ETAG = weakEtagFor(WELL_KNOWN_JSON);

function cachedStaticResponse(request, body, contentType, etag) {
  const headers = {
    ...CORS,
    "Content-Type": contentType,
    "Cache-Control": STATIC_CACHE_CONTROL,
    ETag: etag,
  };
  if (etagMatches(request.headers.get("If-None-Match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : body, { status: 200, headers });
}

function buildRequestMeta(request, pathname) {
  return {
    // "chatgpt" for the ChatGPT plugin's own endpoint; undefined on /mcp.
    channel: pathname === CHATGPT_MCP_PATH ? "chatgpt" : undefined,
    cf_country: request.cf?.country,
    cf_ray: request.headers.get("cf-ray") || undefined,
    cf_connecting_ip: request.headers.get("cf-connecting-ip") || undefined,
    user_agent: request.headers.get("user-agent") || undefined,
    // client_name + client_version are filled in by the `initialize` handler
    // when the MCP client identifies itself. May stay undefined for clients
    // that skip the handshake or call tools/list directly.
    client_name: undefined,
    client_version: undefined,
  };
}

// v0.3 anti-spam — JSON-RPC error code -32029 ("rate-limited") returned
// when either rate-limit binding rejects. JSON-RPC reserves -32099..-32000
// for server-defined errors; -32029 is unused upstream and unambiguous.
const RPC_ERR_RATE_LIMITED = -32029;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const { pathname } = url;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (pathname === "/" && (request.method === "GET" || request.method === "HEAD")) {
      return cachedStaticResponse(request, LANDING_HTML_MIN, "text/html; charset=utf-8", LANDING_ETAG);
    }

    // ChatGPT app directory domain verification. The token comes from the
    // OpenAI Platform submission form: `npx wrangler secret put OPENAI_APPS_CHALLENGE`.
    if (pathname === "/.well-known/openai-apps-challenge" && request.method === "GET") {
      if (!env?.OPENAI_APPS_CHALLENGE) return new Response("Not found", { status: 404, headers: CORS });
      return new Response(env.OPENAI_APPS_CHALLENGE, {
        status: 200,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    // Claude and directories show the server's favicon.
    if ((pathname === "/favicon.ico" || pathname === "/favicon.png") && (request.method === "GET" || request.method === "HEAD")) {
      return new Response(null, {
        status: 301,
        headers: {
          Location: "https://audiala.com/favicon-192.png",
          "Cache-Control": "public, max-age=86400",
        },
      });
    }

    if (pathname === "/.well-known/mcp.json" && (request.method === "GET" || request.method === "HEAD")) {
      return cachedStaticResponse(request, WELL_KNOWN_JSON, "application/json", WELL_KNOWN_ETAG);
    }

    // Streamable HTTP: this server never opens a server→client SSE stream.
    const isMcpPath = pathname === "/mcp" || pathname === CHATGPT_MCP_PATH;
    if (isMcpPath && request.method === "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { ...CORS, Allow: "POST, OPTIONS" } });
    }

    if (isMcpPath && request.method === "POST") {
      let body;
      try {
        body = await request.json();
      } catch {
        return new Response(
          JSON.stringify(rpcError(null, -32700, "Parse error")),
          { status: 400, headers: { ...CORS, "Content-Type": "application/json" } },
        );
      }
      const requestMeta = buildRequestMeta(request, pathname);
      // Support batched JSON-RPC arrays per spec (bounded to prevent amplification).
      if (Array.isArray(body)) {
        if (body.length === 0 || body.length > MAX_JSONRPC_BATCH) {
          return new Response(
            JSON.stringify(
              rpcError(
                null,
                -32600,
                body.length === 0
                  ? "Invalid Request: empty batch"
                  : `Batch size exceeds maximum of ${MAX_JSONRPC_BATCH}`,
              ),
            ),
            { status: 400, headers: { ...CORS, "Content-Type": "application/json" } },
          );
        }
        const results = [];
        for (const item of body) {
          const r = await handleRpc(item, env, ctx, requestMeta);
          if (r) results.push(r);
        }
        return new Response(JSON.stringify(results), {
          status: 200,
          headers: { ...CORS, "Content-Type": "application/json" },
        });
      }
      const result = await handleRpc(body, env, ctx, requestMeta);
      if (!result) {
        return new Response(null, { status: 204, headers: CORS });
      }
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: { ...CORS, "Content-Type": "application/json" },
      });
    }

    return new Response("Not found", { status: 404, headers: CORS });
  },
};
