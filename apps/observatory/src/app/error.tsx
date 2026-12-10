"use client";

export default function ObservatoryError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <main role="alert" style={{ padding: "2rem", maxWidth: 560, margin: "auto" }}>
      <h1>Brain Observatory could not render</h1>
      <p>The interface encountered an unexpected error. This does not establish the status of the Brain runtime.</p>
      <button type="button" onClick={() => reset()}>Retry interface</button>
      <p><button type="button" onClick={() => { window.location.href = "/login"; }}>Return to operator sign-in</button></p>
    </main>
  );
}
