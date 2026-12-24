import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { runTsxStep } from "../scripts/renumber-edition.ts";

describe("renumber-edition --run-remote: spawn sem npx (#16527)", () => {
  it("spawna o próprio node e repassa o exit code", () => {
    let call: unknown[] = [];
    const status = runTsxStep(["scripts/close-poll.ts", "--edition", "261110"], "/raiz", ((cmd: string, args: string[]) => {
      call = [cmd, args];
      return { status: 7 };
    }) as any);
    assert.equal(status, 7);
    assert.deepEqual(call, [process.execPath, ["--import", "tsx", "scripts/close-poll.ts", "--edition", "261110"]]);
  });

  it("roda um script de verdade em qualquer plataforma", () => {
    assert.equal(runTsxStep(["scripts/append-ci-failure.ts"], process.cwd()), 2);
  });
});
