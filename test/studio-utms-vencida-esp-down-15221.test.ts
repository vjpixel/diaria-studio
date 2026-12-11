/**
 * test/studio-utms-vencida-esp-down-15221.test.ts (#15221)
 *
 * Regressão: o finding `vencida` (#15179) não depende de dado de conversão,
 * mas o `/utms` devolvia `drift: []` inteiro quando a leitura do ESP
 * (Beehiiv/Kit) falhava, e o lembrete de reverter a bio temporária sumia
 * justo nesse dia. Agora, com o ESP fora, só o `vencida` sobrevive.
 *
 * NUNCA bate em rede: ESP e Brevo injetados, `env` controlado.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildUtmsData,
  clearUtmsCache,
  computeDrift,
  computeExpiredSurfaces,
} from "../scripts/studio-ui/studio-utms.ts";
import type { ExternalUtmSurface } from "../scripts/lib/shared/utm-registry.ts";

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, "data", "editions"), { recursive: true });
  return root;
}

function surface(over: Partial<ExternalUtmSurface> & { id: string }): ExternalUtmSurface {
  return {
    label: `bio ${over.id}`,
    source: "instagram",
    medium: "bio",
    campaign: `bio-${over.id}`,
    panelUrl: "https://example.invalid/painel",
    field: "Link na bio",
    description: "fixture",
    status: "ativo",
    ...over,
  } as ExternalUtmSurface;
}

const SURFACES: ExternalUtmSurface[] = [
  surface({ id: "temp-vencida", validUntil: "2026-12-17", appliedAt: "2026-12-10" }),
  surface({ id: "temp-no-prazo", validUntil: "2026-12-31", appliedAt: "2026-12-10" }),
  surface({ id: "temp-aposentada", validUntil: "2026-12-17", status: "aposentado" }),
  surface({ id: "permanente", appliedAt: "2026-01-01" }),
];

const failingEsp = (async () => {
  throw new Error("Beehiiv API 500");
}) as never;
const noClicks = (async () => ({ clicksByCampaign: {}, campaignsRead: 0, error: "sem key" })) as never;

describe("#15221 — `vencida` sobrevive à falha do ESP", () => {
  it("ESP Beehiiv fora do ar: drift traz só o `vencida`", async () => {
    const root = tempRoot("studio-utms-15221-");
    clearUtmsCache();
    try {
      const data = await buildUtmsData(root, {
        env: {},
        fetchSubscriptions: failingEsp,
        fetchClicks: noClicks,
        externalSurfaces: SURFACES,
        todayBrt: "2026-12-18",
      });
      assert.match(data.beehiivError ?? "", /500/);
      assert.deepEqual(
        data.drift.map((d) => [d.kind, d.key]),
        [["vencida", "temp-vencida"]],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ESP Kit fora do ar: mesmo comportamento", async () => {
    const root = tempRoot("studio-utms-15221-kit-");
    clearUtmsCache();
    try {
      const data = await buildUtmsData(root, {
        env: { KIT_API_KEY: "fake-key-nunca-usada" },
        subscriberBackend: "kit",
        // Rede de segurança: se a resolução cair no fallback beehiiv, nunca bate em rede.
        fetchSubscriptions: failingEsp,
        fetchSubscriptionsKit: (async () => {
          throw new Error("Kit API 503");
        }) as never,
        fetchClicks: noClicks,
        externalSurfaces: SURFACES,
        todayBrt: "2026-12-18",
      });
      assert.match(data.beehiivError ?? "", /Kit API 503/, "falha do Kit vira beehiivError (nome legado)");
      assert.deepEqual(
        data.drift.map((d) => [d.kind, d.key]),
        [["vencida", "temp-vencida"]],
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("no próprio validUntil ainda não vence (comparação estrita)", async () => {
    const root = tempRoot("studio-utms-15221-limite-");
    clearUtmsCache();
    try {
      const data = await buildUtmsData(root, {
        env: {},
        fetchSubscriptions: failingEsp,
        fetchClicks: noClicks,
        externalSurfaces: SURFACES,
        todayBrt: "2026-12-17",
      });
      assert.deepEqual(data.drift, []);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("computeExpiredSurfaces e computeDrift concordam sobre o `vencida`", () => {
    const today = "2026-12-18";
    const viaDrift = computeDrift([], {}, { externals: SURFACES, todayBrt: today }).filter(
      (d) => d.kind === "vencida",
    );
    assert.deepEqual(computeExpiredSurfaces(SURFACES, today), viaDrift);
    assert.equal(viaDrift.length, 1);
  });
});
