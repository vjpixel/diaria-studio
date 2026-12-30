/**
 * convite-aula.ts (#16509)
 *
 * Quem, entre os inscritos da aula (Kit dos cursos), recebe o convite para
 * assinar a diar.ia.br. Só leitura: nada aqui escreve em Kit ou Brevo.
 *
 * Armadilha: lista incompleta convida quem já assina. Toda fonte que falha,
 * vem vazia ou não fecha a contagem LANÇA, e nenhuma lista sai.
 */

import { existsSync, readFileSync } from "node:fs";

import {
  isSubscribersSnapshotUsable,
  latestSnapshotDate,
  readBackupManifest,
  readSnapshotSubscribers,
  subscribersJsonlPath,
} from "./beehiiv-backup-snapshots.ts";
import { canonicalizeGmail } from "./canonicalize-gmail.ts";
import { matchFixtureEmail } from "./kit-fixture-patterns.ts";
import { buildEventoEmailCampaign, EVENTO_EMAIL_UTM_MEDIUM, EVENTO_EMAIL_UTM_SOURCE } from "./shared/utm-registry.ts";
import { TURMA_SEM_CAMPO } from "./kit-cursos-utm.ts";

export interface PessoaKit {
  email_address: string;
  state: string;
}

/** Subconjunto de um item de `GET /v3/contacts` da Brevo. */
export interface ContatoBrevo {
  id: number;
  email?: string;
  emailBlacklisted: boolean;
  listIds: number[];
  /** Listas das quais a pessoa saiu (opcional no contrato). */
  listUnsubscribed?: number[] | null;
}

export interface Fontes {
  /** Inscritos da turma no form da aula. */
  inscritos: { email: string; estado: string; nome: string | null }[];
  /** Conta Kit dos cursos inteira (`status=all`). */
  kitCursos: PessoaKit[];
  /** Conta Kit da diária inteira (`status=all`). */
  kitDiaria: PessoaKit[];
  /** Conta Brevo da diária inteira. */
  brevo: ContatoBrevo[];
  /** `GET /v3/smtp/blockedContacts` da mesma conta. */
  brevoBloqueados: { email: string }[];
  /** Listas Brevo por onde a edição sai (`brevo_diaria.list_id` e a de terça). */
  listasDiaria: number[];
  equipe: string[];
  esquecido: (email: string) => boolean;
  /** Registro de pedidos de exclusão: se o arquivo existe e quantos carregou. */
  lgpd: { ledger_existe: boolean; pedidos_carregados: number };
  /** Último snapshot de `data/beehiiv-backup/`. */
  beehiiv: { data: string; assinantes: { email: string; status: string }[] };
  /** `false`: o Kit não devolveu `total_count` e só o piso foi conferido. */
  kitDiariaTotalConferido: boolean;
}

/** Ordem = precedência: cada pessoa conta num motivo só. */
export const MOTIVOS = [
  "equipe-ou-teste",
  "pediu-exclusao-lgpd",
  "saiu-cursos",
  "cursos-nao-ativo",
  "assina-kit",
  "saiu-beehiiv",
  "saiu-kit",
  "saiu-brevo",
  "le-pela-brevo",
  "duplicado",
] as const;
export type Motivo = (typeof MOTIVOS)[number];

export interface Convidado {
  email: string;
  nome: string | null;
}

/** `ja-convidado` só existe quando há lista de onda anterior (#17288). */
export type Excluidos = Record<Motivo, number> & { "ja-convidado"?: number };

export interface Resultado {
  inscritos: number;
  convidados: Convidado[];
  excluidos: Excluidos;
  checagens: Pick<Fontes, "lgpd" | "kitDiariaTotalConferido"> & { beehiiv_snapshot: string };
}

const ESTADOS_KIT = new Set(["active", "inactive", "bounced", "complained", "cancelled"]);
/**
 * Piso de ativos no Kit da diária (1206 no snapshot de 24/12/2026): abaixo
 * disso a leitura é tratada como parcial.
 */
export const PISO_ATIVOS_KIT_DIARIA = 1000;
/** `invalid` é e-mail devolvido; `pending` nunca chegou a assinar. */
const BEEHIIV_SAIU = new Set(["inactive", "invalid"]);

