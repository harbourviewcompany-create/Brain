"use client";

export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ background: "#05080d", color: "#e5e7eb", fontFamily: "system-ui", padding: "2rem" }}>
        <main role="alert">
          <h1>Brain Observatory could not start</h1>
          <p>The interface is unavailable. No runtime status has been verified.</p>
          <button type="button" onClick={() => reset()}>Retry interface</button>
          <p><button type="button" onClick={() => { window.location.href = "/login"; }}>Return to operator sign-in</button></p>
        </main>
      </body>
    </html>
  );
}
