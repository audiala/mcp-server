/**
 * Audiala card — the MCP Apps view rendered by ChatGPT, Claude and other
 * MCP Apps hosts next to get_city_overview / get_audio_guide_preview /
 * get_trip_planner_link results.
 *
 * Single self-contained HTML document (no build step, no external scripts).
 * Talks to the host over the MCP Apps postMessage bridge (SEP-1865,
 * protocol 2026-01-26) and falls back to ChatGPT's legacy `window.openai`
 * globals when present.
 *
 * Renders the tool's `structuredContent`:
 *   kind "place"            → hero, summary, 45-second audio preview, app CTA
 *   kind "city" | "plan"    → hero, top places (tap = ask for that guide), app CTA
 *   kind "place_candidates" → closest guides in the city
 *   kind "not_found"        → nothing matched (message from the server)
 *
 * The 45-second preview mirrors the audiala.com place-page preview;
 * the full narration stays in the app.
 */

import { minifyHtmlDoc } from "./minify.js";

export const WIDGET_URI = "ui://audiala/card-v1.html";

// Origins the view loads images/audio from. Kept in sync with the hosts the
// Hugo pages reference (og:image on places, Pexels heroes on cities, audio
// previews on S3).
export const WIDGET_RESOURCE_DOMAINS = [
  "https://audiala.com",
  "https://s3.audiala.com",
  "https://images.pexels.com",
  "https://images.unsplash.com",
  "https://upload.wikimedia.org",
];

