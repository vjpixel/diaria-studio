/**
 * scripts/lib/shared/apoiador-beneficios.ts (#15950)
 *
 * O que a página do apoiador (`apoiador.diar.ia.br`) mostra: os bônus do nível
 * da pessoa, o que o próximo nível acrescenta e quais e-mails ela pode ligar ou
 * desligar. Núcleo PURO e worker-safe (sem I/O, sem `node:*`, fronteira
 * `lib/shared/`, #2747): o Worker e os testes leem a mesma tabela.
 *
 * ## Fonte de cada lista
 *
 * A tabela repete os níveis que os canais de entrega já têm (cada um mora num
 * módulo que importa `node:*` e por isso não entra no bundle do Worker), e
 * `test/apoiador-pagina-15950.test.ts` trava a igualdade contra os originais:
 * `RETROSPECTIVA_DO_MES_NIVEIS`, `STACK_EMAIL_NIVEIS`, `MANUAL_DE_BOLSO_NIVEIS`,
 * `MANUAL_DE_BOLSO_PUBLICO_NIVEIS` (Hora Prática), `VOTO_TEMA_NIVEIS` e
 * `kit_claude_semanal.audience_niveis` do `platform.config.json`. Mudar o nível
 * de um bônus é mudar o canal e esta tabela, e o teste reprova se só um mudar.
 *
 * Os bônus sem canal de entrega no repo (nome na lista, desconto, Sala do Núcleo,
 * acesso antecipado, sugestão de temas) seguem a página `apoia.se/diaria`, lida em
 * 22/12/2026 (#16286), com o desconto relido em 27/12/2026 (#16352): mudou lá,
 * muda aqui. O agradecimento na edição fica fora de propósito: não está naquela
 * página e é um gesto único, na entrada.
 *
 * O Artigo Especial saiu dos níveis em 01/12/2026 (#14533) e não aparece aqui.
 */
import type { ApoioNivel } from "./apoio-nivel-types.ts";
import type { ApoioEmailKind } from "./apoio-preferencias.ts";
import { CANECA_MESES } from "./apoiador-meses.ts";
import { MANUAL_DE_BOLSO_PUBLICADOS, MANUAL_DE_BOLSO_TITULOS, manualDeBolsoUrl, parseManualDeBolsoAamm } from "./manual-de-bolso.ts";
import {
  MESES,
  RETROSPECTIVAS_PUBLICADAS,
  retrospectivaLabel,
  retrospectivaUrl,
} from "./retrospectiva-index.ts";
import { classifyRetrospectivaPath } from "./retrospectiva-path.ts";
import { semanalDataBr, semanalUrl, type SemanalEdicao, type SemanalProduto } from "./semanais-apoio.ts";

/** Do menor para o maior. */
export const APOIADOR_NIVEIS_ORDEM: readonly ApoioNivel[] = ["amigo", "apoiador", "mantenedor", "patrono"];

/** Nome público de cada nível (o id interno é o da direita). */
export const APOIADOR_NIVEL_LABEL: Readonly<Record<ApoioNivel, string>> = {
  amigo: "Comunidade",
  apoiador: "Clube",
  mantenedor: "Conselho",
  patrono: "Núcleo",
};

export type BeneficioId =
  | "retrospectiva"
  | "stack"
  | "claude-semanal"
  | "manual-de-bolso"
  | "voto-tema"
  | "hora-pratica"
  | "sala-nucleo"
  | "caneca"
  | "acesso-antecipado"
  | "sugestao-temas"
  | "nome-na-lista"
  | "desconto-curso";

export interface Beneficio {
  id: BeneficioId;
  titulo: string;
  descricao: string;
  /** Níveis com direito (cada nível inclui os de baixo, mas a lista é a do
   *  canal, não uma regra de ordem: o teste a trava contra o canal). */
  niveis: readonly ApoioNivel[];
  /** E-mail da central de preferências que entrega este bônus, quando há. */
  kind?: ApoioEmailKind;
}

