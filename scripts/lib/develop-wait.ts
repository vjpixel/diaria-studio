/**
 * develop-wait.ts (#15308, parte 3) — o que uma issue `develop` está
 * ESPERANDO: o editor fazer algo fora de sessão, ou uma sessão
 * `/diaria-develop` pegar.
 *
 * Medição de 11/12/2026: das 19 issues da fila Develop, 18 não esperavam
 * sessão. Nove delas tinham pedido ao editor adiado em loop (31 marcadores
 * `acao-adiada` somados), e o painel contava todas como trabalho de sessão.
 * Este módulo separa as duas leituras para EXIBIÇÃO, sem tocar a
 * classificação: `classifyExecTrack` (`issue-exec-track.ts`) continua a
 * fonte única dos 6 tracks, e os consumidores (overnight, develop,
 * continuo, `overnight-prose-track-map.ts`) não veem este campo.
 *
 * Sinal usado: `contarAdiamentosSeguidos` (`issue-decisions.ts`, parte 1 da
 * mesma issue). Com 1 ou mais adiamentos seguidos, a pendência é do editor
 * (ele já foi perguntado e respondeu "agora não"); com 0, a issue espera
 * sessão. A contagem zera com `decisao-editor` posterior ou sintoma novo,
 * pela mesma regra do teto, então a issue volta para "espera sessão" assim
 * que o editor decide.
 *
 * Limite assumido: issue `develop` que espera o editor mas nunca recebeu um
 * `acao-adiada` (pedido feito por fora do fluxo desbloqueia/develop) aparece
 * como "espera sessão". Sub-conta do lado conservador: o número de "espera
 * sessão" pode ficar acima do real, nunca abaixo.
 *
 * Puro: nenhum I/O. Quem busca os comentários (e filtra autor sem vínculo,
 * #9632) é o chamador, ver `scripts/studio-ui/studio-issues.ts`.
 */

import { ACAO_ADIADA_TETO, contarAdiamentosSeguidos } from "./issue-decisions.ts";
import type { ExecTrack } from "./issue-exec-track.ts";

/** `acao-editor` = pendência do editor fora de sessão; `sessao` = espera uma `/diaria-develop`. */
export type DevelopWaitKind = "acao-editor" | "sessao";

export interface DevelopWait {
  kind: DevelopWaitKind;
  /** Adiamentos seguidos (`contarAdiamentosSeguidos`). 0 quando `kind === "sessao"`. */
  adiamentosSeguidos: number;
  /** `acao` do adiamento mais recente, ou `null`. */
  ultimaAcao: string | null;
  /** `true` quando os adiamentos atingiram `ACAO_ADIADA_TETO`: a próxima
   * pergunta é de destino (engavetar/agendar/manter), não "já fez?". */
  noTeto: boolean;
}

/**
 * Sub-rótulo de uma issue. `null` quando o track não é `develop` (o
 * sub-rótulo só existe dentro de Develop) ou quando os comentários não
 * puderam ser lidos (`trustedComments === null`): sem o dado, a leitura
 * honesta é "não sei", nunca "espera sessão".
 *
 * `trustedComments` são os corpos dos comentários de autor COM vínculo
 * (`trustedCommentBodies`, #9632): o repo é público e um marcador forjado
 * por terceiro não pode mover a issue de lado.
 */
export function deriveDevelopWait(
  track: ExecTrack,
  trustedComments: readonly string[] | null,
): DevelopWait | null {
  if (track !== "develop") return null;
  if (trustedComments === null) return null;
  const { seguidos, ultimaAcao } = contarAdiamentosSeguidos(trustedComments);
  if (seguidos === 0) return { kind: "sessao", adiamentosSeguidos: 0, ultimaAcao: null, noTeto: false };
  return { kind: "acao-editor", adiamentosSeguidos: seguidos, ultimaAcao, noTeto: seguidos >= ACAO_ADIADA_TETO };
}

export interface DevelopWaitSummary {
  /** Issues com track `develop`. */
  total: number;
  /** Esperam uma sessão `/diaria-develop`: o número que mede trabalho de sessão. */
  sessao: number;
  /** Esperam o editor fora de sessão. */
  acaoEditor: number;
  /** Soma dos adiamentos seguidos das que esperam o editor. */
  adiamentos: number;
  /** Develop sem sub-rótulo (comentários não lidos). */
  desconhecido: number;
}

/** Contagem do painel. Pura. */
export function summarizeDevelopWait(
  issues: ReadonlyArray<{ execTrack: ExecTrack; developWait: DevelopWait | null }>,
): DevelopWaitSummary {
  const out: DevelopWaitSummary = { total: 0, sessao: 0, acaoEditor: 0, adiamentos: 0, desconhecido: 0 };
  for (const i of issues) {
    if (i.execTrack !== "develop") continue;
    out.total++;
    if (!i.developWait) out.desconhecido++;
    else if (i.developWait.kind === "sessao") out.sessao++;
    else {
      out.acaoEditor++;
      out.adiamentos += i.developWait.adiamentosSeguidos;
    }
  }
  return out;
}

/** Vocabulário servido ao painel (mesma disciplina de `EXEC_TRACK_UI`: o
 * front não redeclara as frases). */
export const DEVELOP_WAIT_UI: Record<DevelopWaitKind, { label: string; explain: string }> = {
  "acao-editor": {
    label: "espera editor",
    explain:
      "A pendência é do editor, fora de sessão: ele já foi perguntado e adiou (marcador `acao-adiada`). Uma sessão /diaria-develop não adianta esta issue até ele agir ou decidir o destino.",
  },
  sessao: {
    label: "espera sessão",
    explain: "Nenhum adiamento do editor em aberto: é trabalho que uma sessão /diaria-develop consegue fazer.",
  },
};
