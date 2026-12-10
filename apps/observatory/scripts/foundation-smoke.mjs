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
  try {
    browser = await engine.launch();
    context = await browser.newContext({ ...device, baseURL, storageState, reducedMotion: "no-preference" });
    await context.route("**/*", route => new URL(route.request().url()).origin === new URL(baseURL).origin ? route.continue() : route.abort());
    await context.tracing.start({ screenshots: true, snapshots: true, sources: false });
    page = await context.newPage();
    page.on("pageerror", e => exceptions.push(e.message)); page.on("crash", () => exceptions.push("browser crashed"));
    page.on("request", r => { if (new URL(r.url()).pathname.startsWith("/api/brain/")) requests++; });
    page.setDefaultTimeout(20000);
    const activate = async locator => touch ? locator.tap() : locator.click();
    await page.addInitScript(() => {
      for (const method of ["getItem", "setItem"]) Object.defineProperty(Storage.prototype, method, { configurable:true, value(){ throw new DOMException("Storage blocked", "SecurityError"); } });
    });
    const res = await page.goto("/", { waitUntil: "domcontentloaded" });
    assert.ok(res?.ok());
    await page.getByRole("heading", { name:"Brain Observatory", exact:true }).waitFor();
    await page.getByText("Observation received", {exact:true}).waitFor();
    assert.equal(await page.locator("canvas").count(),0);
    assert.equal(requests,1,"foundation startup should request one runtime surface");
    steps.push("real authenticated health; one read");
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
    // Intercept writes only in the test: no real cognitive mutation even in the fixture.
    await page.route("**/api/brain/signals", route => { writes++; return route.fulfill({status:502,contentType:"application/json",body:"{}"}); });
    await page.getByRole("textbox",{name:"Command the Brain"}).fill("Synthetic command");
    await activate(page.getByRole("button",{name:"Submit command"}));
    await page.getByText(/Command outcome unknown/).waitFor();
    assert.equal(await page.getByRole("button",{name:"Submit command"}).isEnabled(),false);
    assert.equal(writes,1);
    steps.push("ambiguous write blocks automatic retry");
    await activate(page.getByRole("button",{name:"Dismiss uncertainty and start a new command"}));
    await page.unroute("**/api/brain/signals");
    await page.route("**/api/brain/signals", route => { writes++; return route.fulfill({status:200,contentType:"application/json",body:'{"id":"synthetic-receipt","status":"pending"}'}); });
    await page.getByRole("textbox",{name:"Command the Brain"}).fill("New synthetic command");
    await activate(page.getByRole("button",{name:"Submit command"}));
    await page.getByText(/Runtime acknowledgement: pending/).waitFor();
    assert.equal(writes,2);
    steps.push("validated acknowledgement, not execution");
    // Controlled response ordering: a command is in flight when an independent read revokes the session.
    await page.unroute("**/api/brain/signals");
    let releaseWrite;
    const heldWrite = new Promise(resolve => { releaseWrite = resolve; });
    await page.route("**/api/brain/signals", async route => {
      writes++;
      await heldWrite;
      await route.fulfill({status:200,contentType:"application/json",body:'{"id":"late-sensitive-receipt","status":"pending"}'});
    });
    try {
      await page.getByRole("textbox",{name:"Command the Brain"}).fill("In-flight synthetic command");
      const request = page.waitForRequest(r => new URL(r.url()).pathname === "/api/brain/signals" && r.method() === "POST");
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
      assert.equal(writes,3);
    } finally { releaseWrite(); }
    assert.deepEqual(exceptions,[]);
    steps.push("expired session fences late command response and clears sensitive state");
    console.log("Foundation "+name+": PASS");
  } catch(error) {
    failures.push(name+": "+String(error)); console.error(name+": "+String(error));
    if(page&&!page.isClosed()) await page.screenshot({path:"evidence/foundation-"+name+"-failure.png",timeout:5000}).catch(()=>{});
  } finally {
    await writeFile("evidence/foundation-"+name+".json",JSON.stringify({steps,requests,writes,exceptions},null,2));
    if(context) { await context.tracing.stop({path:"evidence/foundation-"+name+"-trace.zip"}).catch(()=>{}); await context.close().catch(()=>{}); }
    if(browser) await browser.close().catch(()=>{});
  }
}
assert.deepEqual(failures,[]);
