import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import vm from "node:vm";

let server;
let base;
before(async () => {
  const socket = createServer();
  await new Promise(resolve => socket.listen(0, "127.0.0.1", resolve));
  const { port } = socket.address();
  await new Promise(resolve => socket.close(resolve));
  base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, ["server.mjs"], {
    cwd: new URL(".", import.meta.url),
    env: { ...process.env, PORT: String(port) },
    stdio: "inherit",
  });
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      if ((await fetch(base)).ok) return;
    } catch { /* Wait for the listening socket. */ }
    await delay(100);
  }
  throw new Error("Server did not start");
});
after(async () => {
  if (server && server.exitCode === null) {
    const stopped = new Promise(resolve => server.once("exit", resolve));
    server.kill();
    await stopped;
  }
});

async function post(body) {
  return fetch(`${base}/api/triage`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body,
  });
}

for (const body of ["", "{", "null", "[]", '"text"', "{}",
  '{"text":null}', '{"text":123}', '{"text":[]}', '{"text":""}', '{"text":" \\n\\t "}']) {
  test(`invalid input returns 400: ${JSON.stringify(body)}`, async () => {
    const response = await post(body);
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { status: "invalid_input" });
  });
}

for (const [text, topic] of [["Доставка завтра?", "delivery"], ["Какая стоимость?", "pricing"], ["Здравствуйте", "other"]]) {
  test(`valid AI result: ${topic}`, async () => {
    const response = await post(JSON.stringify({ text }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      status: "ready", topic, draft: "Спасибо за обращение. Уточним детали заявки.",
    });
  });
}

for (const marker of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
  test(`AI failure returns manual review: ${marker}`, async () => {
    const started = performance.now();
    const response = await post(JSON.stringify({ text: marker }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "manual_review", topic: null, draft: null });
    if (marker === "[timeout]") {
      // Enough scheduling slack for CI, still catches waiting the mock's 1,200 ms.
      assert.ok(performance.now() - started < 1000, "AI wait must be bounded");
    }
    const next = await post('{"text":"Здравствуйте"}');
    assert.equal((await next.json()).status, "ready", "Server still accepts requests");
  });
}

// Execute the shipped page script with a minimal DOM and real HTTP requests.
// This catches stale drafts without introducing a browser/package dependency.
async function page(fetchImpl = (url, options) => fetch(new URL(url, base), options)) {
  const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
  const elements = new Map();
  function element(selector) {
    if (!elements.has(selector)) elements.set(selector, {
      textContent: "", value: "", disabled: false, hidden: false,
      addEventListener(type, listener) { this[type] = listener; },
      setAttribute() {}, focus() {},
    });
    return elements.get(selector);
  }
  vm.runInNewContext(html.match(/<script type="module">([\s\S]*?)<\/script>/)[1], {
    document: { querySelector: element }, fetch: fetchImpl,
    AbortController, setTimeout, clearTimeout,
  });
  return {
    element,
    async submit(text) {
      element("#message").value = text;
      await element("form").submit({ preventDefault() {} });
    },
  };
}

test("page clears a previous successful draft on every AI failure", async () => {
  const ui = await page();
  for (const marker of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    await ui.submit("Доставка завтра?");
    assert.match(ui.element("#draft").textContent, /Спасибо/);
    assert.match(ui.element("#topic").textContent, /Доставка/);
    await ui.submit(marker);
    assert.equal(ui.element("#draft").textContent, "");
    assert.equal(ui.element("#topic").textContent, "");
    assert.match(ui.element("#result").textContent, /ручн/i);
    assert.equal(ui.element('button[type="submit"]').disabled, false);
  }
});

test("page rejects whitespace without a request and clears the old draft", async () => {
  const ui = await page(() => { throw new Error("Must not send empty input"); });
  ui.element("#draft").textContent = "Old draft";
  await ui.submit(" \n ");
  assert.equal(ui.element("#draft").textContent, "");
  assert.match(ui.element("#result").textContent, /введите/i);
});

test("page clears the old draft and offers manual review on network failure", async () => {
  const ui = await page(() => Promise.reject(new Error("Offline")));
  ui.element("#draft").textContent = "Old draft";
  await ui.submit("Доставка?");
  assert.equal(ui.element("#draft").textContent, "");
  assert.match(ui.element("#result").textContent, /ручн/i);
  assert.equal(ui.element('button[type="submit"]').disabled, false);
});
