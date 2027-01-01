import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.js";

// Minimal catalog: one city with one place, served by a mocked fetch.
const INDEX = [
  { t: "city", n: "Rome", c: "Italy", u: "/en/italy/rome/", g: 2 },
  { t: "place", n: "Colosseum", c: "Italy", u: "/en/italy/rome/colosseum/" },
  { t: "place", n: "Pantheon", c: "Italy", u: "/en/italy/rome/pantheon/" },
];
const CITY_HTML = `<meta property="og:title" content="Rome" /><div data-qid=Q220 data-place-id=Q220></div>
<a href="/en/italy/rome/colosseum">x</a>`;
const PLACE_HTML = `<meta property="og:title" content="Colosseum" />
<div data-place-id="2206236" data-wikidata-id="Q10285"></div>`;

async function withMockedFetch(fn) {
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

async function rpc(method, params) {
  const response = await worker.fetch(
    new Request("https://mcp.example.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "openai-mcp/1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    { DESTINATIONS_INDEX_URL: "https://audiala.com/search/en/destinations-index.json" },
    { waitUntil() {} },
  );
  return (await response.json()).result;
}

const call = (name, args) => rpc("tools/call", { name, arguments: args }).then((r) => r.structuredContent);

test("no stale free offer or coverage in public text", async () => {
  const init = await rpc("initialize", {});
  const { tools } = await rpc("tools/list");
  const resource = await rpc("resources/read", { uri: "ui://audiala/card-v1.html" });
  const landing = await (await worker.fetch(new Request("https://mcp.example.test/"), {}, {})).text();
  const wellKnown = await (await worker.fetch(new Request("https://mcp.example.test/.well-known/mcp.json"), {}, {})).text();
  const text = [init.instructions, JSON.stringify(tools), resource.contents[0].text, landing, wellKnown].join("\n");
  assert.doesNotMatch(text, /5 guides|first 5|5 premiers|ersten 5|5 primeras|prime 5|5 primeiros|45,000|45k|everything is unlocked on your first day/i);
  assert.match(init.instructions, /44,000\+ places/);
  assert.match(landing, /first audio guide story is free/i);
  // 2026-10-06: the shipped apps have no "first city free" and no monthly allowance.
  assert.doesNotMatch(text, /first city|3 free audio guides|3 guides a month|guides par mois|Guides pro Monat/i);
});

test("city, place and plan links open the exact screen", () =>
  withMockedFetch(async () => {
    const city = await call("audiala_find_city", { name: "Rome" });
    assert.match(city.matches[0].open_in_app, /^https:\/\/audiala\.app\/c\/Q220\?utm_source=chatgpt&utm_medium=mcp_app&utm_campaign=mcp_find_city/);
    assert.match(city.links.download, /^https:\/\/audiala\.com\/download\?monument=Q220&utm_source=chatgpt/);

    const place = await call("audiala_audio_guide", { city: "Rome", monument: "Colosseum" });
    assert.match(place.listen_in_app, /^https:\/\/audiala\.app\/m\/2206236\?utm_source=chatgpt&utm_medium=mcp_app&utm_campaign=mcp_audio_guide/);
    assert.match(place.links.download, /^https:\/\/audiala\.com\/download\?monument=Q10285&/);

    const plan = await call("audiala_plan_trip", { city: "Rome", days: 2 });
    assert.match(plan.open_in_app, /^https:\/\/audiala\.app\/c\/Q220\?utm_source=chatgpt&utm_medium=mcp_app&utm_campaign=mcp_plan_trip/);
    assert.match(plan.links.app_url, /^https:\/\/app\.audiala\.com\/trip\/new\?city_id=Q220&city_name=Rome&utm_source=chatgpt/);

    const planWithBrief = await call("get_trip_planner_link", { city: "Rome", lang: "en", q: "baroque churches" });
    assert.match(
      planWithBrief.links.app_url,
      /^https:\/\/app\.audiala\.com\/trip\/new\?city_id=Q220&city_name=Rome&lang=en&q=baroque\+churches&utm_source=chatgpt/,
    );
  }));

test("get_trip_planner_link carries utm_source=mcp by default, utm_source=claude for Claude, and falls back to city_name when QID is unavailable", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("destinations-index.json")) return Response.json(INDEX);
    // City HTML without data-qid -> city_name alone must still route to /trip/new
    if (u === "https://audiala.com/en/italy/rome" || u === "https://audiala.com/fr/italie/rome") {
      return new Response(`<meta property="og:title" content="Rome" />`);
    }
    return new Response("{}", { status: 200 });
  };
  const callWithUa = async (args, ua) => {
    const res = await worker.fetch(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(ua ? { "User-Agent": ua } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_trip_planner_link", arguments: args } }),
      }),
      { DESTINATIONS_INDEX_URL: "https://audiala.com/search/en/destinations-index.json" },
      { waitUntil() {} },
    );
    return (await res.json()).result.structuredContent;
  };
  try {
    const mcpDefault = await callWithUa({ city: "Rome", lang: "fr", q: "balade de 3 heures" }, "generic-mcp-client/1.0");
    const u1 = new URL(mcpDefault.links.app_url);
    assert.equal(u1.origin + u1.pathname, "https://app.audiala.com/trip/new");
    assert.equal(u1.searchParams.get("city_name"), "Rome");
    assert.equal(u1.searchParams.get("lang"), "fr");
    assert.equal(u1.searchParams.get("q"), "balade de 3 heures");
    assert.equal(u1.searchParams.get("utm_source"), "mcp");

    const claude = await callWithUa({ city: "Rome", q: "evening walk" }, "Claude-User/1.0");
    const u2 = new URL(claude.links.app_url);
    assert.equal(u2.origin + u2.pathname, "https://app.audiala.com/trip/new");
    assert.equal(u2.searchParams.get("utm_source"), "claude");
    assert.equal(u2.searchParams.get("q"), "evening walk");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("widget embeds complete I18N entries and askModel follow-up prompt for all 11 languages", async () => {
  const resource = await rpc("resources/read", { uri: "ui://audiala/card-v1.html" });
  const html = resource.contents[0].text;
  const match = html.match(/var I18N\s*=\s*(\{[\s\S]*?\}\s*\});/);
  assert.ok(match, "I18N table must exist in widget HTML");
  const i18n = Function(`"use strict"; return (${match[1]});`)();
  const expectedLangs = ["en", "fr", "de", "es", "it", "pt", "ru", "ja", "zh", "cs", "hi"];
  const expectedKeys = Object.keys(i18n.en).sort();
  assert.deepEqual(Object.keys(i18n).sort(), [...expectedLangs].sort());
  for (const lang of expectedLangs) {
    assert.deepEqual(Object.keys(i18n[lang]).sort(), expectedKeys, `missing I18N keys for ${lang}`);
    assert.match(i18n[lang].ask, /\{p\}/, `${lang}.ask must include {p}`);
    assert.match(i18n[lang].ask, /\{c\}/, `${lang}.ask must include {c}`);
    assert.match(i18n[lang].plan, /\{d\}/, `${lang}.plan must include {d}`);
    assert.match(i18n[lang].closest, /\{c\}/, `${lang}.closest must include {c}`);
    assert.match(i18n[lang].notFound, /\{q\}/, `${lang}.notFound must include {q}`);
  }
});

test("JSON-RPC batch size is capped at 20 and rejects empty or oversized batches with 400", async () => {
  const sendBatch = (batch) =>
    worker.fetch(
      new Request("https://mcp.example.test/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(batch),
      }),
      {},
      { waitUntil() {} },
    );

  const emptyRes = await sendBatch([]);
  assert.equal(emptyRes.status, 400);

  const oversized = Array.from({ length: 21 }, (_, idx) => ({
    jsonrpc: "2.0",
    id: idx + 1,
    method: "ping",
  }));
  const overRes = await sendBatch(oversized);
  assert.equal(overRes.status, 400);
  const overJson = await overRes.json();
  assert.equal(overJson.error.code, -32600);
  assert.match(overJson.error.message, /maximum of 20/);

  const valid = Array.from({ length: 2 }, (_, idx) => ({
    jsonrpc: "2.0",
    id: idx + 1,
    method: "ping",
  }));
  const okRes = await sendBatch(valid);
  assert.equal(okRes.status, 200);
  const okJson = await okRes.json();
  assert.equal(okJson.length, 2);
});
