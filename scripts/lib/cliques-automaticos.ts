/**
 * cliques-automaticos.ts (#17332): medida do padrão de clique de verificador
 * automático de e-mail e do quanto ele pesa em `leitor-v1` e no CTR. Não altera a definição
 * de leitor; o desconto por link vive em `desconto-cliques-automaticos.ts`. Método e limites em
 * `docs/definicao-leitor.md`.
 *
 * Puro, sem I/O. As saídas agregadas nunca levam e-mail, domínio nem id.
 */
import { isLeitorV1, type LeitorInput } from "./leitor.ts";

/** Provedores abertos ao público: ficam fora da concentração por domínio. */
export const PROVEDORES_PUBLICOS: ReadonlySet<string> = new Set([
  "gmail.com", "googlemail.com", "hotmail.com", "hotmail.com.br", "outlook.com", "outlook.com.br",
  "live.com", "msn.com", "yahoo.com", "yahoo.com.br", "ymail.com", "icloud.com", "me.com", "mac.com",
  "proton.me", "protonmail.com", "uol.com.br", "bol.com.br", "terra.com.br", "ig.com.br", "globo.com",
  "globomail.com", "aol.com", "zoho.com",
]);

export interface PessoaCliques {
  key: string;
  /** Domínio do e-mail, só para agrupar; nunca sai num resultado. */
  dominio: string;
  recebidas: ReadonlySet<string>;
  /** Edições com ao menos um clique. */
  clicadas: ReadonlySet<string>;
  /** Links distintos clicados por edição (piso: a captura por link pode faltar). */
  links: ReadonlyMap<string, number>;
  /** Minutos entre o envio e o ÚLTIMO clique, só nas edições medidas. */
  minutos: ReadonlyMap<string, number>;
  /** `LeitorInput` da régua oficial; ausente quando a pessoa não está nela. */
  leitor?: LeitorInput;
}

export interface Nivel {
  nome: string;
  /** Fração mínima das edições recebidas em que houve clique. */
  freqMin: number;
  /** Mediana mínima de links distintos por edição clicada. */
  linksMin: number;
  /** Clique "rápido": último clique até N minutos depois do envio. */
  minutosMax: number;
  /** Fração mínima rápida entre as edições com horário medido. */
  rapidasMin: number;
}

export const NIVEIS: readonly Nivel[] = [
  { nome: "estrito", freqMin: 0.8, linksMin: 5, minutosMax: 10, rapidasMin: 0.8 },
  { nome: "intermediario", freqMin: 0.6, linksMin: 3, minutosMax: 30, rapidasMin: 0.6 },
  { nome: "frouxo", freqMin: 0.5, linksMin: 2, minutosMax: 60, rapidasMin: 0.5 },
];

export const RECEBIDAS_MIN = 5;
/** Menos horários que isto: não dá para julgar o tempo da pessoa. */
export const HORARIOS_MIN = 3;

