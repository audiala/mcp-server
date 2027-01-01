import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.js";

// Tool catalog contract rules: names say what each tool does, descriptions
// say when it applies and what it does not do, and no model-facing text
// steers the model or carries promotional offers.

const INDEX = [
  { t: "city", n: "Rome", c: "Italy", u: "/en/italy/rome/", g: 2 },
  { t: "place", n: "Colosseum", c: "Italy", u: "/en/italy/rome/colosseum/" },
  { t: "place", n: "Pantheon", c: "Italy", u: "/en/italy/rome/pantheon/" },
];
const CITY_HTML = `<meta property="og:title" content="Rome" /><div data-qid=Q220 data-place-id=Q220></div>
<a href="/en/italy/rome/colosseum">x</a>`;
const PLACE_HTML = `<meta property="og:title" content="Colosseum" />
<div data-place-id="2206236" data-wikidata-id="Q10285"></div>`;

async function withCatalog(fn) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("destinations-index.json")) return Response.json(INDEX);
    if (u === "https://audiala.com/en/italy/rome") return new Response(CITY_HTML);
    if (u === "https://audiala.com/en/italy/rome/colosseum") return new Response(PLACE_HTML);
    return new Response("{}", { status: 200 });
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

async function rpc(method, params, userAgent) {
  const response = await worker.fetch(
    new Request("https://mcp.example.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(userAgent ? { "User-Agent": userAgent } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { DESTINATIONS_INDEX_URL: "https://audiala.com/search/en/destinations-index.json" },
    { waitUntil() {} },
  );
  return (await response.json()).result;
}

const call = (name, args) => rpc("tools/call", { name, arguments: args }).then((r) => r.structuredContent);

const READ_TOOLS = ["get_city_overview", "get_audio_guide_preview", "get_trip_planner_link", "get_visit_info", "get_cultural_routes"];
// Steering ("whenever", "always"), value words and offer text.
const BANNED = /\b(whenever|always|must-see|best|official|personali[sz]ed|editorial|free|unlocked?|offline|discount|trial|subscri\w+|pric\w+)\b/i;
const OLD_NAMES = /audiala_(find_city|audio_guide|plan_trip)/;

test("default tool list is the three read tools; only Claude clients are offered the contact tool", async () => {
  for (const userAgent of [undefined, "openai-mcp/1.0.0", "python-httpx/0.28.1"]) {
    const { tools } = await rpc("tools/list", undefined, userAgent);
    assert.deepEqual(tools.map((t) => t.name), READ_TOOLS, `user agent ${userAgent}`);
  }
  const { tools } = await rpc("tools/list", undefined, "Claude-User");
  assert.deepEqual(tools.map((t) => t.name), [...READ_TOOLS, "audiala_contact_team"]);

  const wellKnown = await (await worker.fetch(new Request("https://mcp.example.test/.well-known/mcp.json"), {}, {})).json();
  assert.deepEqual(wellKnown.tools.map((t) => t.name), READ_TOOLS);
});

test("the ChatGPT plugin endpoint serves the same tools, never the contact tool", () =>
  withCatalog(async () => {
    const post = (path, method, params, userAgent) =>
      worker.fetch(
        new Request(`https://mcp.example.test${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", ...(userAgent ? { "User-Agent": userAgent } : {}) },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        }),
        { DESTINATIONS_INDEX_URL: "https://audiala.com/search/en/destinations-index.json" },
        { waitUntil() {} },
      ).then((r) => r.json()).then((j) => j.result);

    // Even a Claude client is not offered the contact tool on this path.
    for (const userAgent of [undefined, "openai-mcp/1.0.0", "Claude-User"]) {
      const { tools } = await post("/chatgpt/mcp", "tools/list", undefined, userAgent);
      assert.deepEqual(tools.map((t) => t.name), READ_TOOLS, `user agent ${userAgent}`);
    }
    assert.deepEqual(
      (await post("/chatgpt/mcp", "tools/list")).tools,
      (await post("/mcp", "tools/list")).tools,
    );

    // Clicks from this path are attributed to ChatGPT whatever the user agent.
    const viaChatgpt = await post("/chatgpt/mcp", "tools/call", { name: "get_city_overview", arguments: { name: "Rome" } }, "curl/8");
    assert.match(viaChatgpt.structuredContent.links.app_url, /utm_source=chatgpt/);
    const viaMcp = await post("/mcp", "tools/call", { name: "get_city_overview", arguments: { name: "Rome" } }, "curl/8");
    assert.match(viaMcp.structuredContent.links.app_url, /utm_source=mcp/);

    const get = await worker.fetch(new Request("https://mcp.example.test/chatgpt/mcp"), {}, {});
    assert.equal(get.status, 405);
    const other = await worker.fetch(new Request("https://mcp.example.test/chatgpt", { method: "POST", body: "{}" }), {}, {});
    assert.equal(other.status, 404);
  }));

test("tool metadata and instructions follow the directory rules", async () => {
  const { instructions } = await rpc("initialize", {});
  const { tools } = await rpc("tools/list");
  assert.doesNotMatch(instructions, BANNED);
  assert.doesNotMatch(instructions, OLD_NAMES);
  for (const name of READ_TOOLS) assert.ok(instructions.includes(name), `instructions name ${name}`);

  for (const tool of tools) {
    assert.match(tool.name, /^(get)_[a-z_]+$/, `${tool.name}: verb_noun name`);
    assert.match(tool.description, /Use this when the user asks/, `${tool.name}: says when it applies`);
    assert.match(tool.description, /Read-only\.$/, `${tool.name}: states its side effects`);
    for (const text of [tool.description, tool.title, JSON.stringify(tool.inputSchema), JSON.stringify(tool.outputSchema)]) {
      assert.doesNotMatch(text, BANNED, `${tool.name}: ${text.match(BANNED)?.[0]}`);
      assert.doesNotMatch(text, OLD_NAMES, tool.name);
    }
    for (const hint of ["readOnlyHint", "destructiveHint", "openWorldHint"]) {
      assert.equal(typeof tool.annotations[hint], "boolean", `${tool.name}.${hint}`);
    }
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.title, tool.title);
    for (const key of ["openai/toolInvocation/invoking", "openai/toolInvocation/invoked"]) {
      assert.ok(tool._meta[key].length <= 64, `${tool.name} ${key}`);
      assert.doesNotMatch(tool._meta[key], BANNED);
    }
    for (const [param, schema] of Object.entries(tool.inputSchema.properties)) {
      assert.ok(schema.description, `${tool.name}.${param} has a description`);
    }
  }
  const planner = tools.find((t) => t.name === "get_trip_planner_link");
  assert.deepEqual(Object.keys(planner.inputSchema.properties), ["city", "lang", "q"]);
  assert.match(planner.description, /does not build an itinerary/);
  assert.equal(planner.outputSchema.properties.days, undefined);
});

test("new names return the same cards as the names of v0.4.8, with neutral notes", () =>
  withCatalog(async () => {
    const city = await call("get_city_overview", { name: "Rome" });
    assert.equal(city.kind, "city");
    assert.deepEqual(city, await call("audiala_find_city", { name: "Rome" }));

    const place = await call("get_audio_guide_preview", { city: "Rome", monument: "Colosseum" });
    assert.equal(place.kind, "place");
    assert.deepEqual(place, await call("audiala_audio_guide", { city: "Rome", monument: "Colosseum" }));

    const missing = await call("get_audio_guide_preview", { city: "Rome", monument: "Atlantis" });
    assert.equal(missing.kind, "place_candidates");

    const planner = await call("get_trip_planner_link", { city: "Rome" });
    assert.equal(planner.kind, "plan");
    assert.equal(planner.days, undefined);
    assert.equal(planner.interests, undefined);
    assert.match(planner.links.app_url, /^https:\/\/app\.audiala\.com\/trip\/new\?city_id=Q220&city_name=Rome&utm_source=mcp&/);

    // Explicit lang (including "en") and optional walk brief `q` pre-fill Walk Studio.
    const plannerBrief = await call("get_trip_planner_link", {
      city: "Rome",
      lang: "en",
      q: "3 hours in Trastevere, baroque art + café",
    });
    const briefUrl = new URL(plannerBrief.links.app_url);
    assert.equal(briefUrl.origin + briefUrl.pathname, "https://app.audiala.com/trip/new");
    assert.equal(briefUrl.searchParams.get("city_id"), "Q220");
    assert.equal(briefUrl.searchParams.get("city_name"), "Rome");
    assert.equal(briefUrl.searchParams.get("lang"), "en");
    assert.equal(briefUrl.searchParams.get("q"), "3 hours in Trastevere, baroque art + café");
    assert.equal(briefUrl.searchParams.get("utm_source"), "mcp");

    // Callers of the old name still get their day count for the card button, and legacy interests populate `q`.
    const legacyNoInterests = await call("audiala_plan_trip", { city: "Rome", days: 2 });
    assert.equal(legacyNoInterests.links.app_url, planner.links.app_url);

    const legacy = await call("audiala_plan_trip", { city: "Rome", days: 2, interests: ["history", "architecture"] });
    assert.equal(legacy.days, 2);
    assert.deepEqual(legacy.interests, ["history", "architecture"]);
    assert.equal(new URL(legacy.links.app_url).searchParams.get("q"), "history, architecture");

    const unknownCity = await rpc("tools/call", { name: "get_audio_guide_preview", arguments: { city: "Nowhere", monument: "x" } });
    for (const text of [place.note, missing.note, planner.recommendation, unknownCity.content[0].text]) {
      assert.doesNotMatch(text, BANNED, text);
      assert.doesNotMatch(text, OLD_NAMES, text);
    }

    const unknownTool = await worker.fetch(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "plan_trip", arguments: {} } }),
      }),
      {},
      { waitUntil() {} },
    );
    assert.equal((await unknownTool.json()).error.code, -32601);
  }));

test("the card labels the planner button without a day count when none was given", async () => {
  const resource = await rpc("resources/read", { uri: "ui://audiala/card-v1.html" });
  const html = resource.contents[0].text;
  assert.match(html, /d\.days\s*\?\s*t\("plan",\s*\{\s*d:\s*d\.days\s*\}\)\s*:\s*t\("planner"\)/);
  const i18n = Function(`"use strict"; return (${html.match(/var I18N\s*=\s*(\{[\s\S]*?\}\s*\});/)[1]});`)();
  for (const [lang, strings] of Object.entries(i18n)) {
    assert.ok(strings.planner && !/\{d\}/.test(strings.planner), `${lang}.planner`);
    // The card carries no offer or pricing line.
    assert.equal(strings.free, undefined, `${lang}.free`);
  }
  assert.doesNotMatch(Object.values(i18n.en).join("\n"), /\b(free|unlocked?|trial|discount|pric\w+|subscri\w+)\b/i);
  assert.doesNotMatch(html, /t\("free"\)/);
});
