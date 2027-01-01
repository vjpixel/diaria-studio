/**
 * test/weekly-worker-dispatch.test.ts (#8310, #18214)
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { resolve } from "node:path";

import { resolveWeeklyPublishedPath } from "../scripts/lib/weekly-worker-dispatch.ts";

describe("resolveWeeklyPublishedPath — caminho canônico da semanal", () => {
  it("monta data/weekly/{saturday}/06-weekly-published.json", () => {
    const p = resolveWeeklyPublishedPath("/repo", "260912");
    assert.equal(p, resolve("/repo", "data", "weekly", "260912", "06-weekly-published.json"));
  });

  it("contém o nome do store semanal", () => {
    assert.match(resolveWeeklyPublishedPath(".", "260905"), /06-weekly-published\.json$/);
  });
});
