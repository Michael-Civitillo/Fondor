"use client";

import { AlertTriangle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

/**
 * What an AI report could not cover, as the server worked it out: sections
 * whose data could not be read, sections cut short, and a report that breaks
 * off. Shown beside the
 * summary rather than left to the model to mention, because the model may
 * not, and nothing it writes can be relied on to say what is missing.
 */
export interface Coverage {
  unavailable: Array<{ section: string; error: string }>;
  truncated: string[];
  /** The report itself stops part-way. */
  cutShort: boolean;
}

/** The coverage fields of an AI route's answer, or null when there are none. */
export function readCoverage(data: unknown): Coverage | null {
  if (!data || typeof data !== "object") return null;
  const d = data as { unavailable?: unknown; truncated?: unknown; cutShort?: unknown };
  const unavailable = Array.isArray(d.unavailable)
    ? d.unavailable
        .filter(
          (u): u is { section: string; error: string } =>
            !!u &&
            typeof (u as { section?: unknown }).section === "string" &&
            typeof (u as { error?: unknown }).error === "string"
        )
        .slice(0, 20)
    : [];
  const truncated = Array.isArray(d.truncated)
    ? d.truncated.filter((t): t is string => typeof t === "string").slice(0, 20)
    : [];
  const cutShort = d.cutShort === true;
  return unavailable.length > 0 || truncated.length > 0 || cutShort
    ? { unavailable, truncated, cutShort }
    : null;
}

export function CoverageNote({ gaps }: { gaps: Coverage | null }) {
  if (!gaps) return null;
  return (
    <Alert variant="warning" data-testid="ai-coverage-note">
      <AlertTriangle />
      <AlertTitle>This report does not cover everything.</AlertTitle>
      <AlertDescription>
        <ul className="list-inside list-disc space-y-0.5 text-xs">
          {gaps.unavailable.map((u) => (
            <li key={`u:${u.section}`}>
              {u.section}: could not be read ({u.error})
            </li>
          ))}
          {gaps.truncated.map((t) => (
            <li key={`t:${t}`}>{t}: only the first part was read</li>
          ))}
          {gaps.cutShort && (
            <li>The report itself stops part-way. Run it again for a full one.</li>
          )}
        </ul>
      </AlertDescription>
    </Alert>
  );
}
