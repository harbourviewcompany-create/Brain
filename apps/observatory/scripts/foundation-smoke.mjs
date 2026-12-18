import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium, firefox, webkit, devices } from "playwright";
const [baseURL, storageState] = process.argv.slice(2);
assert.equal(new URL(baseURL).origin, "http://127.0.0.1:3000");
assert.ok(storageState);
await mkdir("evidence", { recursive: true });
const failures = [];
for (const [name, engine, device, touch] of [
  ["chromium", chromium, devices["Desktop Chrome"], false],
  ["firefox", firefox, devices["Desktop Firefox"], false],
  ["webkit-iphone", webkit, devices["iPhone 13"], true],
]) {
  const exceptions = [];
  let browser, context, page;
  const steps = [];
  let requests = 0, writes = 0;
  const activityRequests = [];
  const measurements = { startupMs: null, navigationMs: [], largeObservationMs: null, recoveryMs: null, idleRequests: null, largeReturned: null, largeRendered: null };
  try {
    browser = await engine.launch();
    context = await browser.newContext({ ...device, baseURL, storageState, reducedMotion: "no-preference" });
    await context.route("**/*", route => new URL(route.request().url()).origin === new URL(baseURL).origin ? route.continue() : route.abort());
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    page = await context.newPage();
    page.on("pageerror", e => exceptions.push(e.message)); page.on("crash", () => exceptions.push("browser crashed"));
    page.on("request", r => {
      const pathname = new URL(r.url()).pathname;
      if (pathname === "/api/brain/cognitive-activity") activityRequests.push(performance.now());
      else if (pathname.startsWith("/api/brain/")) requests++;
    });
    // Explicit UI-only synthetic contract fixture; canonical integration tests
    // separately exercise the authenticated Python endpoint against SQLite.
    let activityMode = "success";
    await page.route("**/api/brain/cognitive-activity", route => route.fulfill({
      status: activityMode === "success" ? 200 : 503, contentType:"application/json",
      body: JSON.stringify({contract:"recorded-cognition-v1",observed_at:"2026-12-15T12:00:00Z",truncated:false,items:[],
        execution:{contract:"durable-claims-v1",generation:1,held:true,acquired_at:"2026-12-15T12:00:00Z",truncated:false,items:[{id:"fixture-claim",status:"processing",attempts:1,claimed_at:"2026-12-15T12:00:00Z"}]}})
    }));
    page.setDefaultTimeout(20000);
    const activate = async locator => touch ? locator.tap() : locator.click();
    await page.addInitScript(() => {
      for (const method of ["getItem", "setItem"]) Object.defineProperty(Storage.prototype, method, { configurable:true, value(){ throw new DOMException("Storage blocked", "SecurityError"); } });
    });
    const startupStart = performance.now();
    const res = await page.goto("/", { waitUntil: "domcontentloaded" });
    assert.ok(res?.ok());
    await page.getByRole("heading", { name:"Brain Observatory", exact:true }).waitFor();
    await page.getByText("Observation received", {exact:true}).waitFor();
    measurements.startupMs = Math.round(performance.now() - startupStart);
    assert.equal(await page.locator("canvas").count(),0);
    assert.equal(requests,1,"foundation startup should request one runtime surface");
    assert.equal(activityRequests.length,0,"background activity must not compete with startup");
    steps.push("real authenticated health; one startup read");
    await activate(page.getByRole("button",{name:"Beliefs",exact:true}));
    await page.getByText("Observation received",{exact:true}).waitFor();
    await page.route("**/api/brain/beliefs", route => route.fulfill({ status:200,contentType:"application/json",body:'{"items":[null]}' }));
    await activate(page.getByRole("button",{name:"Refresh observation"}));
    await page.getByText("The response was unavailable or invalid.",{exact:true}).waitFor();
    await page.getByText(/Previous observation · not current/).waitFor();
    steps.push("invalid response retains last valid observation");
    await page.unroute("**/api/brain/beliefs");
    await activate(page.getByRole("button",{name:"Refresh observation"}));
    await page.getByText("Observation received",{exact:true}).waitFor();
    steps.push("read recovery");

    // A deterministic large response checks the actual DOM bound, not just the decoder.
    const large = Array.from({length:1000}, (_, i) => ({
      id:"benchmark-belief-"+i, statement:"Synthetic bounded record "+i, confidence:0.5, state:"hypothesis"
    }));
    await page.route("**/api/brain/beliefs", route => route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({items:large,total:1000})}));
    let started = performance.now();
    await activate(page.getByRole("button",{name:"Refresh observation"}));
    await page.getByText("Showing 50 of 1000 returned records · reported total 1000 · partial view.",{exact:true}).waitFor();
    measurements.largeObservationMs = Math.round(performance.now() - started);
    measurements.largeReturned = large.length;
    measurements.largeRendered = await page.getByText(/^benchmark-belief-\d+$/).count();
    assert.equal(measurements.largeRendered,50);
    await page.unroute("**/api/brain/beliefs");
    steps.push("1000 returned records, exactly 50 rendered with truncation disclosed");

    // A transport interruption must leave the last valid observation intact and permit manual recovery.
    await page.route("**/api/brain/beliefs", route => route.abort("failed"));
    await activate(page.getByRole("button",{name:"Refresh observation"}));
    await page.getByText("The response was unavailable or invalid.",{exact:true}).waitFor();
    await page.getByText(/Previous observation · not current/).waitFor();
    assert.equal(await page.getByText(/^benchmark-belief-\d+$/).count(),50);
    await page.unroute("**/api/brain/beliefs");
    started = performance.now();
    await activate(page.getByRole("button",{name:"Refresh observation"}));
    await page.getByText("Observation received",{exact:true}).waitFor();
    measurements.recoveryMs = Math.round(performance.now() - started);
    assert.equal(await page.getByText(/^benchmark-belief-\d+$/).count(),0);
    steps.push("interrupted transport retains cached observation; explicit refresh recovers");

    // Keep the real authenticated fixture for repeated navigation; exactly one read per action.
    const beforeNavigation = requests;
    for (let i=0;i<12;i++) {
      started = performance.now();
      await activate(page.getByRole("button",{name:i%2===0?"Runtime":"Beliefs",exact:true}));
      await page.getByText("Observation received",{exact:true}).waitFor();
      // Confirm the newly selected surface, not the prior surface's status.
      if(i%2===0) await page.getByText("Reported runtime status",{exact:true}).waitFor();
      else await page.getByText(/^Showing \d+ of \d+ returned records/).waitFor();
      measurements.navigationMs.push(Math.round(performance.now()-started));
    }
    assert.equal(requests-beforeNavigation,12,"one read for each of 12 surface transitions");
    const beforeIdle = requests;
    // Fixed observation window is a measurement, not a readiness wait.
    await new Promise(resolve => setTimeout(resolve,2000));
    measurements.idleRequests = requests-beforeIdle;
    assert.equal(measurements.idleRequests,0,"manual foundation must not poll in idle window");
    steps.push("12 real surface transitions; no idle reads during 2s observation window");
    await page.getByText("Claimed · completion unconfirmed",{exact:true}).waitFor();
    assert.ok(activityRequests.length >= 1);
    activityMode = "failure";
    await page.getByText("Current observation unavailable; previous records are historical.",{exact:true}).waitFor();
    assert.equal(await page.getByText("Claimed · completion unconfirmed",{exact:true}).count(),1);
    activityMode = "success";
    await page.getByText("Latest recorded activity received",{exact:true}).waitFor();
    assert.ok(activityRequests.length >= 3);
    for(let i=1;i<activityRequests.length;i++) assert.ok(activityRequests[i]-activityRequests[i-1]>=4900,"background requests must respect the five-second budget");
    steps.push("separate bounded activity polling; failure and recovery; no false liveness");
    // Intercept writes only in the test: no real cognitive mutation even in the fixture.
    let originalBody;
    await page.route("**/api/brain/signals/keyed", route => { writes++; originalBody=route.request().postData(); return route.fulfill({status:502,contentType:"application/json",body:"{}"}); });
    await page.getByRole("textbox",{name:"Command the Brain"}).fill("Synthetic command");
    await activate(page.getByRole("button",{name:"Submit command"}));
    await page.getByText(/Command outcome unknown/).waitFor();
    assert.equal(await page.getByRole("button",{name:"Submit command"}).isEnabled(),false);
    assert.equal(writes,1);
    steps.push("ambiguous write blocks automatic retry");
    const originalKey=JSON.parse(originalBody).idempotency_key;
    assert.equal(await page.getByRole("textbox",{name:"Command recovery key"}).inputValue(),originalKey);
    await page.unroute("**/api/brain/signals/keyed");
    await page.route("**/api/brain/signals/keyed", route => {
      writes++; assert.equal(route.request().postData(),originalBody);
      return route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({id:"recovered-receipt",status:"pending",contract:"durable-signal-v1",idempotency_key:originalKey})});
    });
    await activate(page.getByRole("button",{name:"Retry original command"}));
    await page.getByText(/Runtime acknowledgement: pending/).waitFor();
    assert.equal(writes,2);
    steps.push("manual retry retains identical serialized body and key");
    await page.unroute("**/api/brain/signals/keyed");
    await page.route("**/api/brain/signals/keyed", route => { writes++; return route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({id:"synthetic-receipt",status:"pending",contract:"durable-signal-v1",idempotency_key:route.request().postDataJSON().idempotency_key})}); });
    await page.getByRole("textbox",{name:"Command the Brain"}).fill("New synthetic command");
    await activate(page.getByRole("button",{name:"Submit command"}));
    await page.getByText(/Runtime acknowledgement: pending/).waitFor();
    assert.equal(writes,3);
    const secondKey=await page.getByRole("textbox",{name:"Command recovery key"}).inputValue();
    assert.notEqual(secondKey,originalKey);
    await page.route("**/api/brain/signals/keyed/"+secondKey, route => route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({id:"synthetic-receipt",status:"completed",contract:"durable-signal-v1",idempotency_key:secondKey})}));
    await activate(page.getByRole("button",{name:"Check durable receipt"}));
    await page.getByText("Durable receipt: completed. ID: synthetic-receipt",{exact:true}).waitFor();
    assert.equal(writes,3);
    steps.push("exact-key lookup observes terminal state without a write");
    // Controlled response ordering: a command is in flight when an independent read revokes the session.
    await page.unroute("**/api/brain/signals/keyed");
    let releaseWrite;
    const heldWrite = new Promise(resolve => { releaseWrite = resolve; });
    await page.route("**/api/brain/signals/keyed", async route => {
      writes++;
      await heldWrite;
      await route.fulfill({status:200,contentType:"application/json",body:JSON.stringify({id:"late-sensitive-receipt",status:"pending",contract:"durable-signal-v1",idempotency_key:route.request().postDataJSON().idempotency_key})});
    });
    try {
      await page.getByRole("textbox",{name:"Command the Brain"}).fill("In-flight synthetic command");
      const request = page.waitForRequest(r => new URL(r.url()).pathname === "/api/brain/signals/keyed" && r.method() === "POST");
      await activate(page.getByRole("button",{name:"Submit command"}));
      await request;
      await page.route("**/api/brain/evidence", route => route.fulfill({status:401,body:"{}"}));
      await activate(page.getByRole("button",{name:"Evidence",exact:true}));
      await page.getByRole("link",{name:"Return to sign-in"}).waitFor();
      assert.equal(await page.getByRole("textbox",{name:"Command the Brain"}).inputValue(),"");
      assert.equal(await page.getByRole("button",{name:"Beliefs",exact:true}).isEnabled(),false);
      assert.equal(await page.getByRole("button",{name:"Refresh observation"}).isEnabled(),false);
      releaseWrite();
      await page.getByText(/Command outcome unknown/).waitFor();
      assert.equal(await page.getByText(/late-sensitive-receipt/).count(),0);
      assert.equal(await page.getByRole("button",{name:"Submit command"}).isEnabled(),false);
      assert.equal(await page.getByRole("button",{name:"Inspect signal history"}).isEnabled(),false);
      assert.equal(writes,4);
    } finally { releaseWrite(); }
    assert.equal(await page.getByRole("heading",{name:"Cognitive activity",exact:true}).count(),0);
    assert.deepEqual(exceptions,[]);
    steps.push("expired session fences late command response and clears sensitive state");
    console.log("Foundation "+name+": PASS");
  } catch(error) {
    failures.push(name+": "+String(error)); console.error(name+": "+String(error));
    if(page&&!page.isClosed()) await page.screenshot({path:"evidence/foundation-"+name+"-failure.png",timeout:5000}).catch(()=>{});
  } finally {
    await writeFile("evidence/foundation-"+name+".json",JSON.stringify({steps,requests,activityRequests:activityRequests.length,writes,exceptions,measurements},null,2));
    if(context) { await context.tracing.stop({path:"evidence/foundation-"+name+"-trace.zip"}).catch(()=>{}); await context.close().catch(()=>{}); }
    if(browser) await browser.close().catch(()=>{});
  }
}
assert.deepEqual(failures,[]);