const SAIU = new Set(["cancelled", "bounced", "complained"]);
const DOMINIOS_EQUIPE = ["diar.ia.br", "memelab.com.br"];

/** Maiúsculas, pontos do Gmail e `+tag` (em qualquer domínio) não contam. @pure */
export function chaveEmail(email: string): string {
  const c = canonicalizeGmail(email);
  const at = c.lastIndexOf("@");
  return at < 0 ? c : `${c.slice(0, at).replace(/\+.*$/, "")}${c.slice(at)}`;
}

function ehEquipeOuTeste(email: string, equipe: Set<string>): boolean {
  const dominio = email.trim().toLowerCase().split("@").pop() ?? "";
  return (
    equipe.has(chaveEmail(email)) ||
    DOMINIOS_EQUIPE.some((d) => dominio === d || dominio.endsWith(`.${d}`)) ||
    matchFixtureEmail(email) !== null
  );
}

const chaves = (emails: string[]): Set<string> => new Set(emails.map(chaveEmail));

function exigir(cond: boolean, msg: string): void {
  if (!cond) throw new Error(`${msg}; nenhuma lista gerada`);
}

/**
 * Aplica as exclusões e devolve os convidados numa lista só.
 *
 * @pure
 */
export function montarConvite(f: Fontes): Resultado {
  exigir(f.inscritos.length > 0, "nenhum inscrito na turma");
  exigir(
    f.kitDiaria.every((p) => ESTADOS_KIT.has(p.state)),
    "Kit da diária devolveu um state desconhecido",
  );
  const ativos = f.kitDiaria.filter((p) => p.state === "active").length;
  exigir(ativos >= PISO_ATIVOS_KIT_DIARIA, `Kit da diária com ${ativos} ativos, abaixo do piso de ${PISO_ATIVOS_KIT_DIARIA}`);
  exigir(f.beehiiv.assinantes.length > 0, "snapshot da Beehiiv vazio");
  exigir(f.brevo.length > 0, "Brevo da diária devolveu zero contatos");
  const contaCursos = chaves(f.kitCursos.map((p) => p.email_address));
  exigir(
    f.inscritos.every((i) => contaCursos.has(chaveEmail(i.email))),
    "a conta Kit dos cursos veio sem parte dos inscritos do form (leitura parcial)",
  );

  const kit = (lista: PessoaKit[], estado: (s: string) => boolean): Set<string> =>
    chaves(lista.filter((p) => estado(p.state)).map((p) => p.email_address));
  const saiuCursos = kit(f.kitCursos, (s) => SAIU.has(s));
  const assinaKit = kit(f.kitDiaria, (s) => s === "active");
  const saiuBeehiiv = chaves(f.beehiiv.assinantes.filter((s) => BEEHIIV_SAIU.has(s.status)).map((s) => s.email));
  const saiuKit = kit(f.kitDiaria, (s) => SAIU.has(s));
  const daDiaria = (ids: number[] | null | undefined): boolean => (ids ?? []).some((l) => f.listasDiaria.includes(l));
  const comEmail = f.brevo.filter((c): c is ContatoBrevo & { email: string } => !!c.email);
  const saiuBrevo = chaves([
    ...comEmail.filter((c) => c.emailBlacklisted || daDiaria(c.listUnsubscribed)).map((c) => c.email),
    ...f.brevoBloqueados.map((b) => b.email),
  ]);
  const leBrevo = chaves(comEmail.filter((c) => daDiaria(c.listIds)).map((c) => c.email));
  const equipe = chaves(f.equipe);

  const excluidos = Object.fromEntries(MOTIVOS.map((m) => [m, 0])) as Record<Motivo, number>;
  const vistos = new Set<string>();
  const convidados: Convidado[] = [];
  for (const i of f.inscritos) {
    const k = chaveEmail(i.email);
    const motivo: Motivo | null = ehEquipeOuTeste(i.email, equipe)
      ? "equipe-ou-teste"
      : f.esquecido(i.email)
        ? "pediu-exclusao-lgpd"
        : saiuCursos.has(k) || SAIU.has(i.estado)
          ? "saiu-cursos"
          : i.estado !== "active"
            ? "cursos-nao-ativo"
            : assinaKit.has(k)
              ? "assina-kit"
              : saiuBeehiiv.has(k)
                ? "saiu-beehiiv"
                : saiuKit.has(k)
                  ? "saiu-kit"
                  : saiuBrevo.has(k)
                    ? "saiu-brevo"
                    : leBrevo.has(k)
                      ? "le-pela-brevo"
                      : vistos.has(k)
                        ? "duplicado"
                        : null;
    if (motivo) {
      excluidos[motivo]++;
      continue;
    }
    vistos.add(k);
    convidados.push({ email: i.email, nome: i.nome });
  }
  return {
    inscritos: f.inscritos.length,
    convidados,
    excluidos,
    checagens: { lgpd: f.lgpd, kitDiariaTotalConferido: f.kitDiariaTotalConferido, beehiiv_snapshot: f.beehiiv.data },
  };
}