export function mediana(xs: readonly number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

const clicadasRecebidas = (p: PessoaCliques) => [...p.clicadas].filter((e) => p.recebidas.has(e));

/** Frequência e volume de links, sem olhar o horário. */
export function temComportamento(p: PessoaCliques, n: Nivel): boolean {
  if (p.recebidas.size < RECEBIDAS_MIN) return false;
  const cl = clicadasRecebidas(p);
  if (cl.length === 0 || cl.length / p.recebidas.size < n.freqMin) return false;
  // Clique sem linha por link vale 1.
  return (mediana(cl.map((e) => p.links.get(e) ?? 1)) ?? 0) >= n.linksMin;
}

export type Tempo = "rapido" | "lento" | "sem-medida";

export function classificarTempo(p: PessoaCliques, n: Nivel): Tempo {
  const xs = [...p.minutos.values()];
  if (xs.length < HORARIOS_MIN) return "sem-medida";
  return xs.filter((m) => m <= n.minutosMax).length / xs.length >= n.rapidasMin ? "rapido" : "lento";
}

/** Marcados = comportamento + clique rápido. Sem horário medido não marca. */
export function marcar(pessoas: readonly PessoaCliques[], n: Nivel): Set<string> {
  return new Set(
    pessoas.filter((p) => temComportamento(p, n) && classificarTempo(p, n) === "rapido").map((p) => p.key),
  );
}

export interface DistribuicaoRapidos {
  ate_20_pct: number;
  entre: number;
  de_80_pct_ou_mais: number;
  sem_horario: number;
}

/** Pessoas por fração de cliques até `minutosMax`; "sem horário" = menos de `HORARIOS_MIN`. */
export function distribuirRapidos(pessoas: readonly PessoaCliques[], minutosMax: number): DistribuicaoRapidos {
  const d: DistribuicaoRapidos = { ate_20_pct: 0, entre: 0, de_80_pct_ou_mais: 0, sem_horario: 0 };
  for (const p of pessoas) {
    const xs = [...p.minutos.values()];
    if (xs.length < HORARIOS_MIN) {
      d.sem_horario++;
      continue;
    }
    const f = xs.filter((m) => m <= minutosMax).length / xs.length;
    if (f <= 0.2) d.ate_20_pct++;
    else if (f >= 0.8) d.de_80_pct_ou_mais++;
    else d.entre++;
  }
  return d;
}

export interface Concentracao {
  grupos: { rotulo: string; pessoas: number }[];
  emGrupo: number;
  provedorPublico: number;
  corporativoIsolado: number;
}

/** Domínios corporativos com 2+ marcados viram rótulos anônimos. */
export function concentrar(pessoas: readonly PessoaCliques[], marcados: ReadonlySet<string>): Concentracao {
  const porDominio = new Map<string, number>();
  let provedorPublico = 0;
  for (const p of pessoas) {
    if (!marcados.has(p.key)) continue;
    if (PROVEDORES_PUBLICOS.has(p.dominio)) provedorPublico++;
    else porDominio.set(p.dominio, (porDominio.get(p.dominio) ?? 0) + 1);
  }
  const contagens = [...porDominio.values()].sort((a, b) => b - a);
  const grupos = contagens
    .filter((c) => c >= 2)
    .map((c, i) => ({ rotulo: `domínio corporativo ${String.fromCharCode(65 + i)}`, pessoas: c }));
  return {
    grupos,
    emGrupo: grupos.reduce((a, g) => a + g.pessoas, 0),
    provedorPublico,
    corporativoIsolado: contagens.filter((c) => c === 1).length,
  };
}

export interface Impacto {
  leitores: number;
  leitoresSemMarcados: number;
  /** CTR agregado da régua oficial (cliques únicos ÷ recebidas, só ativos). */
  ctrBasePct: number;
  ctrBaseSemMarcadosPct: number;
  /** Mediana, entre as edições, de quem clicou ÷ quem recebeu. */
  ctrEdicaoPct: number;
  ctrEdicaoSemMarcadosPct: number;
  /** Parcela dos pares (assinante, link clicado) que vem dos marcados. */
  cliquesPorLinkDosMarcadosPct: number;
  paresCapturados: number;
  paresDosMarcados: number;
}

const pct = (a: number, b: number) => (b > 0 ? (a / b) * 100 : 0);

export function medirImpacto(
  pessoas: readonly PessoaCliques[],
  marcados: ReadonlySet<string>,
  edicoes: readonly string[],
): Impacto {
  let leitores = 0;
  let leitoresSem = 0;
  const base = { c: 0, r: 0, cs: 0, rs: 0 };
  let pares = 0;
  let paresMarcados = 0;
  for (const p of pessoas) {
    const fora = marcados.has(p.key);
    if (p.leitor) {
      if (isLeitorV1(p.leitor)) {
        leitores++;
        if (!fora) leitoresSem++;
      }
      if (p.leitor.status === "active") {
        base.c += p.leitor.totalUniqueClicked;
        base.r += p.leitor.totalReceived;
        if (!fora) {
          base.cs += p.leitor.totalUniqueClicked;
          base.rs += p.leitor.totalReceived;
        }
      }
    }
    for (const n of p.links.values()) {
      pares += n;
      if (fora) paresMarcados += n;
    }
  }
  const porEdicao: number[] = [];
  const porEdicaoSem: number[] = [];
  for (const e of edicoes) {
    const t = { c: 0, r: 0, cs: 0, rs: 0 };
    for (const p of pessoas) {
      if (!p.recebidas.has(e)) continue;
      const clicou = p.clicadas.has(e) ? 1 : 0;
      t.r++;
      t.c += clicou;
      if (!marcados.has(p.key)) {
        t.rs++;
        t.cs += clicou;
      }
    }
    if (t.r > 0) porEdicao.push(pct(t.c, t.r));
    if (t.rs > 0) porEdicaoSem.push(pct(t.cs, t.rs));
  }
  return {
    leitores,
    leitoresSemMarcados: leitoresSem,
    ctrBasePct: pct(base.c, base.r),
    ctrBaseSemMarcadosPct: pct(base.cs, base.rs),
    ctrEdicaoPct: mediana(porEdicao) ?? 0,
    ctrEdicaoSemMarcadosPct: mediana(porEdicaoSem) ?? 0,
    cliquesPorLinkDosMarcadosPct: pct(paresMarcados, pares),
    paresCapturados: pares,
    paresDosMarcados: paresMarcados,
  };
}

export interface ResultadoNivel {
  nivel: Nivel;
  comportamento: number;
  tempo: Record<Tempo, number>;
  marcados: number;
  concentracao: Concentracao;
  impacto: Impacto;
  /** Recorte estreito: só marcados em grupo de domínio corporativo (2+). */
  marcadosEmGrupo: number;
  impactoSoEmGrupo: Impacto;
}

export function avaliarNivel(
  pessoas: readonly PessoaCliques[],
  edicoes: readonly string[],
  n: Nivel,
): ResultadoNivel {
  const comp = pessoas.filter((p) => temComportamento(p, n));
  const tempo: Record<Tempo, number> = { rapido: 0, lento: 0, "sem-medida": 0 };
  for (const p of comp) tempo[classificarTempo(p, n)]++;
  const marcados = marcar(pessoas, n);
  const porDominio = new Map<string, string[]>();
  for (const p of pessoas) {
    if (!marcados.has(p.key) || PROVEDORES_PUBLICOS.has(p.dominio)) continue;
    porDominio.set(p.dominio, [...(porDominio.get(p.dominio) ?? []), p.key]);
  }
  const emGrupo = new Set([...porDominio.values()].filter((k) => k.length >= 2).flat());
  return {
    nivel: n,
    comportamento: comp.length,
    tempo,
    marcados: marcados.size,
    concentracao: concentrar(pessoas, marcados),
    impacto: medirImpacto(pessoas, marcados, edicoes),
    marcadosEmGrupo: emGrupo.size,
    impactoSoEmGrupo: medirImpacto(pessoas, emGrupo, edicoes),
  };
}
