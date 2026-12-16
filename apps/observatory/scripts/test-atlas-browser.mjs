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
    const eventAt="2026-12-15T20:00:00.000Z";
    const event=(id,event_type="cycle.completed")=>({id,fields:{event_type,occurred_at:eventAt,correlation_id:"isolated-test-correlation"}});
    let eventRows=[event("recorder-a"),event("recorder-b")];
    let eventStatus=200;
    await page.route("**/api/atlas/events",route=>route.fulfill(eventStatus===200?{json:{
      origin:"upstream",version:1,source:"events",endpoint:"learning-events",receivedAt:new Date().toISOString(),
      records:eventRows,totalInResponse:eventRows.length,truncated:false,nextCursorPresent:false
    }}:{status:eventStatus,json:{detail:"isolated_failure"}}));
    await page.getByRole("button",{name:"Chronicle",exact:true}).click();
    const recorder=page.getByRole("region",{name:"Cognitive flight recorder"});
    await recorder.getByText("First observed window",{exact:true}).waitFor();
    await recorder.getByRole("button",{name:"Explore session evidence"}).click();
    await recorder.getByText("Event ID: recorder-a",{exact:true}).waitFor();
    await recorder.getByRole("button",{name:"Inspect reported correlation"}).first().click();
    await recorder.getByText("Reported correlation within segment 0: isolated-test-correlation").waitFor();
    await recorder.getByRole("button",{name:"Show all retained events"}).click();
    eventRows=[event("recorder-b"),event("recorder-c")];
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await recorder.getByText("Shared event IDs observed",{exact:true}).waitFor();
    await recorder.getByText("3 retained observed events",{exact:false}).waitFor();
    eventRows=[event("recorder-b","belief.created")];
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await page.getByText("Conflicting event observation rejected; last accepted window retained.").waitFor();
    await recorder.getByText("1 rejected identity or receipt conflicts.",{exact:false}).waitFor();
    eventStatus=502;
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await recorder.getByText("Read interrupted — continuity unproven",{exact:true}).waitFor();
    eventStatus=200;
    eventRows=[event("recorder-c"),event("recorder-d")];
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await recorder.getByText("Continuity unproven — no shared IDs",{exact:true}).waitFor();
    await recorder.getByText("4 retained observed events",{exact:false}).waitFor();
    await page.getByRole("button",{name:"Knowledge",exact:true}).click();
    await page.getByRole("button",{name:"Chronicle",exact:true}).click();
    await recorder.getByText("Continuity unproven — no shared IDs",{exact:true}).waitFor();
    // Exercise lifecycle invalidation with an outstanding, deliberately delayed read.
    await page.unroute("**/api/atlas/events");
    let startRead;
    const readStarted=new Promise(resolve=>{startRead=resolve;});
    let releaseRead;
    const holdRead=new Promise(resolve=>{releaseRead=resolve;});
    let delayed=true;
    await page.route("**/api/atlas/events",async route=>{
      if(delayed){delayed=false;startRead();await holdRead;try{await route.fulfill({json:{
        origin:"upstream",version:1,source:"events",endpoint:"learning-events",receivedAt:new Date().toISOString(),
        records:[event("late-private-event")],totalInResponse:1,truncated:false,nextCursorPresent:false
      }});}catch{/* aborted request */}return;}
      await route.fulfill({json:{origin:"upstream",version:1,source:"events",endpoint:"learning-events",receivedAt:new Date().toISOString(),
        records:[event("resumed-event")],totalInResponse:1,truncated:false,nextCursorPresent:false}});
    });
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await readStarted;
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent("pagehide",{persisted:true})));
    await recorder.waitFor({state:"detached"});
    releaseRead();
    await page.evaluate(()=>window.dispatchEvent(new PageTransitionEvent("pageshow",{persisted:true})));
    await recorder.getByText("First observed window",{exact:true}).waitFor();
    await recorder.getByText("1 retained observed events",{exact:false}).waitFor();
    assert.equal(await page.getByText("late-private-event",{exact:true}).count(),0);
    await page.unroute("**/api/atlas/events");
    await page.route("**/api/atlas/events",route=>route.fulfill({status:403,json:{detail:"isolated_forbidden"}}));
    await page.getByRole("button",{name:"Refresh",exact:true}).click();
    await page.getByText("Session expired").waitFor();
    assert.equal(await recorder.count(),0);
    await page.unroute("**/api/atlas/events");
    // Reload to independently test the original belief-session-expiry path.
    await page.reload();
    await page.getByRole("heading",{name:"Cognitive Atlas"}).waitFor();
    await page.route("**/api/atlas/beliefs", route => route.fulfill({json:{
      origin:"upstream",version:1,source:"beliefs",endpoint:"beliefs",receivedAt:new Date().toISOString(),
      records:[{id:"fixture-belief",fields:{statement:"Isolated test record",confidence:0.5,state:"hypothesis"}}],
      totalInResponse:1,truncated:false,nextCursorPresent:false
    }}));
    await page.getByRole("button",{name:"Knowledge",exact:true}).click();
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