export const WIDGET_HTML_SOURCE = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Audiala</title>
<style>
  :root {
    --ink: #1D3935;
    --sun: #F3C43D;
    --cream: #FAF2E2;
    --bg: var(--color-background-primary, #ffffff);
    --surface: var(--color-background-secondary, #f6f4ee);
    --fg: var(--color-text-primary, #16201e);
    --muted: var(--color-text-secondary, #5b6966);
    --line: var(--color-border-primary, rgba(29, 57, 53, 0.12));
    --btn-bg: var(--ink);
    --btn-fg: #ffffff;
    --radius: var(--border-radius-lg, 14px);
    --font: var(--font-sans, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif);
    color-scheme: light;
  }
  :root[data-theme="dark"] {
    --bg: var(--color-background-primary, #161a1a);
    --surface: var(--color-background-secondary, #20262a);
    --fg: var(--color-text-primary, #f2f0ea);
    --muted: var(--color-text-secondary, #a9b4b1);
    --line: var(--color-border-primary, rgba(255, 255, 255, 0.12));
    --btn-bg: var(--sun);
    --btn-fg: #16201e;
    color-scheme: dark;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: transparent; }
  body { font-family: var(--font); color: var(--fg); font-size: 14px; line-height: 1.45; }
  .card { background: var(--bg); border-radius: var(--radius); overflow: hidden; }
  .hero { position: relative; aspect-ratio: 16 / 7; background: var(--surface); overflow: hidden; }
  .hero img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .hero .badge {
    position: absolute; left: 12px; bottom: 12px; display: inline-flex; align-items: center; gap: 6px;
    background: rgba(250, 242, 226, 0.94); color: var(--ink); font-weight: 600; font-size: 12px;
    padding: 5px 10px; border-radius: 999px;
  }
  .hero .badge svg { width: 14px; height: 14px; }
  .hero.noimg { aspect-ratio: auto; background: none; padding: 14px 16px 0; }
  .hero.noimg .badge { position: static; background: var(--surface); color: var(--fg); }
  .body { padding: 14px 16px 16px; }
  .eyebrow { color: var(--muted); font-size: 12px; font-weight: 500; letter-spacing: 0.01em; }
  h1 { font-size: 20px; line-height: 1.2; margin: 2px 0 6px; font-weight: 700; }
  .summary { color: var(--fg); opacity: 0.9; margin: 0 0 12px; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .meta { color: var(--muted); font-size: 12px; margin: -2px 0 10px; }
  .player {
    display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 12px;
    background: var(--surface); border: 1px solid var(--line); margin-bottom: 12px;
  }
  .play {
    flex: none; width: 40px; height: 40px; border-radius: 50%; border: 0; cursor: pointer;
    background: var(--btn-bg); color: var(--btn-fg); display: grid; place-items: center;
  }
  .play svg { width: 18px; height: 18px; }
  .track { flex: 1; min-width: 0; }
  .track-label { font-size: 12px; color: var(--muted); display: flex; justify-content: space-between; gap: 8px; }
  .bar { height: 4px; border-radius: 2px; background: var(--line); margin-top: 6px; overflow: hidden; }
  .bar > i { display: block; height: 100%; width: 0%; background: var(--btn-bg); transition: width 0.2s linear; }
  .ended { font-size: 12px; color: var(--fg); margin: -4px 0 12px; }
  .actions { display: flex; flex-wrap: wrap; gap: 8px; }
  .btn {
    appearance: none; border: 1px solid var(--line); background: transparent; color: var(--fg);
    font: inherit; font-weight: 600; font-size: 13px; padding: 9px 14px; border-radius: 999px; cursor: pointer;
  }
  .btn.primary { background: var(--btn-bg); color: var(--btn-fg); border-color: transparent; }
  .btn:focus-visible, .play:focus-visible, .row:focus-visible { outline: 2px solid var(--sun); outline-offset: 2px; }
  .list { list-style: none; margin: 4px 0 14px; padding: 0; border-top: 1px solid var(--line); }
  .row {
    display: flex; align-items: center; gap: 10px; width: 100%; padding: 9px 2px; border: 0;
    border-bottom: 1px solid var(--line); background: none; color: var(--fg); font: inherit; text-align: left; cursor: pointer;
  }
  .row .n { flex: none; width: 22px; height: 22px; border-radius: 50%; background: var(--surface); color: var(--muted); font-size: 11px; font-weight: 600; display: grid; place-items: center; }
  .row .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .row .go { flex: none; color: var(--muted); font-size: 12px; }
  .section { font-size: 12px; font-weight: 600; color: var(--muted); margin: 6px 0 2px; text-transform: uppercase; letter-spacing: 0.04em; }
  .skeleton { padding: 16px; }
  .skeleton div { background: var(--surface); border-radius: 8px; height: 14px; margin-bottom: 10px; }
  .skeleton .h { height: 110px; border-radius: 12px; }
  .foot { color: var(--muted); font-size: 11px; margin-top: 12px; }
</style>
</head>
<body>
<div id="app" class="card"><div class="skeleton"><div class="h"></div><div style="width:40%"></div><div style="width:75%"></div></div></div>
<script>
(function () {
  "use strict";

  var I18N = {
    en: { guide: "Audio guide", city: "City guide", guides: "audio guides", offline: "works offline",
      preview: "Preview", previewDone: "Preview finished — the full story continues in Audiala.",
      full: "Listen to the full guide", openCity: "Explore in Audiala", plan: "Build my {d}-day plan", planner: "Open the trip planner",
      web: "Read on audiala.com", top: "Top places", play: "Guide", closest: "Closest guides in {c}",
      notFound: "No Audiala guide matched “{q}”.", ask: "Play the Audiala audio guide for {p} in {c}" },
    fr: { guide: "Audioguide", city: "Guide de ville", guides: "audioguides", offline: "fonctionne hors ligne",
      preview: "Extrait", previewDone: "Fin de l’extrait — la suite de l’histoire est dans Audiala.",
      full: "Écouter le guide complet", openCity: "Explorer dans Audiala", plan: "Créer mon plan de {d} jours", planner: "Ouvrir le planificateur de voyage",
      web: "Lire sur audiala.com", top: "Lieux incontournables", play: "Guide", closest: "Guides proches à {c}",
      notFound: "Aucun guide Audiala pour « {q} ».", ask: "Lance l’audioguide Audiala pour {p} à {c}" },
    de: { guide: "Audioguide", city: "Stadtführer", guides: "Audioguides", offline: "funktioniert offline",
      preview: "Hörprobe", previewDone: "Hörprobe beendet – die ganze Geschichte gibt es in Audiala.",
      full: "Ganzen Guide anhören", openCity: "In Audiala entdecken", plan: "Meinen {d}-Tage-Plan erstellen", planner: "Reiseplaner öffnen",
      web: "Auf audiala.com lesen", top: "Top-Orte", play: "Guide", closest: "Ähnliche Guides in {c}",
      notFound: "Kein Audiala-Guide für „{q}“ gefunden.", ask: "Spiele den Audiala-Audioguide für {p} in {c}" },
    es: { guide: "Audioguía", city: "Guía de la ciudad", guides: "audioguías", offline: "funciona sin conexión",
      preview: "Avance", previewDone: "Fin del avance: la historia completa sigue en Audiala.",
      full: "Escuchar la guía completa", openCity: "Explorar en Audiala", plan: "Crear mi plan de {d} días", planner: "Abrir el planificador de viajes",
      web: "Leer en audiala.com", top: "Lugares destacados", play: "Guía", closest: "Guías cercanas en {c}",
      notFound: "Ninguna guía de Audiala para «{q}».", ask: "Reproduce la audioguía de Audiala de {p} en {c}" },
    it: { guide: "Audioguida", city: "Guida della città", guides: "audioguide", offline: "funziona offline",
      preview: "Anteprima", previewDone: "Anteprima finita: la storia completa continua su Audiala.",
      full: "Ascolta la guida completa", openCity: "Esplora in Audiala", plan: "Crea il mio piano di {d} giorni", planner: "Apri il pianificatore di viaggio",
      web: "Leggi su audiala.com", top: "Luoghi da non perdere", play: "Guida", closest: "Guide vicine a {c}",
      notFound: "Nessuna guida Audiala per «{q}».", ask: "Riproduci l’audioguida Audiala di {p} a {c}" },
    pt: { guide: "Audioguia", city: "Guia da cidade", guides: "audioguias", offline: "funciona offline",
      preview: "Prévia", previewDone: "Fim da prévia — a história completa continua no Audiala.",
      full: "Ouvir o guia completo", openCity: "Explorar no Audiala", plan: "Criar meu plano de {d} dias", planner: "Abrir o planejador de viagem",
      web: "Ler em audiala.com", top: "Lugares imperdíveis", play: "Guia", closest: "Guias próximos em {c}",
      notFound: "Nenhum guia Audiala para “{q}”.", ask: "Toque o audioguia Audiala de {p} em {c}" },
    cs: { guide: "Audioprůvodce", city: "Průvodce městem", guides: "audioprůvodců", offline: "funguje offline",
      preview: "Ukázka", previewDone: "Ukázka skončila — celý příběh pokračuje v aplikaci Audiala.",
      full: "Poslechnout celého průvodce", openCity: "Prozkoumat v Audiale", plan: "Vytvořit můj plán na {d} dní", planner: "Otevřít plánovač cest",
      web: "Číst na audiala.com", top: "Nejlepší místa", play: "Průvodce", closest: "Nejbližší průvodci ve městě {c}",
      notFound: "Pro „{q}“ nebyl nalezen žádný průvodce Audiala.", ask: "Přehraj audioprůvodce Audiala pro {p} ve městě {c}" },
    ru: { guide: "Аудиогид", city: "Гид по городу", guides: "аудиогидов", offline: "работает офлайн",
      preview: "Фрагмент", previewDone: "Фрагмент завершён — полная история ждёт в Audiala.",
      full: "Слушать полный гид", openCity: "Открыть в Audiala", plan: "Составить план на {d} дн.", planner: "Открыть планировщик поездки",
      web: "Читать на audiala.com", top: "Главные места", play: "Гид", closest: "Похожие гиды: {c}",
      notFound: "Гид Audiala по запросу «{q}» не найден.", ask: "Включи аудиогид Audiala для места {p} ({c})" },
    ja: { guide: "音声ガイド", city: "都市ガイド", guides: "件の音声ガイド", offline: "オフライン対応",
      preview: "試聴", previewDone: "試聴が終了しました — 続きは Audiala でお聴きいただけます。",
      full: "ガイド全編を聴く", openCity: "Audiala で探索", plan: "{d}日間のプランを作成", planner: "旅行プランナーを開く",
      web: "audiala.com で読む", top: "必見スポット", play: "ガイド", closest: "{c} の近いガイド",
      notFound: "「{q}」に一致する Audiala ガイドが見つかりませんでした。", ask: "{c}の{p}の Audiala 音声ガイドを再生して" },
    zh: { guide: "语音导览", city: "城市导览", guides: "个语音导览", offline: "支持离线使用",
      preview: "试听", previewDone: "试听结束 —— 完整故事尽在 Audiala。",
      full: "收听完整导览", openCity: "在 Audiala 探索", plan: "生成我的 {d} 天行程", planner: "打开行程规划",
      web: "在 audiala.com 阅读", top: "热门景点", play: "导览", closest: "{c} 的相近导览",
      notFound: "未找到与“{q}”匹配的 Audiala 导览。", ask: "播放 {c}{p} 的 Audiala 语音导览" },
    hi: { guide: "ऑडियो गाइड", city: "शहर गाइड", guides: "ऑडियो गाइड", offline: "ऑफ़लाइन काम करता है",
      preview: "झलक", previewDone: "झलक समाप्त — पूरी कहानी Audiala में जारी है।",
      full: "पूरा गाइड सुनें", openCity: "Audiala में देखें", plan: "मेरी {d}-दिन की योजना बनाएँ", planner: "ट्रिप प्लानर खोलें",
      web: "audiala.com पर पढ़ें", top: "प्रमुख स्थान", play: "गाइड", closest: "{c} में मिलते-जुलते गाइड",
      notFound: "“{q}” के लिए कोई Audiala गाइड नहीं मिला।", ask: "{c} में {p} के लिए Audiala ऑडियो गाइड चलाएँ" }
  };

  var state = { data: null, ctx: {} };
  var app = document.getElementById("app");
  var audioPlayers = [];

  function stopAudioPlayers() {
    audioPlayers.forEach(function (stop) { stop(); });
    audioPlayers = [];
  }

  window.addEventListener("pagehide", stopAudioPlayers);
  window.addEventListener("beforeunload", stopAudioPlayers);

  // ── MCP Apps bridge (postMessage JSON-RPC) ────────────────────────────────
  var nextId = 1;
  var pending = {};
  function post(msg) { window.parent.postMessage(msg, "*"); }
  function request(method, params, timeoutMs) {
    var id = nextId++;
    post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    return new Promise(function (resolve, reject) {
      pending[id] = { resolve: resolve, reject: reject };
      setTimeout(function () {
        if (pending[id]) { delete pending[id]; reject(new Error("timeout")); }
      }, timeoutMs || 4000);
    });
  }
  function notify(method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); }

  window.addEventListener("message", function (event) {
    if (event.source !== window.parent) return;
    var m = event.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.id != null && !m.method) {
      var p = pending[m.id];
      if (p) { delete pending[m.id]; m.error ? p.reject(m.error) : p.resolve(m.result); }
      return;
    }
    switch (m.method) {
      case "ui/notifications/tool-result":
        if (m.params && m.params.structuredContent) render(m.params.structuredContent);
        break;
      case "ui/notifications/host-context-changed":
        applyContext(m.params);
        break;
      case "ui/resource-teardown":
        stopAudioPlayers();
        if (m.id != null) post({ jsonrpc: "2.0", id: m.id, result: {} });
        break;
      case "ping":
        if (m.id != null) post({ jsonrpc: "2.0", id: m.id, result: {} });
        break;
    }
  });

  function applyContext(ctx) {
    if (!ctx) return;
    for (var k in ctx) state.ctx[k] = ctx[k];
    var theme = state.ctx.theme || (window.openai && window.openai.theme);
    if (theme) document.documentElement.setAttribute("data-theme", theme);
    var vars = state.ctx.styles && state.ctx.styles.variables;
    if (vars) for (var name in vars) if (vars[name]) document.documentElement.style.setProperty(name, vars[name]);
  }

  request("ui/initialize", {
    appInfo: { name: "audiala-card", version: "1.0.0" },
    appCapabilities: { availableDisplayModes: ["inline"] },
    protocolVersion: "2026-01-26"
  }).then(function (result) {
    applyContext(result && result.hostContext);
    notify("ui/notifications/initialized", {});
  }).catch(function () { /* legacy host: window.openai path below */ });

  // ChatGPT legacy globals (pre-MCP Apps hosts).
  function fromOpenAI() {
    var o = window.openai;
    if (!o) return;
    if (o.theme) applyContext({ theme: o.theme });
    if (o.toolOutput && o.toolOutput.kind) render(o.toolOutput);
  }
  window.addEventListener("openai:set_globals", fromOpenAI);
  fromOpenAI();

  function openLink(url) {
    if (!url) return;
    if (window.openai && typeof window.openai.openExternal === "function") {
      try { window.openai.openExternal({ href: url }); return; } catch (e) { /* fall through */ }
    }
    request("ui/open-link", { url: url }).catch(function () {
      window.open(url, "_blank", "noopener");
    });
  }

  function askModel(text) {
    if (window.openai && typeof window.openai.sendFollowUpMessage === "function") {
      window.openai.sendFollowUpMessage({ prompt: text });
      return;
    }
    request("ui/message", { role: "user", content: [{ type: "text", text: text }] }).catch(function () {});
  }

  // Report content height so hosts with flexible iframes size us correctly.
  // Measure the card itself (the iframe viewport can be taller than the
  // content) and report it through both the MCP Apps notification and
  // ChatGPT's notifyIntrinsicHeight, so the host shrinks the frame to fit.
  var lastH = 0;
  function reportSize() {
    var h = Math.ceil(app.getBoundingClientRect().height);
    if (h && h !== lastH) {
      lastH = h;
      notify("ui/notifications/size-changed", { width: Math.ceil(document.documentElement.clientWidth), height: h });
      if (window.openai && typeof window.openai.notifyIntrinsicHeight === "function") {
        try { window.openai.notifyIntrinsicHeight(h); } catch (e) { /* older host */ }
      }
    }
  }
  if (window.ResizeObserver) new ResizeObserver(reportSize).observe(app);

  // ── Rendering ─────────────────────────────────────────────────────────────
  function t(key, vars) {
    var rawLang = (state.data && state.data.lang) || "en";
    var lang = String(rawLang).slice(0, 2).toLowerCase();
    var s = (I18N[lang] || I18N.en)[key] || I18N.en[key] || key;
    if (vars) for (var k in vars) s = s.split("{" + k + "}").join(vars[k]);
    return s;
  }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (k === "class") node.className = attrs[k];
      else if (k === "text") node.textContent = attrs[k];
      else if (k.indexOf("on") === 0) node.addEventListener(k.slice(2), attrs[k]);
      else node.setAttribute(k, attrs[k]);
    }
    (children || []).forEach(function (c) { if (c) node.appendChild(c); });
    return node;
  }
  var HEADPHONES = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 14v-2a9 9 0 0 1 18 0v2"/><path d="M21 16a2 2 0 0 1-2 2h-1v-6h1a2 2 0 0 1 2 2zM3 16a2 2 0 0 0 2 2h1v-6H5a2 2 0 0 0-2 2z"/></svg>';
  var PLAY = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>';
  var PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/></svg>';

  function hero(image, badge, fallbacks) {
    var wrap = el("div", { class: image ? "hero" : "hero noimg" });
    if (image) {
      var queue = (fallbacks || []).slice();
      var img = el("img", { src: image, alt: "", loading: "lazy" });
      img.addEventListener("error", function () {
        if (queue.length) { img.src = queue.shift(); return; }
        img.remove();
        wrap.className = "hero noimg";
        reportSize();
      });
      img.addEventListener("load", reportSize);
      wrap.appendChild(img);
    }
    var b = el("span", { class: "badge" });
    b.innerHTML = HEADPHONES;
    b.appendChild(document.createTextNode(badge));
    wrap.appendChild(b);
    return wrap;
  }

  function fmt(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    return Math.floor(sec / 60) + ":" + String(sec % 60).padStart(2, "0");
  }

  function player(src, limit, onEnd) {
    var audio = new Audio();
    audio.preload = "none";
    audio.src = src;
    var btn = el("button", { class: "play", type: "button", "aria-label": t("preview") });
    btn.innerHTML = PLAY;
    var fill = el("i");
    var time = el("span", { text: "0:00 / " + fmt(limit) });
    var box = el("div", { class: "player" }, [
      btn,
      el("div", { class: "track" }, [
        el("div", { class: "track-label" }, [el("span", { text: t("preview") }), time]),
        el("div", { class: "bar" }, [fill])
      ])
    ]);
    var done = false;
    function stop() {
      audio.pause();
      audio.removeAttribute("src");
      audio.load();
      audio.currentTime = 0;
      fill.style.width = "0%";
      time.textContent = "0:00 / " + fmt(limit);
      btn.innerHTML = PLAY;
    }
    audioPlayers.push(stop);
    function finish() {
      audio.pause();
      if (!done) { done = true; onEnd(); }
    }
    btn.addEventListener("click", function () {
      if (audio.paused) {
        if (audio.currentTime >= limit) audio.currentTime = 0;
        audio.play().catch(function () {});
      } else audio.pause();
    });
    audio.addEventListener("play", function () { btn.innerHTML = PAUSE; });
    audio.addEventListener("pause", function () { btn.innerHTML = PLAY; });
    audio.addEventListener("ended", finish);
    audio.addEventListener("timeupdate", function () {
      var cur = Math.min(audio.currentTime, limit);
      fill.style.width = (100 * cur / limit) + "%";
      time.textContent = fmt(cur) + " / " + fmt(limit);
      if (audio.currentTime >= limit) finish();
    });
    return box;
  }

  function placeList(items, cityName) {
    var list = el("ul", { class: "list" });
    items.forEach(function (p, i) {
      list.appendChild(el("li", null, [
        el("button", {
          class: "row", type: "button",
          onclick: function () { askModel(t("ask", { p: p.name, c: cityName })); }
        }, [
          el("span", { class: "n", text: String(i + 1) }),
          el("span", { class: "t", text: p.name }),
          el("span", { class: "go", text: t("play") + " ›" })
        ])
      ]));
    });
    return list;
  }

  function renderPlace(d) {
    var p = d.place || {};
    var c = d.city || {};
    var links = d.links || {};
    var body = el("div", { class: "body" }, [
      el("div", { class: "eyebrow", text: [c.name, c.country].filter(Boolean).join(", ") }),
      el("h1", { text: p.name || "" }),
      p.summary ? el("p", { class: "summary", text: p.summary }) : null
    ]);
    var endNote = el("div", { class: "ended", text: t("previewDone") });
    endNote.hidden = true;
    if (p.audio_preview_url) {
      body.appendChild(player(p.audio_preview_url, p.preview_seconds || 45, function () {
        endNote.hidden = false;
        reportSize();
      }));
      body.appendChild(endNote);
    }
    body.appendChild(el("div", { class: "actions" }, [
      el("button", { class: "btn primary", type: "button", text: t("full"), onclick: function () { openLink(links.listen_in_app); } }),
      p.url ? el("button", { class: "btn", type: "button", text: t("web"), onclick: function () { openLink(p.url); } }) : null
    ]));
    // No offer or pricing in the card: OpenAI's plugin rules ban promotions.
    var offline = t("offline");
    body.appendChild(el("div", { class: "foot", text: offline.charAt(0).toUpperCase() + offline.slice(1) }));
    return [hero(p.image, t("guide"), p.image_fallbacks), body];
  }

  function renderCity(d) {
    var c = d.city || {};
    var links = d.links || {};
    var isPlan = d.kind === "plan";
    var mobile = state.ctx.platform === "mobile";
    // Phones: the exact city in the app (plan: the city, where its planner
    // starts). Computers: the web app city page / the prefilled browser planner.
    var top = (d.matches && d.matches[0]) || {};
    var appUrl = d.open_in_app || top.open_in_app || links.download;
    var primaryUrl = mobile ? appUrl : (links.app_url || appUrl);
    var body = el("div", { class: "body" }, [
      el("div", { class: "eyebrow", text: c.country || "" }),
      el("h1", { text: c.name || "" }),
      c.guides_count ? el("div", { class: "meta", text: c.guides_count + " " + t("guides") + " · " + t("offline") }) : null,
      c.summary ? el("p", { class: "summary", text: c.summary }) : null
    ]);
    var places = d.top_places || [];
    if (places.length) {
      body.appendChild(el("div", { class: "section", text: t("top") }));
      body.appendChild(placeList(places, c.name));
    }
    body.appendChild(el("div", { class: "actions" }, [
      el("button", {
        class: "btn primary", type: "button",
        text: isPlan ? (d.days ? t("plan", { d: d.days }) : t("planner")) : t("openCity"),
        onclick: function () { openLink(primaryUrl); }
      }),
      c.url ? el("button", { class: "btn", type: "button", text: t("web"), onclick: function () { openLink(c.url); } }) : null
    ]));
    return [hero(c.image, t("city"), c.image_fallbacks), body];
  }

  function renderNotFound(d) {
    return [el("div", { class: "body" }, [
      el("h1", { text: t("notFound", { q: d.query || "" }) }),
      d.message ? el("p", { class: "summary", text: d.message }) : null
    ])];
  }

  function renderCandidates(d) {
    var c = d.city || {};
    var body = el("div", { class: "body" }, [
      el("div", { class: "eyebrow", text: [c.name, c.country].filter(Boolean).join(", ") }),
      el("h1", { text: t("notFound", { q: d.query || "" }) })
    ]);
    var items = d.suggestions || [];
    if (items.length) {
      body.appendChild(el("div", { class: "section", text: t("closest", { c: c.name || "" }) }));
      body.appendChild(placeList(items, c.name));
    }
    return [body];
  }

  function render(d) {
    if (!d || !d.kind) return;
    stopAudioPlayers();
    state.data = d;
    document.documentElement.lang = d.lang || "en";
    var nodes = d.kind === "place" ? renderPlace(d)
      : d.kind === "place_candidates" ? renderCandidates(d)
      : d.kind === "not_found" ? renderNotFound(d)
      : (d.kind === "city" || d.kind === "plan") ? renderCity(d)
      : null;
    if (!nodes) return;
    app.textContent = "";
    nodes.forEach(function (n) { app.appendChild(n); });
    requestAnimationFrame(reportSize);
  }
})();
</script>
</body>
</html>`;

export const WIDGET_HTML = minifyHtmlDoc(WIDGET_HTML_SOURCE);
