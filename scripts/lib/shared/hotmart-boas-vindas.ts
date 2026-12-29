/**
 * scripts/lib/shared/hotmart-boas-vindas.ts (vjpixel/fluxo-criativo#46)
 *
 * E-mail de boas-vindas automático para quem compra a turma ao vivo
 * "Delegue ao Claude sem programar" (produto 9237893 da Hotmart).
 *
 * Gatilho: o webhook de compra aprovada (`PURCHASE_APPROVED`) que o Worker
 * `site` já recebe em `POST /webhooks/hotmart` e grava em `hotmart-vendas.ts`.
 * Depois que a venda é gravada, `enviarBoasVindas` manda o e-mail pela API
 * transacional da Brevo (`POST /v3/smtp/email`), com o remetente
 * pixel@diar.ia.br (domínio autenticado na Brevo, o que o DMARC p=reject da
 * raiz exige).
 *
 * Regras:
 * - Só compra aprovada do produto 9237893 com `purchase.status` APPROVED.
 *   Cancelamento, reembolso e chargeback nunca disparam boas-vindas.
 * - Um e-mail por transação: a chave `hotmart:boas-vindas:{transacao}` no KV
 *   `CURSOS_SUBSCRIBERS` marca o envio, e o reenvio do webhook pela Hotmart
 *   encontra a chave e não manda de novo. A chave é gravada depois do envio:
 *   se a Brevo falhar de forma transitória, o worker responde 5xx, a Hotmart
 *   reenvia e o e-mail sai na nova tentativa.
 * - Reserva (#16048): antes do POST grava `hotmart:boas-vindas-enviando:{t}`
 *   (TTL 60s) e relê para conferir o próprio token; um reenvio que chega com o
 *   1º envio em curso recebe `em_andamento` (o worker responde 502 e a Hotmart
 *   tenta de novo, já com a marca gravada). O KV é eventualmente consistente e
 *   sem compare-and-set: a reserva reduz a janela de duplicado, não a elimina.
 * - O fetch da Brevo tem timeout (`BREVO_TIMEOUT_MS`). Falha de rede/timeout
 *   mantém a reserva (a Brevo pode ter aceitado); 5xx/402/408/429 a soltam.
 * - 4xx permanente da Brevo (destinatário recusado, key inválida; critério em
 *   `ehFalhaPermanente`) não vira retry: `falha_permanente`, o worker responde 200. `nao_configurado`,
 *   `sem_email` e `falha_permanente` gravam `hotmart:boas-vindas-pendente:{t}`
 *   (só motivo e data, sem dado pessoal) para o reenvio manual.
 * - 1ª onda: compra aprovada até 21/12/2026, às 23h59 de Brasília, leva o
 *   texto com os bônus dela.
 * - 2ª onda (vjpixel/fluxo-criativo#87): compra de 29/12/2026 a 16/01/2027, às
 *   23h59, leva a ficha e, enquanto `SESSAO_1H_DISPONIVEL` for `true`, a sessão
 *   individual de 1 hora (10 primeiras compras; o editor desliga à mão). Fora
 *   dos dois períodos, o texto sai sem bônus.
 * - Conversa individual: entra no texto da 1ª onda até o editor desligar à
 *   mão, com a variável `BOAS_VINDAS_SEM_CONVERSA=1` no Worker (decisão do
 *   usuário em 17/12/2026: ele mesmo desliga quando as 20 vagas acabarem).
 *
 * Mais de um produto (vjpixel/fluxo-criativo#59): cada produto tem texto e tag
 * próprios em `PRODUTOS`. Produto fora da lista não recebe e-mail. Onda e
 * conversa individual só existem na turma; nos outros, onda é `null`.
 *
 * Nada pessoal é gravado: a marca leva só onda, conversa e data. O e-mail do
 * comprador sai do payload direto para a Brevo e não vai para log nem KV.
 */

import type { VendaKvReader } from "./hotmart-vendas.ts";