/**
 * E-mails da lista que `list-convite-aula.ts --out` gravou numa onda anterior.
 * Arquivo ausente, vazio ou fora do formato lança: nunca vale como "ninguém
 * para excluir". A mensagem não repete o conteúdo (dado pessoal).
 */
export function lerOndaAnterior(caminho: string): string[] {
  let lista: { convidados?: unknown } | null;
  try {
    lista = JSON.parse(readFileSync(caminho, "utf8"));
  } catch (e) {
    // A mensagem do JSON.parse cita trechos do arquivo: só o código do fs sai.
    const codigo = (e as NodeJS.ErrnoException).code ?? "JSON inválido";
    throw new Error(`lista da onda anterior ilegível (${codigo}): ${caminho}; nenhuma lista gerada`);
  }
  const convidados = lista?.convidados;
  exigir(Array.isArray(convidados) && convidados.length > 0, `lista da onda anterior sem convidados: ${caminho}`);
  return (convidados as Partial<Convidado>[]).map((c) => {
    exigir(typeof c?.email === "string" && c.email.includes("@"), `lista da onda anterior com convidado sem e-mail: ${caminho}`);
    return c!.email!;
  });
}

/** Tira dos convidados quem já está numa onda anterior. @pure */
export function excluirJaConvidados(r: Resultado, emails: string[]): Resultado {
  const ja = chaves(emails);
  const convidados = r.convidados.filter((c) => !ja.has(chaveEmail(c.email)));
  return { ...r, convidados, excluidos: { ...r.excluidos, "ja-convidado": r.convidados.length - convidados.length } };
}

/** `sem-campo` é a aula de 17/12; a onda seguinte usa a data da turma. @pure */
export function slugTurma(turma: string): string {
  return turma === TURMA_SEM_CAMPO ? "1712" : `${turma.slice(8, 10)}${turma.slice(5, 7)}`;
}

/**
 * Link de assinatura do convite. `utm_source=evento-email` porque o apex
 * descarta fonte fora da allowlist. O sufixo `-a` de `utm_campaign` é o do
 * link aprovado pelo editor (#16509): não remover.
 *
 * @pure
 */
export function linkAssinatura(turma: string, ano = "2027"): string {
  const url = new URL("https://diar.ia.br/");
  url.searchParams.set("utm_source", EVENTO_EMAIL_UTM_SOURCE);
  url.searchParams.set("utm_medium", EVENTO_EMAIL_UTM_MEDIUM);
  url.searchParams.set(
    "utm_campaign",
    buildEventoEmailCampaign(ano, `delegueclaude-${slugTurma(turma)}-a`),
  );
  return url.toString();
}

const PROVEDOR_MICROSOFT = /@(hotmail|outlook|live|msn)\./i;

/** Contagens sem dado pessoal, para a tela. @pure */
export function resumo(r: Resultado): {
  inscritos: number;
  convidados: number;
  excluidos: Excluidos;
  checagens: Resultado["checagens"];
  hotmail_outlook: number;
} {
  return {
    inscritos: r.inscritos,
    convidados: r.convidados.length,
    excluidos: r.excluidos,
    checagens: r.checagens,
    hotmail_outlook: r.convidados.filter((c) => PROVEDOR_MICROSOFT.test(c.email)).length,
  };
}

