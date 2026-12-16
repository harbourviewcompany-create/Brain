"use client";

import { ObservatoryFailure } from "@/components/observatory/ObservatoryFailure";

export default function ErrorBoundary({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return <ObservatoryFailure reset={reset} />;
}
