import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import worker from "../src/index.js";
import { minifyCss, minifyHtmlDoc, minifyJs } from "../src/minify.js";
import { WIDGET_HTML, WIDGET_HTML_SOURCE } from "../src/widget.js";

const ENV = {
  DESTINATIONS_INDEX_URL: "https://audiala.com/search/en/destinations-index.json",
};

async function rpc(method, params, path = "/mcp", extraHeaders = {}) {
  const res = await worker.fetch(
    new Request(`https://mcp.example.test${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extraHeaders },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
    ENV,
    { waitUntil() {} },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.error, undefined, JSON.stringify(body.error));
  return body.result;
}

test("minifier shrinks WIDGET_HTML while keeping JS valid and preserving literals/<pre>", () => {
  const rawSrcBytes = Buffer.byteLength(WIDGET_HTML_SOURCE, "utf8");
  const rawMinBytes = Buffer.byteLength(WIDGET_HTML, "utf8");
  const jsonSrcBytes = Buffer.byteLength(JSON.stringify(WIDGET_HTML_SOURCE), "utf8");
  const jsonMinBytes = Buffer.byteLength(JSON.stringify(WIDGET_HTML), "utf8");

  assert.ok(rawMinBytes < rawSrcBytes * 0.85, `expected >=15% raw reduction, got ${rawMinBytes}/${rawSrcBytes}`);
  assert.ok(jsonMinBytes < jsonSrcBytes * 0.85, `expected >=15% JSON reduction, got ${jsonMinBytes}/${jsonSrcBytes}`);

  const scriptMatch = WIDGET_HTML.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "minified widget must contain <script>");
  // Compiles cleanly as strict JS with zero syntax errors.
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));

  // Preserves <pre> formatting, string literals, regexes, and unary +/- spacing.
  const html = minifyHtmlDoc('<div>\n  <pre>{\n  "a": 1\n}</pre>\n  <script>var x = a + +b; var re = /a  b/; var s = "keep   spaces";</script>\n</div>');
  assert.ok(html.includes('<pre>{\n  "a": 1\n}</pre>'), html);
  assert.ok(html.includes('var re=/a  b/'), html);
  assert.ok(html.includes('"keep   spaces"'), html);
  assert.doesNotMatch(html, /a\+\+b/);

  assert.equal(minifyCss("/* c */ .a > .b { margin: 0 4px; color: red; }"), ".a>.b{margin:0 4px;color:red}");
  assert.doesNotMatch(minifyJs("var x = a + +b;"), /a\+\+b/);
});

const FIXTURE_INDEX = [
  { t: "city", n: "Sparseville", c: "Testland", u: "/en/testland/sparseville/", g: 0 },
  { t: "place", n: "Empty Tower", c: "Testland", u: "/en/testland/sparseville/empty-tower/" },
  { t: "city", n: "Saint", c: "France", u: "/en/france/saint/", g: 12 },
  { t: "city", n: "Saint-Malo", c: "France", u: "/en/france/saint-malo/", g: 10, q: "Q189153" },
  { t: "city", n: "Saint-Denis", c: "France", u: "/en/france/saint-denis/", g: 8 },
  { t: "city", n: "Saint-Tropez", c: "France", u: "/en/france/saint-tropez/", g: 6 },
  { t: "city", n: "Saint-Etienne", c: "France", u: "/en/france/saint-etienne/", g: 5 },
  { t: "place", n: "Old Gate", c: "France", u: "/en/france/saint/old-gate/" },
];

test("toolResult emits compact JSON, omits optional null/empty fields, and preserves contract fields", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.endsWith("destinations-index.json")) {
      return Response.json(FIXTURE_INDEX);
    }
    return new Response("<html><head><title>Sparse</title></head><body></body></html>", {
      status: 200,
      headers: { "Content-Type": "text/html" },
    });
  };
  try {
    const placeRes = await rpc("tools/call", {
      name: "get_audio_guide_preview",
      arguments: { city: "Sparseville", monument: "Empty Tower" },
    });
    const text = placeRes.content[0].text;
    assert.ok(!text.includes("\n  "), "tool text must be compact single-line JSON");
    assert.deepEqual(JSON.parse(text), placeRes.structuredContent);
    const sc = placeRes.structuredContent;
    assert.equal("image" in sc.place, false, "null image should be omitted");
    assert.equal("image_fallbacks" in sc.place, false, "empty image_fallbacks should be omitted");
    assert.equal("summary" in sc.place, false, "null summary should be omitted");
    assert.equal("audio_preview_url" in sc.place, false, "null audio_preview_url should be omitted");
    assert.equal("lat" in sc.place, false, "null lat should be omitted");
    assert.equal("wikidata_id" in sc.place, false, "null wikidata_id should be omitted");

    const supportRes = await rpc("tools/call", {
      name: "audiala_contact_team",
      arguments: { purpose: "support", confirmed: true, from_email: "user@example.com" },
    });
    assert.equal(supportRes.structuredContent.kind, "contact");
    assert.equal("email" in supportRes.structuredContent, true, "support contact must preserve email: null");
    assert.equal(supportRes.structuredContent.email, null);
    assert.ok(!supportRes.content[0].text.includes("\n  "));

    const legacyPlan = await rpc("tools/call", {
      name: "audiala_plan_trip",
      arguments: { city: "Sparseville", days: 2 },
    });
    assert.deepEqual(legacyPlan.structuredContent.interests, []);
    assert.ok(Array.isArray(legacyPlan.structuredContent.top_places));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("get_city_overview fetches only the primary city HTML page across multi-city matches", async () => {
  const originalFetch = globalThis.fetch;
  const pageFetches = [];
  globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.endsWith("destinations-index.json")) {
      return Response.json(FIXTURE_INDEX);
    }
    if (url.startsWith("https://audiala.com/")) {
      pageFetches.push(url);
      return new Response(
        '<html><head><meta property="og:description" content="Primary city"></head><body data-city-id="Q12345"></body></html>',
        { status: 200, headers: { "Content-Type": "text/html" } },
      );
    }
    return new Response("{}", { status: 200 });
  };
  try {
    const res = await rpc("tools/call", { name: "get_city_overview", arguments: { name: "Saint" } });
    assert.deepEqual(pageFetches, ["https://audiala.com/en/france/saint"], "must fetch only the primary city page");

    const matches = res.structuredContent.matches;
    assert.equal(matches.length, 5);
    assert.match(matches[0].open_in_app, /^https:\/\/audiala\.app\/c\/Q12345\?/);
    assert.match(matches[1].open_in_app, /^https:\/\/audiala\.app\/c\/Q189153\?/);
    assert.match(matches[2].open_in_app, /^https:\/\/audiala\.com\/download\?/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("static endpoints serve minified/compact payloads with Cache-Control, ETag, 304, HEAD & CORS Max-Age", async () => {
  // Landing page GET / HEAD / 304
  const getLanding = await worker.fetch(new Request("https://mcp.example.test/"), ENV, { waitUntil() {} });
  assert.equal(getLanding.status, 200);
  const landingEtag = getLanding.headers.get("ETag");
  assert.match(landingEtag || "", /^W\/"/);
  assert.equal(getLanding.headers.get("Cache-Control"), "public, max-age=3600, stale-while-revalidate=86400");
  const landingHtml = await getLanding.text();
  assert.ok(landingHtml.includes('<pre>{\n  "mcpServers":'), "landing <pre> config snippet preserved");

  const headLanding = await worker.fetch(new Request("https://mcp.example.test/", { method: "HEAD" }), ENV, { waitUntil() {} });
  assert.equal(headLanding.status, 200);
  assert.equal(headLanding.headers.get("ETag"), landingEtag);
  assert.equal(await headLanding.text(), "");

  const notModLanding = await worker.fetch(
    new Request("https://mcp.example.test/", { headers: { "If-None-Match": landingEtag } }),
    ENV,
    { waitUntil() {} },
  );
  assert.equal(notModLanding.status, 304);
  assert.equal(await notModLanding.text(), "");

  // /.well-known/mcp.json GET / HEAD / 304 (including multi-tag & strong-tag matching)
  const getWellKnown = await worker.fetch(new Request("https://mcp.example.test/.well-known/mcp.json"), ENV, { waitUntil() {} });
  assert.equal(getWellKnown.status, 200);
  const wkEtag = getWellKnown.headers.get("ETag");
  assert.match(wkEtag || "", /^W\/"/);
  assert.equal(getWellKnown.headers.get("Cache-Control"), "public, max-age=3600, stale-while-revalidate=86400");
  const wkText = await getWellKnown.text();
  assert.ok(!wkText.includes("\n  "), "well-known JSON must be compact");
  assert.equal(JSON.parse(wkText).protocol, "mcp");

  const strongForm = wkEtag.replace(/^W\//, "");
  const notModWk = await worker.fetch(
    new Request("https://mcp.example.test/.well-known/mcp.json", {
      headers: { "If-None-Match": `"other", ${strongForm}` },
    }),
    ENV,
    { waitUntil() {} },
  );
  assert.equal(notModWk.status, 304);
  assert.equal(await notModWk.text(), "");

  const headWk = await worker.fetch(
    new Request("https://mcp.example.test/.well-known/mcp.json", { method: "HEAD" }),
    ENV,
    { waitUntil() {} },
  );
  assert.equal(headWk.status, 200);
  assert.equal(await headWk.text(), "");

  // OPTIONS preflight caches CORS for 24h
  const preflight = await worker.fetch(new Request("https://mcp.example.test/mcp", { method: "OPTIONS" }), ENV, { waitUntil() {} });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("Access-Control-Max-Age"), "86400");

  // Favicon redirect includes Cache-Control and supports HEAD
  for (const [method, path] of [["GET", "/favicon.ico"], ["HEAD", "/favicon.png"]]) {
    const fav = await worker.fetch(new Request(`https://mcp.example.test${path}`, { method }), ENV, { waitUntil() {} });
    assert.equal(fav.status, 301);
    assert.equal(fav.headers.get("Location"), "https://audiala.com/favicon-192.png");
    assert.equal(fav.headers.get("Cache-Control"), "public, max-age=86400");
  }
});
