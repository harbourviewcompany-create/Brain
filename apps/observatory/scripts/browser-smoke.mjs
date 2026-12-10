import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, firefox, webkit, devices } from "playwright";

const baseURL = process.argv[2];
const storageState = process.argv[3];
assert.ok(baseURL && storageState, "local fixture URL and synthetic operator state required");
const origin = new URL(baseURL).origin;
assert.equal(origin, "http://127.0.0.1:3000", "must use isolated local fixture");
await mkdir("evidence", { recursive: true });

const failures = [];
// Separate controlled cases; every case is required, not a retry or waiver.
for (const [name, engine, device, touch, stress, trace, reduced] of [
  ["chromium-desktop", chromium, devices["Desktop Chrome"], false, true, true, false],
  ["firefox-desktop", firefox, devices["Desktop Firefox"], false, true, true, false],
  ["webkit-iphone-baseline", webkit, devices["iPhone 13"], true, false, false, false],
  ["webkit-iphone-stress-untraced", webkit, devices["iPhone 13"], true, true, false, false],
  ["webkit-iphone", webkit, devices["iPhone 13"], true, true, true, false],
  ["webkit-iphone-reduced-motion", webkit, devices["iPhone 13"], true, true, true, true],
]) {
  let browser;
  let context;
  let page;
  const exceptions = [];
  const networkFailures = [];
  let stage = "launch";
  let tracingStarted = false;
  const checkpoints = [];
  const mark = (next) => { stage = next; checkpoints.push({ stage, elapsedMs: Math.round(performance.now()) }); console.log(name + ": " + stage); };
  try {
    browser = await engine.launch();
    context = await browser.newContext({ ...device, baseURL, storageState, reducedMotion: reduced ? "reduce" : "no-preference" });
    // Fixture-only diagnostic capture: no live credentials or remote data.
    await context.route("**/*", (route) => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    if (trace) {
      await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
      tracingStarted = true;
    }
    page = await context.newPage();
    page.on("pageerror", (error) => { exceptions.push(error.message); console.error(name + ": " + error.message); });
    page.on("crash", () => { exceptions.push("browser page crashed"); });
    page.on("requestfailed", (request) => {
      const url = new URL(request.url());
      if (url.origin === origin) networkFailures.push({ path: url.pathname, error: request.failure()?.errorText });
    });
    page.setDefaultTimeout(20000);
    if (stress) await page.addInitScript(() => {
      for (const method of ["getItem", "setItem"]) {
        Object.defineProperty(Storage.prototype, method, {
          configurable: true, value() { throw new DOMException("Storage blocked", "SecurityError"); },
        });
      }
    });
    if (stress) await page.route("**/api/brain/evidence", (route) => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ items: [{ id: "malformed", claim: "missing provenance" }] }),
    }));
    mark("navigation");
    const response = await page.goto("/visualization", { waitUntil: "domcontentloaded" });
    assert.ok(response?.ok(), name + ": navigation failed");
    mark("dashboard");
    await page.getByRole("textbox", { name: "Command the Brain" }).waitFor({ state: "visible" });
    if (stress) await page.getByText("READ DEGRADATION", { exact: true }).first().waitFor({ state: "visible", timeout: 30000 });
    else await page.getByLabel("Live Brain status").getByText(/^(ACTIVE|QUIET|DEGRADED)$/).waitFor({ state: "visible", timeout: 30000 });
    const graph = page.getByRole("button", { name: "Graph", exact: true });
    await graph.waitFor({ state: "visible" });
    // Capture layout and hit-testing independently of Playwright actionability.
    mark("geometry");
    const geometry = await graph.evaluate(async (el) => {
      const samples = [];
      for (let i = 0; i < 8; i++) {
        const r = el.getBoundingClientRect();
        const target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        const s = getComputedStyle(el);
        samples.push({ x: r.x, y: r.y, width: r.width, height: r.height,
          hit: target === el || el.contains(target), display: s.display, visibility: s.visibility,
          pointerEvents: s.pointerEvents, transform: s.transform,
          scrollY: window.scrollY, viewport: [innerWidth, innerHeight] });
        await new Promise((resolve) => setTimeout(resolve, 75));
      }
      return samples;
    });
    await writeFile("evidence/" + name + "-geometry.json", JSON.stringify(geometry, null, 2));
    if (touch) {
      const motion = await page.locator('[data-state]').first().evaluate(el =>
        [...el.querySelectorAll("*")].filter(node => getComputedStyle(node).animationName !== "none").length);
      assert.equal(motion, 0, name + ": touch rendering must not run ornamental CSS animations");
    }
    mark("graph-open");
    if (touch) await graph.tap(); else await graph.click();
    const dialog = page.getByRole("dialog", { name: "Brain cognitive graph inspector" });
    await dialog.waitFor({ state: "visible" });
    await page.locator("canvas.cognitive-field__canvas").waitFor({ state: "visible" });
    mark("graph-list");
    const list = dialog.getByRole("button", { name: "List", exact: true });
    if (touch) await list.tap(); else await list.click();
    await dialog.getByLabel("Accessible cognitive graph list").waitFor({ state: "visible" });
    const canvas = dialog.getByRole("button", { name: "Canvas", exact: true });
    if (touch) await canvas.tap(); else await canvas.click();
    await page.locator("canvas.cognitive-field__canvas").waitFor({ state: "visible" });
    mark("graph-close");
    const close = page.getByRole("button", { name: "Close cognitive graph inspector" });
    if (touch) await close.tap(); else await close.click();
    await dialog.waitFor({ state: "hidden" });
    await graph.waitFor({ state: "visible" });
    assert.deepEqual(exceptions, [], name + ": uncaught browser exceptions");
    assert.equal(await page.getByText(/Brain Observatory could not|Application error: a client-side exception/).count(), 0);
    mark("passed");
    console.log(name + ": dashboard and graph passed; stress=" + stress + ", trace=" + trace + ", reduced=" + reduced);
  } catch (error) {
    failures.push(name + " at " + stage + ": " + String(error));
    console.error(name + ": " + String(error));
    if (page && !page.isClosed()) {
      await page.screenshot({ path: "evidence/" + name + "-failure.png", timeout: 5000 }).catch(() => {});
    }
  } finally {
    await writeFile("evidence/" + name + "-diagnostics.json", JSON.stringify({ stress, trace, reduced, stage, checkpoints, exceptions, networkFailures }, null, 2));
    if (context) {
      if (tracingStarted) await context.tracing.stop({ path: "evidence/" + name + "-trace.zip" }).catch((error) => failures.push(name + ": trace capture failed: " + String(error)));
      await context.close().catch(() => {});
    }
    if (browser) await browser.close().catch(() => {});
  }
}
assert.deepEqual(failures, [], "browser certification failures");
