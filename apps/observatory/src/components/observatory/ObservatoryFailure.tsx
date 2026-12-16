"use client";

export function ObservatoryFailure({ reset }: { reset: () => void }) {
  return (
    <main role="alert" data-observatory-failure="render" style={{minHeight:"100vh",background:"#05080d",color:"#eefaff",padding:"max(24px, env(safe-area-inset-top)) 24px",display:"grid",alignContent:"center",gap:16,fontFamily:"system-ui,sans-serif",overflowWrap:"anywhere"}}>
      <h1 style={{fontSize:24,margin:0}}>Observatory rendering interrupted</h1>
      <p style={{margin:0,lineHeight:1.5}}>The interface could not render. Live cognitive state is unavailable in this view. No replacement memory is being displayed.</p>
      <p style={{margin:0,lineHeight:1.5}}>Retry the interface or reload the page. A rendering failure does not establish the condition of the historical memory store.</p>
      <button type="button" onClick={reset} style={{minHeight:48,border:"1px solid #4b88aa",borderRadius:10,background:"#0d2331",color:"#eefaff",font:"inherit",padding:"8px 16px"}}>Retry Observatory</button>
    </main>
  );
}
