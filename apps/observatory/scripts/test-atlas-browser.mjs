import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
const base = "http://127.0.0.1:3100";
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const page = await browser.newPage({ viewport: {width: 390, height: 844} });
    const failures = [];
    page.on("pageerror", error => failures.push(String(error)));
    page.on("crash", () => failures.push("native page crash"));
    await page.goto(base + "/atlas");
    await page.getByRole("heading", {name:"Cognitive Atlas"}).waitFor();
    await page.getByText("Verified read authority or operator configuration unavailable.").waitFor();
    assert.equal((await page.request.get(base + "/api/atlas/health")).status(),503);
    // Only a test-local intercepted response; production route above was exercised.
    await page.route("**/api/atlas/beliefs", route => route.fulfill({json:{
      origin:"upstream",version:1,source:"beliefs",endpoint:"beliefs",receivedAt:new Date().toISOString(),
      records:[{id:"fixture-belief",fields:{statement:"Isolated test record",confidence:0.5,state:"hypothesis"}}],
      totalInResponse:1,truncated:false,nextCursorPresent:false
    }}));
    await page.getByRole("button",{name:"Knowledge",exact:true}).click();
    await page.getByText("Isolated test record").waitFor();
    await page.getByRole("searchbox").fill("missing");
    await page.getByText("No matching received records.").waitFor();
    await page.getByRole("searchbox").fill("");
    await page.getByText("Isolated test record").waitFor();
    await page.unroute("**/api/atlas/beliefs");
    await page.route("**/api/atlas/beliefs", route => route.fulfill({json:{
      origin:"upstream",version:1,source:"beliefs",endpoint:"beliefs",receivedAt:new Date().toISOString(),
      records:[{id:"fixture-belief",fields:{statement:"Isolated test record",confidence:0.6,state:"hypothesis"}}],
      totalInResponse:1,truncated:false,nextCursorPresent:false
    }}));
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await page.getByText("1 changed projections",{exact:false}).waitFor();
    await page.getByText("No claim of creation, deletion",{exact:false}).waitFor();
    await page.unroute("**/api/atlas/beliefs");
    await page.route("**/api/atlas/beliefs", route => route.fulfill({json:{version:999}}));
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await page.getByText("Previous observation — read failed").waitFor();
    await page.getByText("Isolated test record").waitFor();
    await page.unroute("**/api/atlas/beliefs");
    await page.route("**/api/atlas/beliefs", route => route.fulfill({status:401,json:{detail:"operator_session_required"}}));
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await page.getByText("Session expired").waitFor();
    assert.equal(await page.getByText("Isolated test record").count(),0);
    for (const viewport of [{width:320,height:568},{width:844,height:390},{width:390,height:844}]) {
      await page.setViewportSize(viewport);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1));
    }
    assert.deepEqual(failures,[]);
    await page.screenshot({path:"atlas-" + engine.name() + ".png",fullPage:true});
    console.log(engine.name() + ": Atlas isolated rendering, contract rejection, search, session expiry and viewport checks PASS");
  } finally { await browser.close(); }
}
