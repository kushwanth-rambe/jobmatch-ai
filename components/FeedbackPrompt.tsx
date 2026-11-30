"use client";

import { useId } from "react";

/**
 * "Share Feedback" link to the external Google Form. The form opens in a new tab;
 * nothing is embedded and no data is sent from JobMatch.
 */
export const FEEDBACK_FORM_URL = "https://forms.gle/hjLhr2MGZXhMXGfp7";

export function FeedbackPrompt({ text }: { text: string }) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="mt-8 flex flex-col gap-4 rounded-2xl border border-border bg-surface p-5 sm:flex-row sm:items-center sm:justify-between sm:p-6"
    >
      <div>
        <h2 id={headingId} className="text-base font-semibold">
          Help us improve JobMatch AI
        </h2>
        <p className="mt-1 text-sm text-muted">{text}</p>
      </div>
      <a
        href={FEEDBACK_FORM_URL}
        target="_blank"
        rel="noopener noreferrer"
        aria-label="Share Feedback (opens a Google Form in a new tab)"
        className="inline-flex h-11 shrink-0 items-center justify-center gap-1.5 rounded-lg border border-brand/40 bg-brand-soft px-5 text-sm font-medium text-brand-strong transition-colors hover:bg-brand hover:text-brand-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
      >
        Share Feedback
        <span aria-hidden="true">↗</span>
      </a>
    </section>
  );
}
