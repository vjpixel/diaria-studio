/**
 * #16571 — o evento de confirmação foi aposentado (decisão do editor,
 * 24/12/2026): nenhuma task agendada envia confirmação a Meta ou Google, e o
 * timer ainda armado no `300` vira no-op em vez de erro.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { SCHEDULED_TASKS, getScheduledTaskByName, isRetiredTaskName } from "../scripts/lib/scheduled-tasks.ts";
import { main as runTask } from "../scripts/run-task.ts";

const RETIRED = ["Diaria-Google-Ads-Confirmations-Upload", "Diaria-Meta-Capi-Confirmations-Send"];
const SENDERS = ["scripts/upload-google-ads-confirmations.ts", "scripts/meta-capi-confirmations-send.ts"];

describe("#16571 — envios de confirmação aposentados", () => {
  it("nenhuma task do registro roda os scripts de envio", () => {
    const found = SCHEDULED_TASKS.filter((t) => t.steps.some((s) => SENDERS.includes(s.script))).map((t) => t.name);
    assert.deepEqual(found, []);
  });

  it("as duas estão fora do registro e marcadas como retiradas", () => {
    for (const name of RETIRED) {
      assert.equal(getScheduledTaskByName(name), undefined, name);
      assert.ok(isRetiredTaskName(name), name);
    }
  });

  it("disparo residual do timer no 300 sai 0 sem rodar passo", async () => {
    for (const name of RETIRED) assert.equal(await runTask(["--task", name], "/repo-inexistente-16571"), 0, name);
  });
});