export const TURMA_PRODUTO_ID = 9237893;
/** Aula em vídeo "Conteúdo Autêntico com IA" (perpétuo). */
export const CONTEUDO_AUTENTICO_PRODUTO_ID = 8596324;
export const BOAS_VINDAS_KV_PREFIX = "hotmart:boas-vindas:";
export const BOAS_VINDAS_TTL_SECONDS = 400 * 24 * 60 * 60;
/** Reserva "enviando" (#16048): gravada antes do POST na Brevo. */
export const BOAS_VINDAS_RESERVA_PREFIX = "hotmart:boas-vindas-enviando:";
/** Mínimo que o KV aceita em `expirationTtl`. */
export const BOAS_VINDAS_RESERVA_TTL_SECONDS = 60;
/** Transação cujo e-mail não saiu e não vai sair sozinho (#16048), para reenvio manual. */
export const BOAS_VINDAS_PENDENTE_PREFIX = "hotmart:boas-vindas-pendente:";
/** Teto da chamada à Brevo; a Hotmart não espera mais que isso pela resposta. */
export const BREVO_TIMEOUT_MS = 8000;
/** Teto da consulta de créditos, que roda antes do envio. */
export const BREVO_CONTA_TIMEOUT_MS = 2000;
/** 21/12/2026 às 23h59min59s em Brasília (UTC-3). */
export const FIM_BONUS_MS = Date.UTC(2026, 11, 22, 2, 59, 59, 999);
/** Bônus da 2ª onda: de 29/12/2026, 0h, a 16/01/2027, 23h59min59s, em Brasília. */
export const INICIO_BONUS_2A_ONDA_MS = Date.UTC(2026, 11, 29, 3);
export const FIM_BONUS_2A_ONDA_MS = Date.UTC(2027, 0, 17, 2, 59, 59, 999);
/** `false` depois da 10ª compra da 2ª onda, junto com a constante de mesmo nome
 *  em `workers/site/public/produto/delegueclaude/script.js`. */
export const SESSAO_1H_DISPONIVEL: boolean = true;
export const GRUPO_TURMA_URL = "https://chat.whatsapp.com/JtvTzBm6u9d2OktYWVyJwS";
export const REMETENTE_PADRAO = { email: "pixel@diar.ia.br", name: "Pixel" };

export interface BoasVindasEnv {
  CURSOS_SUBSCRIBERS?: KVNamespace;
  /** Chave da API da Brevo com permissão de e-mail transacional. */
  BREVO_API_KEY?: string;
  /** Opcional: troca o remetente padrão (pixel@diar.ia.br). */
  BOAS_VINDAS_SENDER_EMAIL?: string;
  /** "1" tira a conversa individual do texto da 1ª onda (vagas esgotadas). */
  BOAS_VINDAS_SEM_CONVERSA?: string;
}

export interface Comprador {
  email: string;
  primeiroNome: string | null;
}

export interface Marca {
  /** `null` fora da turma. */
  onda: 1 | 2 | null;
  conversa: boolean;
  enviado_em: string;
}

export type ResultadoBoasVindas =
  | { status: "fora_do_escopo" }
  | { status: "sem_email" }
  | { status: "ja_enviado" }
  | { status: "nao_configurado" }
  | { status: "em_andamento" }
  | { status: "falha_permanente"; motivo: string }
  | { status: "enviado"; onda: 1 | 2 | null; conversa: boolean }
  | { status: "erro"; motivo: string };

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

const EMAIL_RE = /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/;

