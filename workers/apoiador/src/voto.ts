/**
 * workers/apoiador/src/voto.ts (#15950)
 *
 * Voto do tema do mês dentro da página do apoiador. Reusa a cédula e os votos da
 * votação que já existe (`tema:ballot:{ciclo}`, `tema:vote:{ciclo}:{email}`,
 * `tema:result:{ciclo}` no KV `POLL`, o mesmo namespace do Worker `artigos`) e a
 * lógica pura de `voto-tema-core.ts`: a página é só outra porta para a mesma
 * urna, então um voto dado aqui e um dado pelo link do e-mail (`voto_token`)
 * caem na mesma chave e o último vence.
 *
 * Quem pode votar é o eleitorado gravado na cédula (hash dos e-mails, fechado
 * na abertura): o token da página prova quem é a pessoa, `autorizarEleitor`
 * decide se ela é eleitora. Quem não é eleitora não vê a seção (nem que existe
 * votação), nunca um convite.
 *
 * GET nunca grava. O voto só é gravado no POST `/votar`.
 */
import {
  apurar,
  autorizarEleitor,
  ballotKey,
  formatPrazo,
  parseCicloVotacao,
  prazoEncerrado,
  resultKey,
  sobreporVotoProprio,
  voteKey,
  voteKeyPrefix,
  type BallotTema,
  type VotoListado,
  type VotoRegistrado,
} from "../../../scripts/lib/shared/voto-tema-core.ts";
import type { VotacaoPagina } from "./pagina.ts";

const BALLOT_PREFIX = "tema:ballot:";
/** Quantas cédulas recentes olhar. Só a mais nova ABERTA importa; com o ritmo de
 *  uma votação por mês, 3 cobrem folga de sobra sem varrer o histórico. */
const CEDULAS_RECENTES = 3;

