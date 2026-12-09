import assert from "node:assert/strict";
import { chromium, webkit, devices } from "playwright";

const baseURL = process.argv[2];
const storageState = process.argv[3];
assert.ok(baseURL && storageState, "local fixture URL and synthetic operator state required");
assert.equal(new URL(baseURL).hostname, "127.0.0.1", "must not target production");

for (const [name, engine, device] of [
  ["desktop Chromium", chromium, devices["Desktop Chrome"]],
  ["mobile WebKit", webkit, devices["iPhone 13"]],
]) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ ...device, baseURL, storageState });
    const page = await context.newPage();
    const exceptions = [];
    page.on("pageerror", (error) => { exceptions.push(error.message); console.error(name + ": " + error.message); });
    page.on("crash", () => { exceptions.push("browser page crashed"); console.error(name + ": browser page crashed"); });
    page.setDefaultTimeout(20000);
    await page.addInitScript(() => {
      for (const method of ["getItem", "setItem"]) {
        Object.defineProperty(Storage.prototype, method, {
          configurable: true, value() { throw new DOMException("Storage blocked", "SecurityError"); },
        });
      }
    });
    // Malformed successful response must degrade the observation, not crash the UI.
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
    await graph.click();
    await page.getByRole("dialog", { name: "Brain cognitive graph inspector" }).waitFor({ state: "visible" });
    await page.locator("canvas.cognitive-field__canvas").waitFor({ state: "visible" });
    await page.getByRole("button", { name: "Close cognitive graph inspector" }).click();
    await graph.waitFor({ state: "visible" });
    assert.deepEqual(exceptions, [], name + ": uncaught browser exceptions");
    assert.equal(await page.getByText(/Brain Observatory could not|Application error: a client-side exception/).count(), 0);
    await context.close();
    console.log(name + ": dashboard, degraded data, blocked storage and graph passed");
  } finally {
    await browser.close();
  }
}