/** Id do produto numa compra aprovada (status APPROVED); `null` em qualquer outro evento. */
export function produtoDaCompraAprovada(payload: unknown): number | null {
  const root = obj(payload);
  if (!root || root.event !== "PURCHASE_APPROVED") return null;
  const data = obj(root.data);
  const status = obj(data?.purchase)?.status;
  if (status !== undefined && status !== "APPROVED") return null;
  const id = Number(obj(data?.product)?.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Payload de compra aprovada da turma, com status APPROVED. */
export function ehCompraDaTurma(payload: unknown): boolean {
  return produtoDaCompraAprovada(payload) === TURMA_PRODUTO_ID;
}

export function lerComprador(payload: unknown): Comprador | null {
  const buyer = obj(obj(obj(payload)?.data)?.buyer);
  const email = typeof buyer?.email === "string" ? buyer.email.trim() : "";
  if (!EMAIL_RE.test(email) || email.length > 254) return null;
  const nomeBruto = typeof buyer?.first_name === "string" && buyer.first_name.trim()
    ? buyer.first_name
    : typeof buyer?.name === "string" ? buyer.name : "";
  const primeiro = nomeBruto.trim().split(/\s+/)[0] ?? "";
  const limpo = primeiro.replace(/[^\p{L}'-]/gu, "").slice(0, 40);
  const primeiroNome = limpo ? limpo.charAt(0).toUpperCase() + limpo.slice(1).toLowerCase() : null;
  return { email, primeiroNome };
}

/** Hora da aprovação (ms), com a data do evento e a do recebimento de reserva. */
export function horaDaCompra(payload: unknown, recebidoMs: number): number {
  const root = obj(payload);
  const candidatos = [obj(obj(root?.data)?.purchase)?.approved_date, root?.creation_date];
  for (const c of candidatos) {
    const n = typeof c === "string" ? Number(c) : c;
    if (typeof n === "number" && Number.isFinite(n) && n > 1_500_000_000_000) return n;
  }
  return recebidoMs;
}

export function ondaDaCompra(ms: number): 1 | 2 {
  return ms <= FIM_BONUS_MS ? 1 : 2;
}

export type Bonus2aOnda = "nenhum" | "ficha" | "ficha_e_sessao";

export function bonus2aOnda(ms: number, sessaoDisponivel = SESSAO_1H_DISPONIVEL): Bonus2aOnda {
  if (ms < INICIO_BONUS_2A_ONDA_MS || ms > FIM_BONUS_2A_ONDA_MS) return "nenhum";
  return sessaoDisponivel ? "ficha_e_sessao" : "ficha";
}

function escapar(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

export interface Mensagem {
  assunto: string;
  texto: string;
  html: string;
}

/** Ficha de planejamento (Google Forms, vjpixel/fluxo-criativo#54). */
export const FICHA_PLANEJAMENTO_URL = "https://forms.gle/fxYznqP5EpU42Ffe8";
/** Página de agendamento da conversa individual de 30 minutos (Google Agenda,
 *  domingo a quinta, 14h às 18h, de 21/12 a 13/01). Vazia: o e-mail
 *  diz que o link para marcar chega em breve. */
export const AGENDA_CONVERSA_URL = "https://calendar.google.com/calendar/appointments/schedules/AcZssZ18aVJ_spGgU1FjFE9_iNzX-CnhkHX8IIHnaU1gYAmSOyCVmvMOz8UzsAYfeqiaUWcp-qTZ6WRY";

const LINKS = [GRUPO_TURMA_URL, FICHA_PLANEJAMENTO_URL, AGENDA_CONVERSA_URL].filter(Boolean);

/**
 * Monta o e-mail. Parágrafos em texto simples; o HTML é o mesmo texto, com os
 * links clicáveis.
 */
export function montarMensagem(primeiroNome: string | null, onda: 1 | 2, conversa: boolean, bonus2: Bonus2aOnda = "nenhum"): Mensagem {
  const saudacao = primeiroNome ? `Oi, ${primeiroNome}!` : "Oi!";
  const paragrafos: string[] = [
    saudacao,
    "Que bom ter você na turma do Delegue ao Claude sem programar. Sua compra foi aprovada e sua vaga está garantida.",
    "Os encontros são ao vivo, em 4 noites seguidas: de segunda, 18/01, a quinta, 21/01, das 19h às 21h (horário de Brasília). Todos ficam gravados na área de membros da Hotmart.",
    "Depois dos encontros, você também recebe o Guia do Curso em PDF, com o método e o passo a passo das 4 noites, e as skills usadas nas demonstrações, prontas para adaptar ao seu projeto.",
    "O acesso à área de membros chega num e-mail separado, enviado pela própria Hotmart. Se não encontrar, procure na caixa de spam ou de promoções. Lá já está disponível o bônus para todos: o guia \"As 6 partes de um bom prompt\", em PDF.",
    `Entre agora no grupo da turma no WhatsApp. É por lá que chegam os avisos e o link dos encontros: ${GRUPO_TURMA_URL}`,
    "Antes de 18/01, faça duas coisas: crie a sua conta no Claude (claude.ai) e planeje o projeto do seu trabalho que você quer delegar. É com ele que você vai trabalhar nas 4 noites.",
  ];
  if (onda === 1) {
    const bonus = [
      "Como você comprou até 21/12, também ganhou os bônus da 1ª onda:",
      "- a Ficha de Planejamento, com as perguntas que ajudam você a escolher e planejar o seu projeto antes do primeiro encontro;",
    ];
    if (conversa) {
      bonus.push("- uma conversa individual de 30 minutos comigo, entre 21/12 e 13/01, para ajustar o planejamento do seu projeto;");
    }
    bonus.push("- uma sessão individual de 30 minutos para tirar dúvidas depois do curso, entre 24/01 e 04/02. Perto da data, eu aviso como marcar.");
    paragrafos.push(bonus.join("\n"));
    if (conversa) {
      paragrafos.push(
        AGENDA_CONVERSA_URL
          ? `Para marcar a sua conversa, escolha um horário aqui: ${AGENDA_CONVERSA_URL}`
          : "O link para marcar a sua conversa chega por e-mail em breve.",
      );
      paragrafos.push(`Antes da conversa, preencha a Ficha de Planejamento: ${FICHA_PLANEJAMENTO_URL}\nAssim a gente usa os 30 minutos para ajustar o seu projeto.`);
    } else {
      paragrafos.push(`Preencha a Ficha de Planejamento antes do primeiro encontro: ${FICHA_PLANEJAMENTO_URL}`);
    }
  }
  if (onda === 2 && bonus2 !== "nenhum") {
    const ficha = "a Ficha de Planejamento, com as perguntas que ajudam você a escolher e planejar o seu projeto antes do primeiro encontro";
    paragrafos.push(bonus2 === "ficha_e_sessao"
      ? [
          "Como você comprou até 16/01, também ganhou os bônus:",
          `- ${ficha};`,
          "- uma sessão individual de 1 hora para tirar dúvidas depois do curso, entre 24/01 e 04/02. Perto da data, eu aviso como marcar.",
        ].join("\n")
      : `Como você comprou até 16/01, também ganhou ${ficha}.`);
    paragrafos.push(`Preencha a Ficha de Planejamento antes do primeiro encontro: ${FICHA_PLANEJAMENTO_URL}`);
  }
  paragrafos.push("Qualquer dúvida, é só responder este e-mail ou escrever para pixel@diar.ia.br.");
  paragrafos.push("Até 18/01,\nPixel");

  return finalizar("Você está na turma do Delegue ao Claude", paragrafos, LINKS);
}

/** Texto e HTML a partir dos mesmos parágrafos, com os links clicáveis. */
function finalizar(assunto: string, paragrafos: string[], links: string[]): Mensagem {
  const texto = paragrafos.join("\n\n");
  const html = `<!doctype html><html lang="pt-BR"><body style="font-family:system-ui,-apple-system,'Segoe UI',sans-serif;font-size:16px;line-height:1.55;color:#171411">${paragrafos
    .map((p) => `<p>${links.reduce((h, url) => h.replace(url, `<a href="${url}">${url}</a>`), escapar(p)).replace(/\n/g, "<br>")}</p>`)
    .join("")}</body></html>`;
  return { assunto, texto, html };
}

const CHATGPT_DOWNLOAD_URL = "https://openai.com/chatgpt/download";

/** E-mail da aula em vídeo "Conteúdo Autêntico com IA" (vjpixel/fluxo-criativo#59). */
export function montarMensagemConteudoAutentico(primeiroNome: string | null): Mensagem {
  return finalizar("Seu acesso ao Conteúdo Autêntico com IA", [
    primeiroNome ? `Oi, ${primeiroNome}!` : "Oi!",
    "Que bom ter você aqui. Na aula Conteúdo Autêntico com IA, você monta no seu computador um assistente que aprende a sua identidade e cria posts com ela.",
    "O acesso à área de membros chega num e-mail separado, enviado pela própria Hotmart. Se não encontrar, procure na caixa de spam ou de promoções.",
    [
      "Lá você encontra:",
      "- a aula em vídeo, com um vídeo para cada etapa, mais a introdução e o fechamento;",
      "- o Caderno da aula, em PDF, com os prompts de cada etapa e o que fazer se travar;",
      "- o Modelo de Calibragem de Voz, com 40 perguntas para escrever a sua identidade;",
      "- o Manual do assistente, com as instruções completas dele;",
      "- o Checklist de Afinação, para conferir cada post;",
      "- os bônus \"As 6 partes de um bom prompt\" e o Guia de publicação automática (este pede plano pago do ChatGPT).",
    ].join("\n"),
    [
      "Antes de dar o play, separe 15 minutos para isto:",
      "1. Use um computador com Windows ou Mac. No celular não dá para montar o assistente.",
      `2. Instale o aplicativo do ChatGPT no computador e entre com a sua conta: ${CHATGPT_DOWNLOAD_URL}`,
      "A conta gratuita basta para montar o assistente, mas tem limite de uso.",
      "3. Separe de 3 a 5 posts que representam bem a sua identidade, ou a da marca com que você trabalha.",
      "4. Escolha um tema sobre o qual você gostaria de publicar. É com ele que você testa o assistente.",
    ].join("\n"),
    "Assista com o ChatGPT aberto ao lado e pause no fim de cada etapa para fazer a sua parte. Nas primeiras rodadas, confira os posts com o Checklist de Afinação e transforme cada ajuste em regra.",
    "Se travar em alguma etapa, responda este e-mail ou escreva para pixel@diar.ia.br, com um print da tela.",
    "Bom trabalho,\nPixel",
  ], [CHATGPT_DOWNLOAD_URL]);
}

interface ProdutoBoasVindas {
  /** Tag na Brevo, para conferir a entrega por produto. */
  tag: string;
  montar(primeiroNome: string | null, compraMs: number, env: BoasVindasEnv): { msg: Mensagem; onda: 1 | 2 | null; conversa: boolean };
}

const PRODUTOS = new Map<number, ProdutoBoasVindas>([
  [TURMA_PRODUTO_ID, {
    tag: "boas-vindas-turma-delegue",
    montar(nome, compraMs, env) {
      const onda = ondaDaCompra(compraMs);
      const conversa = onda === 1 && env.BOAS_VINDAS_SEM_CONVERSA !== "1";
      return { msg: montarMensagem(nome, onda, conversa, bonus2aOnda(compraMs)), onda, conversa };
    },
  }],
  [CONTEUDO_AUTENTICO_PRODUTO_ID, {
    tag: "boas-vindas-conteudo-autentico",
    montar: (nome) => ({ msg: montarMensagemConteudoAutentico(nome), onda: null, conversa: false }),
  }],
]);

export function marcaKey(transacao: string): string {
  return `${BOAS_VINDAS_KV_PREFIX}${transacao}`;
}

export function reservaKey(transacao: string): string {
  return `${BOAS_VINDAS_RESERVA_PREFIX}${transacao}`;
}

export function pendenteKey(transacao: string): string {
  return `${BOAS_VINDAS_PENDENTE_PREFIX}${transacao}`;
}

/** `GET` autenticado com `HOTMART_VENDAS_TOKEN`: compras sem o e-mail (vjpixel/fluxo-criativo#67). */
export const BOAS_VINDAS_PENDENTES_PATH = "/hotmart/boas-vindas-pendentes";

export interface Pendencia {
  transacao: string;
  motivo: string;
  registrado_em: string;
}

export function parsePendencia(transacao: unknown, registro: unknown): Pendencia | null {
  const r = obj(registro);
  if (typeof transacao !== "string" || !transacao || typeof r?.motivo !== "string" || typeof r.registrado_em !== "string") return null;
  return { transacao, motivo: r.motivo, registrado_em: r.registrado_em };
}

/**
 * Pendências que ainda valem: a que já tem marca de envio é resto de um
 * `delete` que falhou. Registro ilegível aparece como `registro_invalido`,
 * para não sumir em silêncio. Erro do KV sobe para o handler.
 */
export async function lerPendentes(kv: VendaKvReader): Promise<Pendencia[]> {
  const pendentes: Pendencia[] = [];
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: BOAS_VINDAS_PENDENTE_PREFIX, cursor });
    for (const { name, metadata } of page.keys) {
      const transacao = name.slice(BOAS_VINDAS_PENDENTE_PREFIX.length);
      if ((await kv.get(marcaKey(transacao))) !== null) continue;
      pendentes.push(parsePendencia(transacao, metadata) ?? { transacao, motivo: "registro_invalido", registrado_em: "" });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return pendentes;
}

/** Grava a pendência; falha do KV só vai para o log, nunca muda o resultado. */
async function registrarPendente(kv: KVNamespace | undefined, transacao: string, motivo: string, recebidoMs: number): Promise<void> {
  if (!kv) return;
  const registro = { motivo, registrado_em: new Date(recebidoMs).toISOString() };
  try {
    await kv.put(pendenteKey(transacao), JSON.stringify(registro), { metadata: registro, expirationTtl: BOAS_VINDAS_TTL_SECONDS });
  } catch (err) {
    console.error(`hotmart-boas-vindas: pendência não gravada em ${pendenteKey(transacao)}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Classificação do erro da Brevo em `POST /v3/smtp/email`. Fontes oficiais:
 * https://developers.brevo.com/docs/how-it-works (tabela de status HTTP e de
 * `code` do corpo) e https://developers.brevo.com/reference/sendtransacemail
 * (a página do endpoint documenta 201, 202 e 400; o enum `code` do 400 inclui
 * `not_enough_credits` e `permission_denied`).
 *
 * - Permanente (grava pendência, o worker responde 200, o editor conserta):
 *   400 parâmetro/destinatário inválido, 401 key inválida ou ausente, 403
 *   permissão, 404/405/406 endpoint, método ou Content-Type errados (bug nosso).
 * - Transitório (solta a reserva, o worker responde 502 e a Hotmart reenvia):
 *   402 conta a ativar ou sem créditos, 408, 429 rate limit, 5xx e qualquer 4xx
 *   que a doc não lista.
 * - Exceção no corpo: a doc não amarra `code` a status. Um 4xx permanente com
 *   `code` de conta/limite (`not_enough_credits`, `account_under_validation`,
 *   `duplicate_request`) é transitório: não é o destinatário que está errado.
 */
const STATUS_PERMANENTES = new Set([400, 401, 403, 404, 405, 406]);
const CODES_TRANSITORIOS = new Set(["not_enough_credits", "account_under_validation", "duplicate_request"]);

async function ehFalhaPermanente(res: Response): Promise<boolean> {
  if (!STATUS_PERMANENTES.has(res.status)) return false;
  try {
    const corpo = (await res.json()) as { code?: unknown };
    if (typeof corpo?.code === "string" && CODES_TRANSITORIOS.has(corpo.code)) return false;
  } catch {
    // corpo vazio ou não JSON: vale o status
  }
  return true;
}

/**
 * Créditos de envio que restam na Brevo, ou `null` se não der para saber.
 * Sem crédito, a Brevo aceita o POST (devolve `messageId`) e só depois registra
 * o evento `error` (vjpixel/fluxo-criativo#67), então a conferência vem antes.
 * Falha nesta consulta não segura o e-mail.
 *
 * `plan[]` mistura e-mail e SMS, os dois com `creditsType: "sendLimit"`; só
 * `type` os separa (https://developers.brevo.com/reference/get-account).
 */
export async function creditosBrevo(apiKey: string, fetchImpl: typeof fetch = fetch): Promise<number | null> {
  try {
    const res = await fetchImpl("https://api.brevo.com/v3/account", {
      headers: { "api-key": apiKey, Accept: "application/json" },
      signal: AbortSignal.timeout(BREVO_CONTA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const conta = (await res.json()) as { plan?: unknown };
    if (!Array.isArray(conta?.plan)) return null;
    const creditos = conta.plan
      .map(obj)
      .filter((x) => x?.creditsType === "sendLimit" && x?.type !== "sms")
      .map((x) => x?.credits)
      .filter((c): c is number => typeof c === "number");
    return creditos.length ? creditos.reduce((soma, c) => soma + c, 0) : null;
  } catch {
    return null;
  }
}

/**
 * Manda o e-mail de boas-vindas, se for compra aprovada de um produto de `PRODUTOS` e ainda não
 * tiver saído para esta transação. `transacao` vem do registro da venda.
 */
export async function enviarBoasVindas(
  payload: unknown,
  transacao: string,
  env: BoasVindasEnv,
  recebidoMs: number,
  fetchImpl: typeof fetch = fetch,
): Promise<ResultadoBoasVindas> {
  const produto = PRODUTOS.get(produtoDaCompraAprovada(payload) ?? 0);
  if (!produto) return { status: "fora_do_escopo" };
  const comprador = lerComprador(payload);
  const kv = env.CURSOS_SUBSCRIBERS;
  if (!comprador) {
    await registrarPendente(kv, transacao, "sem_email", recebidoMs);
    return { status: "sem_email" };
  }
  if (!kv || !env.BREVO_API_KEY) {
    await registrarPendente(kv, transacao, "nao_configurado", recebidoMs);
    return { status: "nao_configurado" };
  }

  const key = marcaKey(transacao);
  const rKey = reservaKey(transacao);
  const token = crypto.randomUUID();
  try {
    if ((await kv.get(key)) !== null) return { status: "ja_enviado" };
    if ((await kv.get(rKey)) !== null) return { status: "em_andamento" };
    await kv.put(rKey, token, { expirationTtl: BOAS_VINDAS_RESERVA_TTL_SECONDS });
    // Relê: se outra execução reservou no meio, vale o último a gravar.
    if ((await kv.get(rKey)) !== token) return { status: "em_andamento" };
  } catch (err) {
    return { status: "erro", motivo: `kv_reserva: ${err instanceof Error ? err.message : String(err)}` };
  }
  const soltarReserva = async () => {
    try {
      await kv.delete(rKey);
    } catch {
      // expira sozinha em 60s
    }
  };

  const creditos = await creditosBrevo(env.BREVO_API_KEY, fetchImpl);
  if (creditos !== null && creditos < 1) {
    // Transitório: a Hotmart reenvia o aviso. A pendência fica para o reenvio
    // manual, se as tentativas dela acabarem antes de os créditos voltarem.
    await registrarPendente(kv, transacao, "sem_creditos", recebidoMs);
    await soltarReserva();
    return { status: "erro", motivo: "brevo_sem_creditos" };
  }

  const compraMs = horaDaCompra(payload, recebidoMs);
  const { msg, onda, conversa } = produto.montar(comprador.primeiroNome, compraMs, env);
  const remetente = env.BOAS_VINDAS_SENDER_EMAIL
    ? { ...REMETENTE_PADRAO, email: env.BOAS_VINDAS_SENDER_EMAIL }
    : REMETENTE_PADRAO;

  let res: Response;
  try {
    res = await fetchImpl("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: { "api-key": env.BREVO_API_KEY, "Content-Type": "application/json", Accept: "application/json" },
      signal: AbortSignal.timeout(BREVO_TIMEOUT_MS),
      body: JSON.stringify({
        sender: remetente,
        replyTo: { email: REMETENTE_PADRAO.email, name: REMETENTE_PADRAO.name },
        to: [{ email: comprador.email, ...(comprador.primeiroNome ? { name: comprador.primeiroNome } : {}) }],
        subject: msg.assunto,
        htmlContent: msg.html,
        textContent: msg.texto,
        tags: [produto.tag],
      }),
    });
  } catch (err) {
    // Resposta perdida ou timeout: a Brevo pode ter aceitado. A reserva fica
    // até expirar, para o reenvio imediato da Hotmart não duplicar.
    return { status: "erro", motivo: `brevo_rede: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!res.ok) {
    await soltarReserva();
    const motivo = `brevo_${res.status}`;
    if (await ehFalhaPermanente(res)) {
      await registrarPendente(kv, transacao, motivo, recebidoMs);
      return { status: "falha_permanente", motivo };
    }
    return { status: "erro", motivo };
  }

  const marca: Marca = { onda, conversa, enviado_em: new Date(recebidoMs).toISOString() };
  try {
    await kv.put(key, JSON.stringify(marca), { metadata: marca, expirationTtl: BOAS_VINDAS_TTL_SECONDS });
  } catch (err) {
    // O e-mail já saiu: não devolver erro, senão o reenvio da Hotmart manda de novo.
    console.error(`hotmart-boas-vindas: e-mail enviado, mas a marca não gravou em ${key}: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await kv.delete(pendenteKey(transacao));
  } catch {
    // pendência velha: a marca de envio é a que vale
  }
  return { status: "enviado", onda, conversa };
}
