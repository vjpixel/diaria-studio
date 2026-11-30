/**
 * test/retrospectiva-clube-12613.test.ts (#12613)
 *
 * Regressão do redesenho dos níveis de apoio lançado em 01/12/2026: a
 * Retrospectiva do Mês desceu do Conselho (R$25) para o Clube (R$10, id
 * interno `apoiador`). Duas superfícies precisam concordar, e o modo de falha
 * é mudar uma e esquecer a outra (foi o que o #7658 corrigiu na direção
 * contrária):
 *
 *   - web: `RETROSPECTIVA_DO_MES_NIVEIS` monta a allowlist do KV que o
 *     `workers/retrospectiva` consulta (`build-apoiador-allowlist.ts`);
 *   - e-mail: `APOIADORES_MENSAL_NIVEIS` é o que `sync-apoio-mensal-tag-kit.ts`
 *     projeta na tag Kit `apoio-retrospectiva`.
 *
 * Quem fica de fora segue de fora: Comunidade (`amigo`, R$5) e quem não apoia.
 * A votação do tema do Artigo Especial NÃO desceu junto (fica no Conselho).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";

import {
  RETROSPECTIVA_DO_MES_NIVEIS,
  computeApoiadorAllowlist,
} from "../scripts/build-apoiador-allowlist.ts";
import { APOIADORES_MENSAL_NIVEIS } from "../scripts/lib/mensal/apoiadores-kit-channel.ts";
import { VOTO_TEMA_NIVEIS } from "../scripts/lib/voto-tema-channel.ts";
import {
  selectMembersByApoioNivel,
  type SelectableKitSubscriber,
} from "../scripts/lib/shared/kit-apoio-tag.ts";
import { KIT_APOIO_NIVEL_FIELD_KEY } from "../scripts/lib/apoio-segments-canonical-kit.ts";
import type { ContactWithStatus } from "../scripts/lib/apoios-data.ts";
import {
  LEGACY_TIER_BLOCK_12613,
  TIER_BLOCK,
  applyRetrospectivaBoxUpdate,
  buildDefaultRetrospectivaBox,
} from "../scripts/update-retrospectiva-box.ts";

function apoiando(email: string, monthlyValue: number): ContactWithStatus {
  return {
    emails: [email],
    status: { label: "apoiando", monthlyValue, matchedEmail: email },
  } as unknown as ContactWithStatus;
}

const sub = (id: number, email_address: string, apoio_nivel: string): SelectableKitSubscriber => ({
  id,
  email_address,
  state: "active",
  fields: { apoio_nivel },
});

describe("#12613 — Retrospectiva do Mês a partir do Clube", () => {
  it("web e e-mail têm o MESMO conjunto de níveis, com o Clube", () => {
    assert.deepEqual([...RETROSPECTIVA_DO_MES_NIVEIS].sort(), ["apoiador", "mantenedor", "patrono"]);
    assert.deepEqual([...APOIADORES_MENSAL_NIVEIS].sort(), [...RETROSPECTIVA_DO_MES_NIVEIS].sort());
  });

  it("allowlist web: Clube R$10 entra; Comunidade R$5 não", () => {
    const out = computeApoiadorAllowlist([
      apoiando("comunidade@x.com", 5),
      apoiando("clube@x.com", 10),
      apoiando("conselho@x.com", 25),
      apoiando("nucleo@x.com", 50),
    ]);
    assert.deepEqual(out, ["clube@x.com", "conselho@x.com", "nucleo@x.com"]);
  });

  it("tag apoio-retrospectiva: projeta o Clube; Comunidade fica fora", () => {
    const out = selectMembersByApoioNivel(
      [
        sub(1, "comunidade@x.com", "amigo"),
        sub(2, "clube@x.com", "apoiador"),
        sub(3, "conselho@x.com", "mantenedor"),
        sub(4, "nucleo@x.com", "patrono"),
      ],
      APOIADORES_MENSAL_NIVEIS,
      KIT_APOIO_NIVEL_FIELD_KEY,
    );
    assert.deepEqual(out.map((m) => m.email).sort(), ["clube@x.com", "conselho@x.com", "nucleo@x.com"]);
  });

  it("a votação do tema do Artigo Especial não desceu junto (segue Conselho e Núcleo)", () => {
    assert.deepEqual([...VOTO_TEMA_NIVEIS], ["mantenedor", "patrono"]);
  });

  it("box da diária: o texto do tier cita o Clube, e a frase antiga de Conselho e Núcleo é trocada", () => {
    assert.match(TIER_BLOCK, /a partir do Clube/);
    assert.doesNotMatch(TIER_BLOCK, /Conselho e do Núcleo/);
    const input = { mesLabel: "Novembro", temas: ["a", "b", "c"], url: "https://retrospectiva.diar.ia.br/2611" };
    const antigo = buildDefaultRetrospectivaBox(input).replace(TIER_BLOCK, LEGACY_TIER_BLOCK_12613);
    assert.ok(antigo.includes(LEGACY_TIER_BLOCK_12613));
    const next = applyRetrospectivaBoxUpdate(antigo, input);
    assert.equal(next, buildDefaultRetrospectivaBox(input));
    // Texto editado à mão (não literal) fica intocado (#495).
    const editado = antigo.replace("outras recompensas exclusivas.", "outras recompensas (à mão).");
    assert.ok(applyRetrospectivaBoxUpdate(editado, input).includes("Apoiadores do Conselho e do Núcleo recebem"));
  });
});