async function readJson<T>(kv: KVNamespace, key: string): Promise<T | null> {
  const raw = await kv.get(key);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/** Os ciclos (`AAMM`) que têm cédula, do mais novo para o mais antigo. */
async function ciclosComCedula(kv: KVNamespace): Promise<string[]> {
  const ciclos: string[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({ prefix: BALLOT_PREFIX, cursor });
    for (const k of page.keys) {
      const ciclo = parseCicloVotacao(k.name.slice(BALLOT_PREFIX.length));
      if (ciclo) ciclos.push(ciclo);
    }
    if (page.list_complete || !("cursor" in page) || !page.cursor) break;
    cursor = page.cursor;
  }
  return ciclos.sort().reverse().slice(0, CEDULAS_RECENTES);
}

async function listVotos(kv: KVNamespace, ciclo: string): Promise<VotoListado[]> {
  const out: VotoListado[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await kv.list({ prefix: voteKeyPrefix(ciclo), cursor });
    for (const k of page.keys) {
      const parsed = await readJson<Partial<VotoRegistrado>>(kv, k.name);
      if (parsed && typeof parsed.opcao === "number" && typeof parsed.ts === "string") {
        out.push({ chave: k.name, voto: { opcao: parsed.opcao, ts: parsed.ts } });
      }
    }
    if (page.list_complete || !("cursor" in page) || !page.cursor) break;
    cursor = page.cursor;
  }
  return out;
}

/** A cédula está aberta para voto agora (sem resultado final e dentro do prazo)? */
async function cedulaAberta(kv: KVNamespace, ciclo: string, now: Date): Promise<BallotTema | null> {
  const ballot = await readJson<BallotTema>(kv, ballotKey(ciclo));
  if (!ballot || !Array.isArray(ballot.opcoes) || !Array.isArray(ballot.eleitores)) return null;
  if (await kv.get(resultKey(ciclo))) return null;
  if (prazoEncerrado(ballot, now)) return null;
  return ballot;
}

/** Monta a visão da página. Os votos entram na contagem parcial (`apurar`). */
function visao(
  ciclo: string,
  ballot: BallotTema,
  votos: readonly VotoRegistrado[],
  meuVoto: number | null,
): VotacaoPagina {
  const apuracao = apurar(ballot, votos);
  return {
    ciclo,
    titulo: ballot.titulo,
    prazoTexto: formatPrazo(ballot.prazo),
    total: apuracao.total,
    meuVoto,
    opcoes: ballot.opcoes.map((o) => ({
      n: o.n,
      titulo: o.titulo,
      descricao: o.descricao,
      votos: apuracao.opcoes.find((a) => a.n === o.n)?.votos ?? 0,
    })),
  };
}

/**
 * A votação de UM ciclo, para quem chega pelo botão do e-mail (#15950): só a
 * cédula e o eleitorado decidem, como no link antigo. `null` = não está aberta
 * ou a pessoa não é eleitora. Falha de leitura propaga.
 */
export async function lerVotacaoDoCiclo(
  kv: KVNamespace,
  email: string,
  cicloRaw: string,
  now: Date = new Date(),
): Promise<VotacaoPagina | null> {
  const ciclo = parseCicloVotacao(cicloRaw);
  const ballot = ciclo ? await cedulaAberta(kv, ciclo, now) : null;
  if (!ciclo || !ballot || !(await autorizarEleitor(email, ballot.eleitores))) return null;
  return visaoDaPessoa(kv, email, ciclo, ballot);
}

async function visaoDaPessoa(kv: KVNamespace, email: string, ciclo: string, ballot: BallotTema): Promise<VotacaoPagina> {
  const listados = await listVotos(kv, ciclo);
  const meu = await readJson<Partial<VotoRegistrado>>(kv, voteKey(ciclo, email));
  const meuVoto = meu && typeof meu.opcao === "number" ? meu.opcao : null;
  return visao(ciclo, ballot, listados.map((l) => l.voto), meuVoto);
}

/**
 * A votação aberta para ESTA pessoa, ou `null` (sem cédula aberta, ou pessoa
 * fora do eleitorado). Falha de leitura do KV propaga: o caller decide se a
 * página abre sem a seção (GET) ou recusa (POST).
 */
export async function lerVotacaoAberta(
  kv: KVNamespace,
  email: string,
  now: Date = new Date(),
): Promise<VotacaoPagina | null> {
  for (const ciclo of await ciclosComCedula(kv)) {
    const ballot = await cedulaAberta(kv, ciclo, now);
    if (!ballot) continue;
    if (!(await autorizarEleitor(email, ballot.eleitores))) return null;
    return visaoDaPessoa(kv, email, ciclo, ballot);
  }
  return null;
}

export type VotoResultado =
  | { ok: true; votacao: VotacaoPagina }
  | { ok: false; status: number; mensagem: string };

export const MSG_VOTO_ENCERRADO = "Esta votação já foi encerrada. Seu clique não foi registrado.";
export const MSG_VOTO_OPCAO = "Esta opção não existe nesta cédula. Recarregue a página e escolha de novo.";
export const MSG_VOTO_NAO_ELEITOR = "Seu apoio não inclui o voto do tema neste ciclo.";

/**
 * Grava o voto (último clique vence, mesma chave do voto pelo e-mail). Confere
 * tudo de novo no POST: ciclo existe, está aberto, opção válida e a pessoa é
 * eleitora. Devolve a visão já com o voto recém-gravado contado (o `list` do KV
 * é eventualmente consistente, #8825).
 */
export async function registrarVoto(
  kv: KVNamespace,
  email: string,
  cicloRaw: string,
  opcaoRaw: string,
  now: Date = new Date(),
): Promise<VotoResultado> {
  const ciclo = parseCicloVotacao(cicloRaw);
  if (!ciclo) return { ok: false, status: 400, mensagem: "Votação não encontrada. Recarregue a página." };
  const ballot = await cedulaAberta(kv, ciclo, now);
  if (!ballot) return { ok: false, status: 409, mensagem: MSG_VOTO_ENCERRADO };
  if (!(await autorizarEleitor(email, ballot.eleitores))) {
    return { ok: false, status: 403, mensagem: MSG_VOTO_NAO_ELEITOR };
  }
  const n = /^\d{1,4}$/.test(opcaoRaw) ? Number(opcaoRaw) : NaN;
  if (!ballot.opcoes.some((o) => o.n === n)) return { ok: false, status: 400, mensagem: MSG_VOTO_OPCAO };

  const voto: VotoRegistrado = { opcao: n, ts: now.toISOString() };
  const chave = voteKey(ciclo, email);
  await kv.put(chave, JSON.stringify(voto));
  // #16047: o voto já está na urna. Se a releitura para montar a visão lançar,
  // a resposta continua sendo "voto registrado", só com o voto próprio (sem a
  // parcial dos outros), e nunca o erro de quem não conseguiu gravar.
  let listados: Awaited<ReturnType<typeof listVotos>> = [];
  try {
    listados = await listVotos(kv, ciclo);
  } catch (e) {
    console.error(`[apoiador] voto gravado, mas a releitura falhou: ${e instanceof Error ? e.message : e}`);
  }
  const votos = sobreporVotoProprio(listados, chave, voto);
  return { ok: true, votacao: visao(ciclo, ballot, votos, n) };
}