export const APOIADOR_BENEFICIOS: readonly Beneficio[] = [
  {
    id: "retrospectiva",
    titulo: "Ligando os Tokens",
    descricao: "A Retrospectiva do Mês, com o que marcou o mês na IA. Sai na primeira semana do mês.",
    niveis: ["apoiador", "mantenedor", "patrono"],
    kind: "retrospectiva",
  },
  {
    id: "stack",
    titulo: "Atualiza AI",
    descricao: "O recap semanal para quem constrói com IA.",
    niveis: ["apoiador", "mantenedor", "patrono"],
    kind: "stack",
  },
  {
    id: "claude-semanal",
    titulo: "Claude em Dia",
    descricao: "As novidades oficiais da semana para quem usa o Claude, com uma linha de como usar.",
    niveis: ["mantenedor", "patrono"],
    kind: "claude-semanal",
  },
  {
    id: "manual-de-bolso",
    titulo: "Manual de Bolso",
    descricao: "O guia do mês, com prompts, fluxos e modelos prontos.",
    niveis: ["mantenedor", "patrono"],
    kind: "guia",
  },
  {
    id: "voto-tema",
    titulo: "Voto do tema do mês",
    descricao: "Você escolhe o tema do próximo Manual de Bolso e da Hora Prática, num clique, quando a votação abre.",
    niveis: ["mantenedor", "patrono"],
  },
  {
    id: "hora-pratica",
    titulo: "Hora Prática",
    descricao: "A aula ao vivo do mês, com o convite e o link da sala.",
    niveis: ["patrono"],
    kind: "hora-pratica",
  },
  {
    id: "sala-nucleo",
    titulo: "Sala do Núcleo",
    descricao: "O grupo no WhatsApp para trocar experiências sobre IA com outros leitores (opcional).",
    niveis: ["patrono"],
  },
  {
    id: "caneca",
    titulo: "Caneca do Núcleo",
    descricao: `A caneca diar.ia.br, de presente quando você completa ${CANECA_MESES} meses de apoio no Núcleo.`,
    niveis: ["patrono"],
  },
  {
    id: "acesso-antecipado",
    titulo: "Acesso antecipado",
    descricao: "Projetos, funcionalidades e experimentos que ainda não foram lançados.",
    niveis: ["patrono"],
  },
  {
    id: "sugestao-temas",
    titulo: "Sugestão de temas",
    descricao: "Você sugere temas para a votação do mês.",
    niveis: ["patrono"],
  },
  {
    id: "nome-na-lista",
    titulo: "Nome na lista de quem apoia",
    descricao: "Seu nome na lista de quem apoia a diar.ia.br (opcional).",
    niveis: ["amigo", "apoiador", "mantenedor", "patrono"],
  },
  {
    id: "desconto-curso",
    titulo: "Desconto em cursos e aulas da diar.ia.br",
    descricao: "No valor do seu apoio mensal. Para usar, responda a qualquer e-mail da diar.ia.br pedindo o seu cupom.",
    niveis: ["amigo", "apoiador", "mantenedor", "patrono"],
  },
];

/** Os e-mails da central e os níveis que os recebem. A edição diária chega a
 *  todos os níveis (e só aparece com `PREF_DIARIA_ATIVA`, #15389); os demais
 *  seguem os bônus de `APOIADOR_BENEFICIOS`, de onde saem. */
export const APOIADOR_EMAIL_KIND_NIVEIS: Readonly<Record<ApoioEmailKind, readonly ApoioNivel[]>> = {
  retrospectiva: nivelDoBeneficio("retrospectiva"),
  stack: nivelDoBeneficio("stack"),
  "claude-semanal": nivelDoBeneficio("claude-semanal"),
  guia: nivelDoBeneficio("manual-de-bolso"),
  "hora-pratica": nivelDoBeneficio("hora-pratica"),
  diaria: APOIADOR_NIVEIS_ORDEM,
  // #17315: opt-in, para todos os níveis; a caixa só aparece com a chave ligada.
  semanal: APOIADOR_NIVEIS_ORDEM,
};

function nivelDoBeneficio(id: BeneficioId): readonly ApoioNivel[] {
  const b = APOIADOR_BENEFICIOS.find((x) => x.id === id);
  if (!b) throw new Error(`apoiador-beneficios: benefício desconhecido "${id}".`);
  return b.niveis;
}

/** Pure: o nível tem direito ao bônus? */
export function nivelTemBeneficio(nivel: ApoioNivel, b: Beneficio): boolean {
  return b.niveis.includes(nivel);
}

/** Pure: os bônus do nível, na ordem da tabela. */
export function beneficiosDoNivel(nivel: ApoioNivel): Beneficio[] {
  return APOIADOR_BENEFICIOS.filter((b) => nivelTemBeneficio(nivel, b));
}

