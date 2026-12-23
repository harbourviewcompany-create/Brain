/**
 * Runs only against a loopback Next production build with an isolated in-process
 * sovereign runtime. Fault injection is browser-local and explicitly separate
 * from real authenticated BFF reads. Never accepts a deployed target.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { chromium, webkit } from "playwright";

const base = "http://127.0.0.1:3000";
const evidenceDir = "evidence";
fs.mkdirSync(evidenceDir, { recursive: true });
const report = { scope: "isolated in-process runtime; not historical or production parity", commit: process.env.GITHUB_SHA ?? null, engines: [], failures: [], webkitDiagnostics: [], cssForensics: [] };

for (const key of ["BRAIN_API_URL", "BRAIN_API_KEY", "DATABASE_URL", "BRAIN_WORKER_DATABASE_URL", "POSTGRES_URL", "POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING", "NEON_DATABASE_URL", "BLOB_READ_WRITE_TOKEN"]) {
  assert(!process.env[key], `isolation violated: ${key} configured`);
}
assert.equal((await fetch(base + "/api/brain/health")).status, 401, "unauthenticated BFF must reject");
const storageState = JSON.parse(fs.readFileSync("/tmp/isolated-operator-state.json", "utf8"));

for (const [name, engine, viewport] of [
  ["chromium", chromium, { width: 1440, height: 1000 }],
  ["webkit", webkit, { width: 390, height: 844 }],
]) {
  const entry = { name, viewport, checks: [], pageErrors: [], consoleErrors: [], serverErrors: [], lifecycle: [], responsePaths: [] };
  const phase = (event) => entry.lifecycle.push({ event, time: new Date().toISOString() });
  report.engines.push(entry);
  let browser;
  try {
    phase("launch");
    browser = await engine.launch({ headless: true });
    browser.on("disconnected", () => phase("browser-disconnected"));
    const context = await browser.newContext({ viewport, storageState });
    // The local cookie's Secure attribute is intentionally adapted only by the
    // existing CI storage-state helper for loopback HTTP.
    const health = await context.request.get(base + "/api/brain/health");
    assert.equal(health.status(), 200, "authenticated health");
    const status = await health.json();
    assert.equal(status.persistence, "in-process", "test must never touch external memory");
    const denied = await context.request.get(base + "/api/brain/not-an-allowed-path");
    assert.equal(denied.status(), 404);
    assert.equal((await denied.json()).detail, "path_not_allowed");
    const beliefs = await context.request.get(base + "/api/brain/beliefs");
    assert.equal(beliefs.status(), 200);
    const beliefRows = (await beliefs.json()).items;
    assert(Array.isArray(beliefRows) && beliefRows.length >= 2, "real isolated runtime returns beliefs");
    entry.checks.push("authenticated actual BFF, in-process runtime and allowlist");

    const page = await context.newPage();
    page.on("crash", () => phase("page-crash"));
    page.on("close", () => phase("page-close"));
    page.on("domcontentloaded", () => phase("domcontentloaded"));
    page.on("load", () => phase("load"));
    page.on("response", response => { if (entry.responsePaths.length < 150) entry.responsePaths.push({ path: new URL(response.url()).pathname, status: response.status() }); });
    const openGraph = () => page.getByRole("button", { name: name === "webkit" ? "Open full graph" : "Graph", exact: true }).click();
    page.on("pageerror", error => entry.pageErrors.push(String(error)));
    page.on("console", message => { if (message.type() === "error") entry.consoleErrors.push(message.text()); });
    page.on("response", response => { if (response.status() >= 500) entry.serverErrors.push(`${response.status()} ${new URL(response.url()).pathname}`); });
    let reads = 0;
    let fault = "none";
    let unsafeBeliefs = false;
    await page.route("**/api/brain/beliefs", async route => {
      if (unsafeBeliefs) await route.fulfill({json:{items:[{id:"ci-invalid-label",statement:{bad:true},confidence:0.5,state:"hypothesis"}]}});
      else await route.continue();
    });
    const target = "**/api/brain/contradictions";
    await page.route(target, async route => {
      reads += 1;
      if (fault === "legacy") {
        await route.fulfill({ json: { items: [{
          id: "ci-legacy-contradiction", left: beliefRows[0].id, right: beliefRows[1].id,
          created_at: "2026-01-01T00:00:00Z", status: "open",
        }] } });
      } else if (fault === "malformed") {
        await route.fulfill({ json: { items: { invalid: true } } });
      } else {
        await route.continue();
      }
    });
    phase("navigate-root");
    assert.equal((await page.goto(base, { waitUntil: "domcontentloaded" }))?.status(), 200);
    phase("root-dom-ready");
    await page.waitForFunction(() => {
      const text = document.querySelector('[aria-label="Observed Brain status"]')?.textContent ?? "";
      return !text.includes("SYNC") && /CYCLES[1-9]/.test(text.replace(/\s/g, ""));
    }, undefined, { timeout: 30000 });
    phase("initial-state-rendered");
    assert.match(await page.title(), /Brain Observatory/i);
    await openGraph();
    await page.getByRole("dialog", { name: "Brain cognitive graph inspector" }).waitFor();
    await page.getByRole("button", { name: "Close cognitive graph inspector" }).click();
    entry.checks.push("real runtime renders and graph opens/closes");
    if (name === "webkit") {
      const layout = await page.evaluate(() => {
        const controls = [...document.querySelectorAll('[aria-label="Command modes"] button')];
        const cards = [...document.querySelectorAll('main button')];
        const runtime = [...document.querySelectorAll('section span')].find(el => el.firstElementChild?.textContent === "Runtime")?.querySelector("b");
        const rect = el => el.getBoundingClientRect();
        return {
          modeCount: controls.length,
          modeVisible: controls.every(el => rect(el).left >= 0 && rect(el).right <= innerWidth && rect(el).height >= 44),
          minimumFont: parseFloat(getComputedStyle(document.querySelector("#brain-command")).fontSize),
          cardFits: cards.every(el => rect(el).left >= 0 && rect(el).right <= innerWidth),
          runtimeFits: !!runtime && runtime.scrollWidth <= runtime.clientWidth + 2,
          pageFits: document.documentElement.scrollWidth <= innerWidth + 2,
        };
      });
      assert.equal(layout.modeCount, 6);
      assert(layout.modeVisible && layout.cardFits && layout.runtimeFits && layout.pageFits, JSON.stringify(layout));
      assert(layout.minimumFont >= 16, "mobile input below iOS zoom-safe font size");
      entry.checks.push("all six command modes fit, mobile cards wrap and input is iOS zoom-safe");
    }

    await page.screenshot({ path: `${evidenceDir}/${name}-baseline.png`, fullPage: true });

    const sourceRow = page.locator('[data-observation-source="contradictions"]');
    const healthRow = page.locator('[data-observation-source="health"]');
    await page.locator('details[aria-label="Source integrity and freshness"] summary').click();
    await sourceRow.waitFor();
    assert.equal(await page.locator("[data-observation-source]").count(), 21);
    assert.match(await healthRow.getAttribute("data-observation-status"), /fresh/);
    fault = "legacy";
    await page.waitForResponse(response => response.url().endsWith("/api/brain/contradictions"), { timeout: 30000 });
    await page.getByText("STALE OBSERVATION", { exact: true }).waitFor({ timeout: 30000 });
    await page.locator('[data-observation-source="contradictions"][data-observation-status="degraded"]').waitFor({ timeout: 30000 });
    await openGraph();
    await page.getByRole("dialog").waitFor();
    await page.getByRole("button", { name: "Close cognitive graph inspector" }).click();
    entry.checks.push("historical relationship schema does not crash browser");
    await page.screenshot({ path: `${evidenceDir}/${name}-legacy.png`, fullPage: true });

    fault = "malformed";
    await page.waitForResponse(response => response.url().endsWith("/api/brain/contradictions"), { timeout: 30000 });
    await page.getByText("READ DEGRADATION", { exact: true }).waitFor();
    await page.waitForFunction(() => {
      const rows = [...document.querySelectorAll("[data-observation-source]")];
      const affected = rows.filter(row => ["degraded", "stale", "unavailable"].includes(row.getAttribute("data-observation-status"))).length;
      return rows.length > 0 && document.body.textContent.includes(`${affected} of ${rows.length} sources affected`);
    });
    await page.locator('[data-observation-source="contradictions"][data-observation-status="stale"]').waitFor({ timeout: 30000 });
    assert.equal(await healthRow.getAttribute("data-observation-status"), "fresh");
    await page.locator('[aria-label="Observed Brain status"]').getByText("DEGRADED", {exact:true}).waitFor({timeout:30000});
    await page.getByText(/A successful read does not independently prove current cognitive execution/).waitFor();
    entry.checks.push("malformed envelope reported; retained observation explicitly degraded");

    fault = "none";
    const before = reads;
    await page.waitForResponse(response => response.url().endsWith("/api/brain/contradictions"), { timeout: 30000 });
    await page.waitForFunction(() => {
      const value = document.querySelector('[aria-label="Observed Brain status"]')?.textContent ?? "";
      return !value.includes("SYNC") && !value.includes("UNAVAILABLE");
    });
    assert(reads > before, "polling continued after malformed input");
    await page.locator('[data-observation-source="contradictions"]:is([data-observation-status="fresh"],[data-observation-status="empty"])').waitFor({ timeout: 30000 });
    unsafeBeliefs = true;
    await page.locator('[data-observation-source="beliefs"][data-observation-status="stale"]').waitFor({ timeout: 30000 });
    assert.equal(await healthRow.getAttribute("data-observation-status"), "fresh");
    await openGraph();
    await page.getByRole("dialog").waitFor();
    await page.getByRole("button", { name: "Close cognitive graph inspector" }).click();
    unsafeBeliefs = false;
    await page.locator('[data-observation-source="beliefs"][data-observation-status="fresh"]').waitFor({ timeout: 30000 });
    await page.locator('details[aria-label="Source integrity and freshness"] summary').click();
    entry.checks.push("all 21 sources tracked; independent health freshness, contradiction degradation and recovery; unsafe belief projection rejected");
    await openGraph();
    await page.getByRole("dialog").waitFor();
    await page.getByRole("button", { name: "Close cognitive graph inspector" }).click();
    const dimensions = await page.evaluate(() => ({ width: innerWidth, scrollWidth: document.documentElement.scrollWidth }));
    entry.dimensions = dimensions;
    assert(dimensions.scrollWidth <= dimensions.width + 2, "horizontal overflow");
    assert.equal(await page.locator("[data-observatory-failure]").count(), 0, "error fallback is a certification failure");
    assert.equal(entry.pageErrors.length, 0, "uncaught page errors");
    assert.equal(entry.serverErrors.length, 0, "unexpected server errors");
    assert.equal(entry.consoleErrors.length, 0, "browser console errors");
    entry.checks.push("real transport resumed, graph responsive, no uncaught errors or overflow");
    await page.screenshot({ path: `${evidenceDir}/${name}-recovered.png`, fullPage: true });
    // Exercise a fresh navigation with inaccessible browser preferences, after
    // the unmodified browser path has already met every existing assertion.
    const restricted = await context.newPage();
    const storageErrors = [];
    restricted.on("pageerror", error => storageErrors.push(String(error)));
    await restricted.addInitScript(() => {
      Object.defineProperty(window, "localStorage", { configurable: true, get() { throw new DOMException("CI storage denied", "SecurityError"); } });
    });
    await restricted.goto(base, {waitUntil:"domcontentloaded"});
    await restricted.waitForFunction(() => /CYCLES[1-9]/.test((document.querySelector('[aria-label="Observed Brain status"]')?.textContent ?? "").replace(/\s/g,"")), undefined, {timeout:30000});
    await restricted.getByLabel("Motion").selectOption("off");
    assert.equal(await restricted.getByLabel("Motion").inputValue(), "off");
    assert.equal(await restricted.locator("[data-observatory-failure]").count(),0);
    assert.deepEqual(storageErrors,[], "unavailable optional browser storage must not crash application");
    await restricted.close();
    entry.checks.push("optional browser storage denied; render and motion preference remain usable");
    await context.close();
  } catch (error) {
    phase("failure");
    report.failures.push(`${name}: ${error instanceof Error ? error.stack : String(error)}`);
  } finally {
    await browser?.close();
  }
}
// Controlled diagnostics never count as certification. Fresh browsers isolate
// native failures and distinguish static rendering, JS hydration, interception,
// and compositing. Do not change production behavior or count a diagnostic as GO.
if (report.failures.some(failure => failure.startsWith("webkit:"))) {
  for (const mode of ["login", "root-static", "root-unintercepted", "root-intercepted", "root-no-backdrop-filter", "root-no-css"]) {
    const result = { mode, stages: [], errors: [], responses: [], passed: false };
    report.webkitDiagnostics.push(result);
    let browser;
    const mark = event => result.stages.push({ event, time: new Date().toISOString() });
    try {
      browser = await webkit.launch({ headless: true });
      browser.on("disconnected", () => mark("browser-disconnected"));
      const context = await browser.newContext({ viewport: {width:390,height:844}, storageState, javaScriptEnabled: mode !== "root-static" });
      const page = await context.newPage();
      page.on("crash", () => mark("page-crash"));
      page.on("close", () => mark("page-close"));
      page.on("domcontentloaded", () => mark("domcontentloaded"));
      page.on("load", () => mark("load"));
      page.on("pageerror", error => result.errors.push(String(error)));
      page.on("response", response => { if(result.responses.length < 100) result.responses.push({path:new URL(response.url()).pathname,status:response.status()}); });
      if (mode === "root-intercepted") await page.route("**/api/brain/contradictions", route => route.continue());
      if (mode === "root-no-backdrop-filter" || mode === "root-no-css") {
        await page.route("**/*.css", async route => {
          if(mode === "root-no-css") return route.fulfill({status:200,contentType:"text/css",body:""});
          const response = await route.fetch();
          const body = (await response.text()).replace(/(?:-webkit-)?backdrop-filter\s*:[^;}]+/g,"backdrop-filter:none");
          await route.fulfill({response,body});
        });
      }
      mark("navigate");
      const response = await page.goto(base + (mode === "login" ? "/login" : "/"), {waitUntil:"domcontentloaded",timeout:30000});
      assert.equal(response?.status(),200);
      mark("document");
      if (mode.startsWith("root-") && mode !== "root-static") {
        await page.waitForFunction(() => {
          const value = document.querySelector('[aria-label="Observed Brain status"]')?.textContent ?? "";
          return !value.includes("SYNC") && /CYCLES[1-9]/.test(value.replace(/\s/g,""));
        },undefined,{timeout:20000});
      }
      await page.waitForTimeout(1500);
      await page.screenshot({path:`${evidenceDir}/webkit-diagnostic-${mode}.png`});
      mark("screenshot");
      result.passed = result.errors.length === 0;
      await context.close();
    } catch (error) { result.errors.push(String(error)); mark("failure"); }
    finally { await browser?.close(); }
  }
}
// Static reproduction isolates native paint from application computation.
// Each variant changes one CSS family, or the runner's graphics driver,
// leaving the actual application and the certification suite unchanged.
if (report.failures.some(failure => failure.startsWith("webkit:"))) {
  const softwareEnv = { ...process.env, LIBGL_ALWAYS_SOFTWARE: "1", GALLIUM_DRIVER: "llvmpipe", MESA_LOADER_DRIVER_OVERRIDE: "swrast" };
  const variants = [
    {name:"static-baseline",rewrite:css=>css},
    {name:"static-no-repeating-radial",rewrite:css=>css.replace(/repeating-radial-gradient\(/g,"radial-gradient(")},
    {name:"static-no-gradients",rewrite:css=>css.replace(/(?:repeating-)?(?:radial|linear)-gradient\((?:[^()]|\([^()]*\))*\)/g,"transparent")},
    {name:"static-no-animations",rewrite:css=>css.replace(/(?<![\w-])(?:-webkit-)?animation(?:-[\w-]+)?\s*:[^;}]+/g,"animation:none")},
    {name:"static-no-sticky",rewrite:css=>css.replace(/position\s*:\s*(?:-webkit-)?sticky\b/g,"position:relative")},
    {name:"static-no-shadows",rewrite:css=>css.replace(/(?<![\w-])(?:box-shadow|text-shadow)\s*:[^;}]+/g,"box-shadow:none")},
    {name:"static-no-isolation",rewrite:css=>css.replace(/isolation\s*:\s*isolate/g,"isolation:auto")},
    {name:"static-software-rendering",env:softwareEnv,rewrite:css=>css},
    {name:"live-software-rendering",env:softwareEnv,live:true,rewrite:css=>css},
    // Static variants passed inconsistently while the hydrated CSS-free control
    // survived. Run the same individual feature removals on the live DOM, with
    // untreated controls before and after, not only the server-rendered shell.
    {name:"live-baseline-before",live:true,rewrite:css=>css},
    {name:"live-no-repeating-radial",live:true,rewrite:css=>css.replace(/repeating-radial-gradient\(/g,"radial-gradient(")},
    {name:"live-no-gradients",live:true,rewrite:css=>css.replace(/(?:repeating-)?(?:radial|linear)-gradient\((?:[^()]|\([^()]*\))*\)/g,"transparent")},
    {name:"live-no-animations",live:true,rewrite:css=>css.replace(/(?<![\w-])(?:-webkit-)?animation(?:-[\w-]+)?\s*:[^;}]+/g,"animation:none")},
    {name:"live-no-sticky",live:true,rewrite:css=>css.replace(/position\s*:\s*(?:-webkit-)?sticky\b/g,"position:relative")},
    {name:"live-no-shadows",live:true,rewrite:css=>css.replace(/(?<![\w-])(?:box-shadow|text-shadow)\s*:[^;}]+/g,"box-shadow:none")},
    {name:"live-no-isolation",live:true,rewrite:css=>css.replace(/isolation\s*:\s*isolate/g,"isolation:auto")},
    {name:"live-no-filters",live:true,rewrite:css=>css.replace(/(?<![\w-])(?:-webkit-)?(?:backdrop-)?filter\s*:[^;}]+/g,"filter:none;backdrop-filter:none")},
    {name:"live-baseline-after",live:true,rewrite:css=>css},
  ];
  const memory = () => {
    const out = spawnSync("ps",["-eo","pid,ppid,rss,comm"],{encoding:"utf8"});
    return (out.stdout ?? "").split("\n").filter(line=>/WebKit|MiniBrowser|WebProcess|GPUProcess|NetworkProcess/.test(line)).map(line=>line.trim());
  };
  for (const variant of variants) {
    const result = { mode:variant.name, passed:false, stages:[], errors:[], memory:[], rewrittenStylesheets:0 };
    report.cssForensics.push(result);
    let browser;
    let sample;
    const mark = event => result.stages.push({event,time:new Date().toISOString()});
    try {
      browser = await webkit.launch({headless:true, ...(variant.env ? {env:variant.env} : {})});
      const context = await browser.newContext({viewport:{width:390,height:844},storageState,javaScriptEnabled:!!variant.live});
      const page = await context.newPage();
      page.on("crash",()=>mark("page-crash"));
      page.on("pageerror",error=>result.errors.push(String(error)));
      page.on("close",()=>mark("page-close"));
      browser.on("disconnected",()=>mark("browser-disconnected"));
      if (!variant.name.includes("baseline") && !variant.env) {
        await page.route("**/*.css",async route=>{
          const response=await route.fetch();
          const original=await response.text();
          const body=variant.rewrite(original);
          if(body!==original) result.rewrittenStylesheets++;
          await route.fulfill({response,body});
        });
      }
      sample=setInterval(()=>result.memory.push({time:new Date().toISOString(),processes:memory()}),1000);
      mark("navigate");
      assert.equal((await page.goto(base,{waitUntil:"domcontentloaded",timeout:30000}))?.status(),200);
      mark("document");
      if(variant.live) {
        await page.waitForFunction(()=>{
          const value=document.querySelector('[aria-label="Observed Brain status"]')?.textContent??"";
          return !value.includes("SYNC") && /CYCLES[1-9]/.test(value.replace(/\s/g,""));
        },undefined,{timeout:20000});
        mark("hydrated");
        await page.getByRole("button",{name:"Open full graph",exact:true}).click();
        await page.getByRole("dialog",{name:"Brain cognitive graph inspector"}).waitFor();
        await page.getByRole("button",{name:"Close cognitive graph inspector"}).click();
        mark("graph-open-close");
      }
      await page.screenshot({path:`${evidenceDir}/webkit-forensic-${variant.name}.png`,timeout:30000});
      mark("screenshot");
      result.passed=!result.stages.some(stage=>stage.event==="page-crash") && result.errors.length===0 && (!/^(static|live)-no-/.test(variant.name) || result.rewrittenStylesheets>0);
      await context.close();
    } catch(error){result.errors.push(String(error));mark("failure");}
    finally {if(sample)clearInterval(sample);await browser?.close();}
    // Preserve evidence even if a later experiment times out.
    fs.writeFileSync(`${evidenceDir}/webkit-css-forensics.json`,JSON.stringify(report.cssForensics,null,2));
  }
}
fs.writeFileSync(`${evidenceDir}/browser-resilience.json`, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
assert.equal(report.failures.length, 0, "isolated browser certification failed");
