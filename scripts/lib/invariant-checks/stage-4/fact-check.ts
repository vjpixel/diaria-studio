/** Invariante do Stage 4 — checagem de fatos presente e em dia (#16738). */
import { checkFactCheckPresence } from "../../fact-check-presence.ts";
import type { InvariantViolation } from "../types.ts";

export function checkFactCheckPresent(editionDir: string): InvariantViolation[] {
  const found = checkFactCheckPresence(editionDir);
  if (!found) return [];
  return [
    {
      rule: "fact-check-present",
      message: found.message,
      source_issue: "#16738",
      severity: "warning",
      file: "_internal/fact-check.json",
    },
  ];
}