export interface ProximoNivel {
  nivel: ApoioNivel;
  label: string;
  /** Só o que o próximo nível ACRESCENTA, nunca o que a pessoa já tem. */
  novos: Beneficio[];
}

/**
 * Pure: o próximo nível que acrescenta algo, com a diferença. `patrono` não tem
 * próximo (`null`). Pula nível que não acrescenta nada (hoje nenhum), para a
 * página nunca prometer um degrau vazio.
 */
export function proximoNivel(nivel: ApoioNivel): ProximoNivel | null {
  const atual = new Set(beneficiosDoNivel(nivel).map((b) => b.id));
  for (const candidato of APOIADOR_NIVEIS_ORDEM.slice(APOIADOR_NIVEIS_ORDEM.indexOf(nivel) + 1)) {
    const novos = beneficiosDoNivel(candidato).filter((b) => !atual.has(b.id));
    if (novos.length > 0) return { nivel: candidato, label: APOIADOR_NIVEL_LABEL[candidato], novos };
  }
  return null;
}

/** Pure: os e-mails da central que o nível pode ligar/desligar, na ordem de
 *  `kindsVisiveis` (já filtrada por `visibleApoioEmailKinds`). */
export function kindsDoNivel(nivel: ApoioNivel, kindsVisiveis: readonly ApoioEmailKind[]): ApoioEmailKind[] {
  return kindsVisiveis.filter((k) => APOIADOR_EMAIL_KIND_NIVEIS[k].includes(nivel));
}

/** Bônus cujo arquivo é a lista semanal lida do KV (#16298). */
export const BENEFICIO_SEMANAL: Readonly<Partial<Record<BeneficioId, SemanalProduto>>> = {
  stack: "atualiza-ai",
  "claude-semanal": "claude-em-dia",
};

/** Edições por produto, lidas do índice pelo Worker; ausente = sem lista. */
export type SemanaisIndice = Partial<Record<SemanalProduto, readonly SemanalEdicao[]>>;

export interface ArquivoLink {
  rotulo: string;
  url: string;
}

/** Acrescenta o token (que já vem seguro para URL: 32 hex) ao link do gate. */
function comToken(url: string, token: string): string {
  return `${url}?t=${encodeURIComponent(token)}`;
}

/** Pure: "Título do guia (dezembro de 2026)"; sem título, só o mês (#16286). */
export function manualDeBolsoRotulo(
  aamm: string,
  titulos: Readonly<Record<string, string>> = MANUAL_DE_BOLSO_TITULOS,
): string {
  const p = parseManualDeBolsoAamm(aamm);
  const quando = p ? `${MESES[p.mes - 1]} de ${p.ano}` : aamm;
  const titulo = titulos[aamm];
  return titulo ? `${titulo} (${quando})` : `Manual de Bolso de ${quando}`;
}

/**
 * Pure: os links do arquivo de cada bônus que tem página própria, já com o
 * token de CONTEÚDO do apoiador (#16024: só leitura, nunca o de escrita, porque
 * o link é encaminhável; o gate de `retrospectiva.diar.ia.br` aceita os dois).
 * O arquivo da Retrospectiva é a lista de mensais publicados
 * (`RETROSPECTIVAS_PUBLICADAS`, só as com trava de apoio); o do Manual de Bolso
 * é `MANUAL_DE_BOLSO_PUBLICADOS`; o dos semanais vem em `semanais` (#16298).
 */
export function arquivoDoBeneficio(id: BeneficioId, token: string, semanais: SemanaisIndice = {}): ArquivoLink[] {
  const semanal = BENEFICIO_SEMANAL[id];
  if (semanal) {
    return (semanais[semanal] ?? []).map((e) => ({
      rotulo: `${e.titulo} (${semanalDataBr(e.data)})`,
      url: comToken(semanalUrl(semanal, e.data), token),
    }));
  }
  if (id === "retrospectiva") {
    return RETROSPECTIVAS_PUBLICADAS.filter((p) => classifyRetrospectivaPath(p)?.gate === "apoio-mantenedor").flatMap((p) => {
      const rotulo = retrospectivaLabel(p);
      return rotulo ? [{ rotulo, url: comToken(retrospectivaUrl(p), token) }] : [];
    });
  }
  if (id === "manual-de-bolso") {
    return MANUAL_DE_BOLSO_PUBLICADOS.map((aamm) => ({
      rotulo: manualDeBolsoRotulo(aamm),
      url: comToken(manualDeBolsoUrl(aamm), token),
    }));
  }
  return [];
}
