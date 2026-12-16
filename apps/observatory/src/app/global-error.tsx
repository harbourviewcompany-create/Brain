"use client";

import { ObservatoryFailure } from "@/components/observatory/ObservatoryFailure";

export default function GlobalError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{margin:0,background:"#05080d"}}>
        <ObservatoryFailure reset={reset} />
      </body>
    </html>
  );
}
