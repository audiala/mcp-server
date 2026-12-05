import assert from "node:assert/strict";
import { test } from "node:test";
import worker from "../src/index.js";

test("directory contract and contact consent enforced through public RPC", async () => {
  const calls = [];
  const pending = [];
  const originalFetch = globalThis.fetch;
  let captureResponse = new Response("{}", { status: 200 });
  let failCapture = false;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body), signal: options.signal });
    if (url === "https://capture.example.test") {
      if (failCapture) throw new Error("network unavailable");
      return captureResponse;
    }
    return new Response("{}", { status: 200 });
  };
  const captureUrl = "https://capture.example.test";
  async function rpc(method, params) {
    const response = await worker.fetch(new Request("https://mcp.example.test/mcp", {
      method: "POST", headers: { "Content-Type": "application/json", "User-Agent": "Claude-User" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }), { MCP_CAPTURE_URL: captureUrl, MCP_CAPTURE_TOKEN: "test-token" },
    { waitUntil(promise) { pending.push(promise); } });
    await Promise.all(pending.splice(0));
    return (await response.json()).result;
  }
  try {
    const initialized = await rpc("initialize", {});
    assert.doesNotMatch(initialized.instructions, /keep your own answer short/i);
    const { tools } = await rpc("tools/list");
    for (const tool of tools.filter(t => t.inputSchema.properties.lang)) {
      assert.deepEqual(tool.inputSchema.properties.lang.enum,
        ["en", "fr", "de", "es", "it", "pt", "ru", "ja", "zh", "cs", "hi"]);
    }
    const contact = tools.find(t => t.name === "audiala_contact_team");
    assert.ok(contact.inputSchema.required.includes("confirmed"));
    assert.equal(contact.inputSchema.properties.confirmed.const, true);
    for (const confirmed of [undefined, false, "true", 1, null, {}, []]) {
      const result = await rpc("tools/call", {
        name: contact.name, arguments: { from_email: "person@example.test", confirmed },
      });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, /confirmation_required/);
    }
    assert.equal(calls.filter(c => c.url === captureUrl).length, 0);
    for (const from_email of ["bad", 123, null]) {
      const result = await rpc("tools/call", {
        name: contact.name, arguments: { from_email, confirmed: true },
      });
      assert.equal(result.isError, true);
    }
    assert.equal(calls.filter(c => c.url === captureUrl).length, 0);
    const result = await rpc("tools/call", {
      name: contact.name, arguments: {
        from_email: "Person@example.test", from_name: "Test Person",
        from_org: "Test Org", purpose: "partnership", confirmed: true,
      },
    });
    assert.ok(!result.isError);
    const captures = calls.filter(c => c.url === captureUrl);
    assert.equal(captures.length, 1);
    assert.equal(captures[0].body.from_email, "person@example.test");
    assert.equal(captures[0].body.from_org, "Test Org");
    assert.ok(captures[0].signal instanceof AbortSignal);

    captureResponse = Response.json({ error: "Too many requests" }, { status: 429 });
    const limited = await rpc("tools/call", {
      name: contact.name, arguments: { from_email: "person@example.test", confirmed: true },
    });
    assert.equal(limited.isError, true);
    assert.equal(limited.structuredContent.kind, "error");
    assert.match(limited.structuredContent.error, /rate-limited/i);
    assert.match(limited.structuredContent.hint, /try again shortly|email .* directly/i);
    assert.match(limited.structuredContent.error, /Too many requests/);
    assert.match(limited.structuredContent.note, /team was not notified/i);

    captureResponse = Response.json({ error: "capture rejected" }, { status: 200 });
    const rejected = await rpc("tools/call", {
      name: contact.name, arguments: { from_email: "person@example.test", confirmed: true },
    });
    assert.equal(rejected.isError, true);
    assert.match(rejected.structuredContent.error, /delivery failed \(HTTP 200\)/i);
    assert.match(rejected.structuredContent.error, /capture rejected/);

    captureResponse = Response.json({ error: "SES unavailable" }, { status: 500 });
    const failed = await rpc("tools/call", {
      name: contact.name, arguments: { from_email: "person@example.test", confirmed: true },
    });
    assert.equal(failed.isError, true);
    assert.match(failed.structuredContent.error, /delivery failed \(HTTP 500\)/i);
    assert.match(failed.structuredContent.error, /SES unavailable/);

    failCapture = true;
    const networkFailure = await rpc("tools/call", {
      name: contact.name, arguments: { from_email: "person@example.test", confirmed: true },
    });
    assert.equal(networkFailure.isError, true);
    assert.match(networkFailure.structuredContent.error, /failed or timed out/i);
    failCapture = false;
    captureResponse = new Response("{}", { status: 200 });
    await rpc("tools/call", {
      name: contact.name, arguments: { purpose: "support", confirmed: true },
    });
    assert.equal(calls.filter(c => c.url === captureUrl).length, 5);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
