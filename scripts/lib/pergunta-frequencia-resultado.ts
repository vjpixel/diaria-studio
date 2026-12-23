/**
 * Miolo da apuração da pergunta de frequência (#16510). Puro: recebe o que já
 * foi lido do Kit, um registro por broadcast que levou o bloco, e devolve só
 * contagens (nunca e-mail nem nome).
 *
 * Um voto por assinante: vale a edição mais recente em que clicou. Duas ou
 * mais opções na mesma edição = "indefinido" (verificador de link abre todas,
 * ou a pessoa mudou de ideia), contado à parte e nunca somado a uma opção.
 *
 * Recorte de leitura: abertura nas edições da janela. "frequente" = abriu mais
 * da metade das edições que recebeu; "pouco" = o resto. Abertura infla com o
 * Apple MPP — é um recorte grosso, não o `leitor-v1`.
 */
import { FREQUENCIA_OPCOES, type FrequenciaSlug } from "./pergunta-frequencia.ts";

export type Publico = "diaria" | "frio";

export interface BroadcastVotos {
  edition: string;
  publico: Publico;
  sent: readonly string[];
  opens: readonly string[];
  votes: Partial<Record<FrequenciaSlug, readonly string[]>>;
}

export type Contagem = Record<FrequenciaSlug, number> & { indefinido: number };

export interface ResultadoPublico {
  edicoes: string[];
  destinatarios: number;
  /** Quem deu voto válido (sem os indefinidos). */
  votantes: number;
  votos: Contagem;
  recorte: Record<"frequente" | "pouco", Contagem & { destinatarios: number }>;
}

const zero = (): Contagem => ({
  ...(Object.fromEntries(FREQUENCIA_OPCOES.map((o) => [o.slug, 0])) as Record<FrequenciaSlug, number>),
  indefinido: 0,
});

const key = (email: string) => email.trim().toLowerCase();

export function apurarFrequencia(broadcasts: readonly BroadcastVotos[]): Record<Publico, ResultadoPublico> {
  // Voto: atravessa os dois públicos (quem muda de público entre edições vota uma vez).
  const votoDe = new Map<string, { edition: string; publico: Publico; opcoes: Set<FrequenciaSlug> }>();
  for (const b of broadcasts) {
    for (const { slug } of FREQUENCIA_OPCOES) {
      for (const email of b.votes[slug] ?? []) {
        const k = key(email);
        const atual = votoDe.get(k);
        if (!atual || b.edition > atual.edition) {
          votoDe.set(k, { edition: b.edition, publico: b.publico, opcoes: new Set([slug]) });
        } else if (b.edition === atual.edition) {
          atual.opcoes.add(slug);
        }
      }
    }
  }

  // Leitura: aberturas sobre edições recebidas, por pessoa, na janela inteira.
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
  const faixa = (k: string): "frequente" | "pouco" =>
    (abertas.get(k)?.size ?? 0) * 2 > (recebidas.get(k)?.size ?? 0) && recebidas.has(k) ? "frequente" : "pouco";

  const resultado = (publico: Publico): ResultadoPublico => {
    const doPublico = broadcasts.filter((b) => b.publico === publico);
    const destinatarios = new Set(doPublico.flatMap((b) => b.sent.map(key)));
    const votos = zero();
    const recorte = {
      frequente: { ...zero(), destinatarios: 0 },
      pouco: { ...zero(), destinatarios: 0 },
    };
    for (const k of destinatarios) recorte[faixa(k)].destinatarios++;
    let votantes = 0;
    for (const [k, voto] of votoDe) {
      if (voto.publico !== publico) continue;
      const campo = voto.opcoes.size > 1 ? "indefinido" : [...voto.opcoes][0];
      votos[campo]++;
      recorte[faixa(k)][campo]++;
      if (campo !== "indefinido") votantes++;
    }
    return {
      edicoes: [...new Set(doPublico.map((b) => b.edition))].sort(),
      destinatarios: destinatarios.size,
      votantes,
      votos,
      recorte,
    };
  };
  return { diaria: resultado("diaria"), frio: resultado("frio") };
}

export function formatarResultado(r: Record<Publico, ResultadoPublico>): string {
  const linha = (c: Contagem) =>
    [...FREQUENCIA_OPCOES.map((o) => `${o.label}: ${c[o.slug]}`), `indefinidos: ${c.indefinido}`].join(" | ");
  return (["diaria", "frio"] as const)
    .map((p) => {
      const x = r[p];
      const pct = x.destinatarios ? ` (${((100 * x.votantes) / x.destinatarios).toFixed(1)}%)` : "";
      return [
        `== ${p === "diaria" ? "Diária" : "Semanal de frio"} — edições ${x.edicoes.join(", ") || "(nenhuma)"}`,
        `votantes: ${x.votantes} de ${x.destinatarios} destinatários${pct}`,
        linha(x.votos),
        `  lê com frequência (abriu mais da metade; ${x.recorte.frequente.destinatarios} dest.): ${linha(x.recorte.frequente)}`,
        `  lê pouco (${x.recorte.pouco.destinatarios} dest.): ${linha(x.recorte.pouco)}`,
      ].join("\n");
    })
    .join("\n\n");
}
