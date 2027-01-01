/**
 * Miolo da apuração da pergunta de frequência (#16510). Puro: recebe o que já
 * foi lido do Kit, um registro por broadcast que levou o bloco, e devolve só
 * contagens (nunca e-mail nem nome).
 *
 * Um voto por assinante: vale a edição mais recente em que clicou. Duas ou
 * mais opções na mesma edição = "indefinido" (verificador de link abre todas,
 * ou a pessoa mudou de ideia), contado à parte e nunca somado a uma opção.
 *
 * Recorte de leitura: abertura nas edições da janela, só para quem recebeu
 * {@link MIN_EDICOES_RECORTE} ou mais ("sem base" abaixo disso). "frequente" =
 * abriu mais da metade; "pouco" = o resto. Abertura infla com o Apple MPP — é
 * um recorte grosso, não o `leitor-v1`.
 */
import { FREQUENCIA_OPCOES, type FrequenciaSlug } from "./pergunta-frequencia.ts";

export const MIN_EDICOES_RECORTE = 3;

export interface BroadcastVotos {
  edition: string;
  sent: readonly string[];
  opens: readonly string[];
  votes: Partial<Record<FrequenciaSlug, readonly string[]>>;
}

export type Contagem = Record<FrequenciaSlug, number> & { indefinido: number };
export type Faixa = "frequente" | "pouco" | "sem_base";

export interface Resultado {
  edicoes: string[];
  destinatarios: number;
  /** Quem deu voto válido (sem os indefinidos). */
  votantes: number;
  votos: Contagem;
  recorte: Record<Faixa, Contagem & { destinatarios: number }>;
}

const zero = (): Contagem => ({
  ...(Object.fromEntries(FREQUENCIA_OPCOES.map((o) => [o.slug, 0])) as Record<FrequenciaSlug, number>),
  indefinido: 0,
});

const key = (email: string) => email.trim().toLowerCase();

export type Voto = FrequenciaSlug | "indefinido";

/** Voto que vale por pessoa (chave: e-mail em minúsculas); regra do cabeçalho. */
export function votoPorPessoa(broadcasts: readonly BroadcastVotos[]): Map<string, Voto> {
  const votoDe = new Map<string, { edition: string; opcoes: Set<FrequenciaSlug> }>();
  for (const b of broadcasts) {
    for (const { slug } of FREQUENCIA_OPCOES) {
      for (const email of b.votes[slug] ?? []) {
        const k = key(email);
        const atual = votoDe.get(k);
        if (!atual || b.edition > atual.edition) votoDe.set(k, { edition: b.edition, opcoes: new Set([slug]) });
        else if (b.edition === atual.edition) atual.opcoes.add(slug);
      }
    }
  }
  return new Map([...votoDe].map(([k, v]) => [k, v.opcoes.size > 1 ? "indefinido" : [...v.opcoes][0]]));
}

export function apurarFrequencia(broadcasts: readonly BroadcastVotos[]): Resultado {
  const recebidas = new Map<string, Set<string>>();
  const abertas = new Map<string, Set<string>>();
  const add = (m: Map<string, Set<string>>, email: string, edition: string) => {
    const k = key(email);
    m.set(k, (m.get(k) ?? new Set()).add(edition));
  };
  for (const b of broadcasts) {
    for (const e of b.sent) add(recebidas, e, b.edition);
    for (const e of b.opens) add(abertas, e, b.edition);
  }

  const faixa = (k: string): Faixa => {
    const n = recebidas.get(k)?.size ?? 0;
    if (n < MIN_EDICOES_RECORTE) return "sem_base";
    return (abertas.get(k)?.size ?? 0) * 2 > n ? "frequente" : "pouco";
  };

  const votos = zero();
  const recorte = {
    frequente: { ...zero(), destinatarios: 0 },
    pouco: { ...zero(), destinatarios: 0 },
    sem_base: { ...zero(), destinatarios: 0 },
  };
  for (const k of recebidas.keys()) recorte[faixa(k)].destinatarios++;
  let votantes = 0;
  for (const [k, campo] of votoPorPessoa(broadcasts)) {
    votos[campo]++;
    recorte[faixa(k)][campo]++;
    if (campo !== "indefinido") votantes++;
  }
  return {
    edicoes: [...new Set(broadcasts.map((b) => b.edition))].sort(),
    destinatarios: recebidas.size,
    votantes,
    votos,
    recorte,
  };
}

export function formatarResultado(r: Resultado, avisos: readonly string[] = []): string {
  const linha = (c: Contagem) =>
    [...FREQUENCIA_OPCOES.map((o) => `${o.label}: ${c[o.slug]}`), `indefinidos: ${c.indefinido}`].join(" | ");
  const pct = r.destinatarios ? ` (${((100 * r.votantes) / r.destinatarios).toFixed(1)}%)` : "";
  return [
    `Pergunta de frequência — edições ${r.edicoes.join(", ") || "(nenhuma)"}`,
    `votantes: ${r.votantes} de ${r.destinatarios} destinatários${pct}`,
    linha(r.votos),
    `  lê com frequência (abriu mais da metade; ${r.recorte.frequente.destinatarios} dest.): ${linha(r.recorte.frequente)}`,
    `  lê pouco (${r.recorte.pouco.destinatarios} dest.): ${linha(r.recorte.pouco)}`,
    `  sem base (menos de ${MIN_EDICOES_RECORTE} edições recebidas; ${r.recorte.sem_base.destinatarios} dest.): ${linha(r.recorte.sem_base)}`,
    ...avisos.map((a) => `AVISO: ${a}`),
  ].join("\n");
}
