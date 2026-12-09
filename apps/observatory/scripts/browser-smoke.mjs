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
for (const [name, engine, device, touch] of [
  ["chromium-desktop", chromium, devices["Desktop Chrome"], false],
  ["firefox-desktop", firefox, devices["Desktop Firefox"], false],
  ["webkit-iphone", webkit, devices["iPhone 13"], true],
]) {
  let browser;
  let context;
  let page;
  const exceptions = [];
  const networkFailures = [];
  try {
    browser = await engine.launch();
    context = await browser.newContext({ ...device, baseURL, storageState });
    // Fixture-only diagnostic capture: no live credentials or remote data.
    await context.route("**/*", (route) => new URL(route.request().url()).origin === origin
      ? route.continue() : route.abort());
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    page = await context.newPage();
    page.on("pageerror", (error) => { exceptions.push(error.message); console.error(name + ": " + error.message); });
    page.on("crash", () => { exceptions.push("browser page crashed"); });
    page.on("requestfailed", (request) => {
      const url = new URL(request.url());
      if (url.origin === origin) networkFailures.push({ path: url.pathname, error: request.failure()?.errorText });
    });
    page.setDefaultTimeout(20000);
    await page.addInitScript(() => {
      for (const method of ["getItem", "setItem"]) {
        Object.defineProperty(Storage.prototype, method, {
          configurable: true, value() { throw new DOMException("Storage blocked", "SecurityError"); },
        });
      }
    });
    await page.route("**/api/brain/evidence", (route) => route.fulfill({
      status: 200, contentType: "application/json",
      body: JSON.stringify({ items: [{ id: "malformed", claim: "missing provenance" }] }),
    }));
    const response = await page.goto("/", { waitUntil: "domcontentloaded" });
    assert.ok(response?.ok(), name + ": navigation failed");
    await page.getByRole("textbox", { name: "Command the Brain" }).waitFor({ state: "visible" });
    await page.getByText("READ DEGRADATION", { exact: true }).first().waitFor({ state: "visible", timeout: 30000 });
    const graph = page.getByRole("button", { name: "Graph", exact: true });
    await graph.waitFor({ state: "visible" });
    // Capture layout and hit-testing independently of Playwright actionability.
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
    if (touch) await graph.tap(); else await graph.click();
    const dialog = page.getByRole("dialog", { name: "Brain cognitive graph inspector" });
    await dialog.waitFor({ state: "visible" });
    await page.locator("canvas.cognitive-field__canvas").waitFor({ state: "visible" });
    const close = page.getByRole("button", { name: "Close cognitive graph inspector" });
    if (touch) await close.tap(); else await close.click();
    await dialog.waitFor({ state: "hidden" });
    await graph.waitFor({ state: "visible" });
    assert.deepEqual(exceptions, [], name + ": uncaught browser exceptions");
    assert.equal(await page.getByText(/Brain Observatory could not|Application error: a client-side exception/).count(), 0);
    console.log(name + ": dashboard, degraded data, blocked storage and graph passed");
  } catch (error) {
    failures.push(name + ": " + String(error));
    console.error(name + ": " + String(error));
    if (page && !page.isClosed()) {
      await page.screenshot({ path: "evidence/" + name + "-failure.png", timeout: 5000 }).catch(() => {});
    }
  } finally {
    await writeFile("evidence/" + name + "-diagnostics.json", JSON.stringify({ exceptions, networkFailures }, null, 2));
    if (context) {
      await context.tracing.stop({ path: "evidence/" + name + "-trace.zip" }).catch((error) => failures.push(name + ": trace capture failed: " + String(error)));
      await context.close().catch(() => {});
    }
    if (browser) await browser.close().catch(() => {});
  }
}
assert.deepEqual(failures, [], "browser certification failures");
