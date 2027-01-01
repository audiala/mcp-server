import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.js";

const INDEX = [
  { t: "city", n: "Rome", c: "Italy", u: "/en/italy/rome/", g: 2 },
  { t: "place", n: "Colosseum", c: "Italy", u: "/en/italy/rome/colosseum/" },
  { t: "place", n: "Pantheon", c: "Italy", u: "/en/italy/rome/pantheon/" },
];
const PLACE_HTML = `<meta property="og:title" content="Colosseum" /><div data-place-id="2206236" data-wikidata-id="Q10285"></div>`;
const PANTHEON_HTML = `<meta property="og:title" content="Pantheon" /><div data-place-id="2206237" data-wikidata-id="Q99309"></div>`;

const ATLAS_INDEX = {
  generated_at: "2027-01-01T00:00:00Z",
  walks: [
    { slug: "prague-hidden-connections-walk", city: "Prague", country: "Czech Republic", title: "Prague Self-Guided Hidden Connections Walk (6 Stops)", stops: 6, km: 2.06 },
  ],
  drives: [
    { slug: "berlin-to-munich", origin: "Berlin", destination: "Munich", title: "Berlin to Munich Audio Drive", episodes: 74, km: 584.6, regions: ["Bavaria", "Saxony"] },
  ],
  threads: [
    { slug: "prague-charles-iv-verified-anecdote", city: "Prague", pivot: "Charles IV", title: "Charles IV in Prague: A Hidden Historical Thread", places: 14 },
  ],
  entities: [
    { slug: "andrea-palladio", name: "Andrea Palladio", landmarks: 43, cities: 14, cities_list: ["Venice", "Vicenza"] },
  ],
};

async function rpc(method, params, env) {
  const res = await worker.fetch(
    new Request("https://mcp.example.test/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": "Claude-User/1.0" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    {
      DESTINATIONS_INDEX_URL: "https://audiala.com/search/en/destinations-index.json",
      ATLAS_INDEX_URL: "https://audiala.com/data/wave3-atlas-mcp.json",
      VISIT_RULES_API_BASE: "https://app.audiala.com/api/visit-rules",
      ...env,
    },
    { waitUntil() {} },
  );
  return (await res.json()).result;
}

test("get_visit_info returns verified live visit details and fails closed when unverified", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("destinations-index.json")) return Response.json(INDEX);
    if (u === "https://audiala.com/en/italy/rome/colosseum") return new Response(PLACE_HTML);
    if (u === "https://audiala.com/en/italy/rome/pantheon") return new Response(PANTHEON_HTML);
    if (u === "https://app.audiala.com/api/visit-rules/Q10285") {
      return Response.json({
        subject_qid: "Q10285",
        status: "ok",
        rules: [
          {
            status: "fresh",
            fresh: true,
            verified_at: "2027-01-01T04:15:00Z",
            regular_hours_summary: "Daily 08:30–19:15",
            regular_closed_days: ["Dec 25", "Jan 1"],
            admission_free: false,
            tiers: [{ audience: "Adult", amount: 18, currency: "EUR" }],
            operator_name: "Parco archeologico del Colosseo",
            official_url: "https://colosseo.it/",
          },
        ],
      });
    }
    if (u === "https://app.audiala.com/api/visit-rules/Q99309") {
      return Response.json({ status: "not_found" });
    }
    return new Response("{}", { status: 404 });
  };
  try {
    const fresh = (await rpc("tools/call", { name: "get_visit_info", arguments: { city: "Rome", monument: "Colosseum" } })).structuredContent;
    assert.equal(fresh.kind, "visit_info");
    assert.equal(fresh.place.wikidata_id, "Q10285");
    assert.equal(fresh.place.url, "https://audiala.com/en/italy/rome/colosseum");
    assert.equal(fresh.visit_info.status, "fresh");
    assert.equal(fresh.visit_info.hours_summary, "Daily 08:30–19:15");
    assert.equal(fresh.visit_info.admission_tiers[0].amount, 18);
    assert.equal(fresh.visit_info.operator_url, "https://colosseo.it/");

    const unverified = (await rpc("tools/call", { name: "get_visit_info", arguments: { city: "Rome", monument: "Pantheon" } })).structuredContent;
    assert.equal(unverified.kind, "visit_info");
    assert.equal(unverified.visit_info.status, "unverified");
    assert.equal(unverified.place.url, "https://audiala.com/en/italy/rome/pantheon");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("get_cultural_routes returns localized provenance links across walks, drives, threads, and entities", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("wave3-atlas-mcp.json")) return Response.json(ATLAS_INDEX);
    return new Response("{}", { status: 404 });
  };
  try {
    const prague = (await rpc("tools/call", { name: "get_cultural_routes", arguments: { query: "Prague", lang: "ja" } })).structuredContent;
    assert.equal(prague.kind, "cultural_routes");
    assert.equal(prague.walks.length, 1);
    assert.equal(prague.walks[0].url, "https://audiala.com/ja/walks/prague-hidden-connections-walk");
    assert.equal(prague.threads.length, 1);
    assert.equal(prague.threads[0].url, "https://audiala.com/ja/threads/prague-charles-iv-verified-anecdote");

    const palladio = (await rpc("tools/call", { name: "get_cultural_routes", arguments: { query: "Andrea Palladio", kind: "entities" } })).structuredContent;
    assert.equal(palladio.kind, "cultural_routes");
    assert.equal(palladio.entities[0].url, "https://audiala.com/entities/andrea-palladio");
    assert.equal(palladio.entities[0].landmarks, 43);

    const drive = (await rpc("tools/call", { name: "get_cultural_routes", arguments: { query: "Munich", kind: "drives", lang: "fr" } })).structuredContent;
    assert.equal(drive.kind, "cultural_routes");
    assert.equal(drive.drives[0].url, "https://audiala.com/fr/drives/berlin-to-munich");
    assert.equal(drive.drives[0].episodes, 74);

    const miss = (await rpc("tools/call", { name: "get_cultural_routes", arguments: { query: "Atlantis" } })).structuredContent;
    assert.equal(miss.kind, "not_found");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