/**
 * Pagina `GET /v3/contacts` e confere o total: menos ids únicos que o `count`
 * da API é leitura parcial.
 */
export async function lerContatosBrevo(
  get: (path: string) => Promise<{ status: number; body: unknown }>,
  limit = 1000,
): Promise<ContatoBrevo[]> {
  const porId = new Map<number, ContatoBrevo>();
  let total = 0;
  for (let offset = 0; ; offset += limit) {
    const { status, body } = await get(`/contacts?limit=${limit}&offset=${offset}`);
    const pagina = body as { contacts?: ContatoBrevo[]; count?: number } | null;
    exigir(
      status === 200 && Array.isArray(pagina?.contacts) && typeof pagina?.count === "number",
      `GET /v3/contacts inválido (HTTP ${status}, offset ${offset})`,
    );
    for (const c of pagina!.contacts!) {
      exigir(
        typeof c.id === "number" && typeof c.emailBlacklisted === "boolean" && Array.isArray(c.listIds),
        "contato Brevo sem id, emailBlacklisted ou listIds",
      );
      porId.set(c.id, c);
    }
    total = Math.max(total, pagina!.count!);
    if (pagina!.contacts!.length < limit) break;
  }
  exigir(porId.size >= total, `Brevo truncada: ${porId.size} de ${total} contatos`);
  return [...porId.values()];
}

/**
 * Lê o snapshot mais recente de `data/beehiiv-backup/`. Snapshot ausente,
 * vazio, com linha ilegível ou menor que o `count` do manifest lança.
 */
export function lerSnapshotBeehiiv(root: string): Fontes["beehiiv"] {
  const data = latestSnapshotDate(root);
  exigir(data !== null, "nenhum snapshot em data/beehiiv-backup/");
  const uso = isSubscribersSnapshotUsable(root, data!);
  exigir(uso.usable, `snapshot da Beehiiv ${data} inutilizável (${uso.reason})`);
  const caminho = subscribersJsonlPath(root, data!);
  const linhas = existsSync(caminho) ? readFileSync(caminho, "utf8").split("\n").filter((l) => l.trim()).length : 0;
  const assinantes = readSnapshotSubscribers(root, data!);
  const esperado = readBackupManifest(root, data!)?.endpoints?.find((e) => e.key === "subscribers")?.count ?? 0;
  exigir(
    assinantes.length === linhas && linhas >= esperado && assinantes.every((s) => typeof s.status === "string"),
    `snapshot da Beehiiv ${data} parcial`,
  );
  return { data: data!, assinantes };
}

/** Página de `GET /v4/subscribers?status=all`. */
export interface PaginaKit {
  subscribers?: PessoaKit[];
  pagination?: { has_next_page?: boolean; end_cursor?: string | null; total_count?: number };
  total_count?: number;
}

/**
 * Pagina a conta inteira pedindo `include_total_count` na 1ª página. A doc do
 * Kit não mostra onde o total vem na resposta: quando vem, tem de fechar;
 * quando não vem, `totalConferido` é `false` e resta o piso de ativos.
 */
export async function lerKitDiaria(
  get: (path: string) => Promise<PaginaKit | undefined>,
): Promise<{ pessoas: PessoaKit[]; totalConferido: boolean }> {
  const pessoas: PessoaKit[] = [];
  let after: string | undefined;
  let total: number | undefined;
  for (;;) {
    const extra = after ? `&after=${encodeURIComponent(after)}` : "&include_total_count=true";
    const pagina = await get(`/subscribers?status=all&per_page=500${extra}`);
    exigir(Array.isArray(pagina?.subscribers) && !!pagina?.pagination, "resposta inválida do Kit da diária");
    pessoas.push(...pagina!.subscribers!);
    if (!after) total = pagina!.total_count ?? pagina!.pagination!.total_count;
    if (!pagina!.pagination!.has_next_page) break;
    after = pagina!.pagination!.end_cursor ?? undefined;
    exigir(!!after, "Kit da diária truncado (has_next_page sem end_cursor)");
  }
  exigir(total === undefined || pessoas.length >= total, `Kit da diária truncado: ${pessoas.length} de ${total}`);
  return { pessoas, totalConferido: total !== undefined };
}
