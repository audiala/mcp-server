import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { WIDGET_HTML } from "../src/widget.js";

function createWidgetHarness() {
  const listeners = {};
  const elements = [];
  const audioInstances = [];
  const parent = { postMessage() {} };

  class Element {
    constructor(tag) {
      this.tagName = tag;
      this.children = [];
      this.listeners = {};
      this.attributes = {};
      this.style = {};
      this.hidden = false;
      this.textContent = "";
      this.innerHTML = "";
      elements.push(this);
    }
    setAttribute(name, value) { this.attributes[name] = value; }
    removeAttribute(name) { delete this.attributes[name]; }
    addEventListener(name, callback) {
      (this.listeners[name] ||= []).push(callback);
    }
    appendChild(child) { this.children.push(child); return child; }
    remove() {}
    getBoundingClientRect() { return { height: 100 }; }
    dispatch(name, event = {}) {
      for (const callback of this.listeners[name] || []) callback(event);
    }
  }

  class FakeAudio {
    constructor() {
      this.listeners = {};
      this.paused = true;
      this.currentTime = 0;
      this.preload = "";
      this.src = "";
      this.removedSource = false;
      this.loadCount = 0;
      audioInstances.push(this);
    }
    addEventListener(name, callback) {
      (this.listeners[name] ||= []).push(callback);
    }
    removeAttribute(name) {
      if (name === "src") this.removedSource = true;
      delete this[name];
    }
    load() { this.loadCount++; }
    pause() {
      this.paused = true;
      for (const callback of this.listeners.pause || []) callback();
    }
    play() {
      this.paused = false;
      for (const callback of this.listeners.play || []) callback();
      return Promise.resolve();
    }
    dispatch(name) {
      for (const callback of this.listeners[name] || []) callback();
    }
  }

  const app = new Element("div");
  const document = {
    documentElement: { setAttribute() {}, style: { setProperty() {} } },
    getElementById() { return app; },
    createElement(tag) { return new Element(tag); },
    createTextNode(text) { return { textContent: text }; },
  };
  const window = {
    parent,
    addEventListener(name, callback) { (listeners[name] ||= []).push(callback); },
  };
  const context = {
    window,
    document,
    Audio: FakeAudio,
    Promise,
    setTimeout() {},
    requestAnimationFrame(callback) { callback(); },
  };

  const script = WIDGET_HTML.match(/<script>([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, context);

  function message(method, params, id) {
    for (const callback of listeners.message || []) {
      callback({
        source: parent,
        data: { jsonrpc: "2.0", method, params, ...(id == null ? {} : { id }) },
      });
    }
  }
  function lifecycle(name) {
    for (const callback of listeners[name] || []) callback();
  }
  function renderAndPlay() {
    message("ui/notifications/tool-result", {
      structuredContent: {
        kind: "place",
        place: { name: "Colosseum", audio_preview_url: "https://s3.audiala.com/preview.mp3", preview_seconds: 45 },
      },
    });
    const audio = audioInstances.at(-1);
    const button = elements.findLast((el) => el.tagName === "button" && el.className === "play");
    button.dispatch("click");
    audio.currentTime = 10;
    audio.dispatch("timeupdate");
    return { audio, button };
  }

  return { audioInstances, elements, lifecycle, message, renderAndPlay };
}

test("widget stops detached audio and resets player state on teardown and page lifecycle", () => {
  const harness = createWidgetHarness();
  const { audio, button } = harness.renderAndPlay();
  assert.equal(audio.paused, false);

  harness.message("ui/resource-teardown", {}, 7);
  assert.equal(audio.paused, true);
  assert.equal(audio.removedSource, true);
  assert.equal(audio.loadCount, 1);
  assert.match(button.innerHTML, /<path/);
  assert.ok(harness.elements.some((el) => el.textContent === "0:00 / 0:45"));

  const pagehide = harness.renderAndPlay().audio;
  harness.lifecycle("pagehide");
  assert.equal(pagehide.paused, true);
  assert.equal(pagehide.removedSource, true);
  assert.equal(pagehide.loadCount, 1);

  const unload = harness.renderAndPlay().audio;
  harness.lifecycle("beforeunload");
  assert.equal(unload.paused, true);
  assert.equal(unload.removedSource, true);
  assert.equal(unload.loadCount, 1);
});
