/**
 * workers/apoiador/src/pagina.ts (#15950)
 *
 * HTML da página do apoiador: o nível da pessoa, os bônus a que ela tem direito
 * (com o arquivo dos que têm página), o que o próximo nível acrescenta e a
 * central de preferências de e-mail. Mesmo estilo mínimo de
 * `workers/artigos/src/preferencias-page.ts`: sem framework, CSS inline,
 * `noindex`. Nada daqui lê KV: o `index.ts` resolve e passa os dados prontos.
 *
 * Copy: segue as regras do projeto (sem seta, sem travessão de efeito, sem
 * markdown). "Próximo nível" é informação, nunca pressão: lista o que o nível
 * seguinte ACRESCENTA e nunca esconde o que a pessoa já tem.
 */
import type { ApoioNivel } from "../../../scripts/lib/shared/apoio-nivel-types.ts";
import {
  APOIADOR_NIVEL_LABEL,
  arquivoDoBeneficio,
  beneficiosDoNivel,
  proximoNivel,
  type ArquivoLink,
  type SemanaisIndice,
} from "../../../scripts/lib/shared/apoiador-beneficios.ts";
import { APOIO_EMAIL_KIND_INFO, type ApoioEmailKind } from "../../../scripts/lib/shared/apoio-preferencias.ts";
import { CANECA_MESES, dataBr, type NucleoContagem } from "../../../scripts/lib/shared/apoiador-meses.ts";

export function htmlEscape(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const BASE_STYLE = `
  :root { --teal: #00A0A0; --ink: #171411; --paper: #FBFAF6; --rule: #EBE5D0; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; margin: 0; background: var(--paper); color: var(--ink); line-height: 1.55; }
  main { max-width: 640px; margin: 0 auto; padding: 32px 16px 64px; }
  h1 { font-family: Georgia, 'Times New Roman', serif; font-size: 1.6rem; margin: 0 0 4px; }
  h2 { font-family: Georgia, 'Times New Roman', serif; font-size: 1.15rem; margin: 32px 0 12px; }
  .sub { color: #6b6558; margin: 0 0 8px; }
  .nivel { display: inline-block; border: 1px solid var(--teal); color: var(--teal); border-radius: 999px; padding: 2px 12px; font-size: 0.85rem; font-weight: 600; }
  .bonus { border: 1px solid var(--rule); border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; }
  .bonus strong { display: block; }
  .bonus span { display: block; color: #6b6558; font-size: 0.9rem; }
  .bonus ul { margin: 8px 0 0; padding-left: 18px; font-size: 0.9rem; }
  .bonus a { color: var(--ink); text-decoration-color: var(--teal); }
  .bonus details { margin-top: 8px; font-size: 0.9rem; }
  .bonus summary { cursor: pointer; color: #6b6558; }
  .bonus .contagem { color: var(--ink); font-weight: 600; margin-top: 6px; }
  .voto { border: 1px solid var(--teal); border-radius: 10px; padding: 14px 16px; margin: 16px 0; }
  .voto .votos { float: right; color: #6b6558; font-size: 0.85rem; }
  .proximo { border-left: 3px solid var(--rule); padding: 4px 0 4px 14px; color: #3a352c; }
  .proximo li { margin-bottom: 6px; }
  .opcao { display: flex; gap: 12px; align-items: flex-start; border: 1px solid var(--rule); border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; cursor: pointer; }
  .opcao input { margin-top: 5px; width: 18px; height: 18px; accent-color: var(--teal); flex: none; }
  .opcao span { display: block; color: #6b6558; font-size: 0.9rem; }
  .cta { display: inline-block; background: var(--teal); color: #fff; padding: 12px 22px; border-radius: 8px; font-weight: 600; border: none; font-size: 1rem; cursor: pointer; margin-top: 8px; }
  .salvo { background: #eafafa; border: 1px solid var(--teal); padding: 10px 14px; border-radius: 8px; margin: 20px 0; font-size: 0.95rem; }
  .nota { color: #6b6558; font-size: 0.85rem; margin-top: 24px; }
  .erro { background: #fdeceb; border: 1px solid #e08a80; padding: 16px; border-radius: 8px; }
`;

function shell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="pt-br">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${htmlEscape(title)} · diar.ia.br</title>
<style>${BASE_STYLE}</style>
</head>
<body>
<main>${body}</main>
</body>
</html>`;
}

/** Uma votação aberta para a pessoa (montada por `voto.ts`). */
export interface VotacaoPagina {
  /** `AAMM`. */
  ciclo: string;
  titulo: string;
  /** Prazo legível em Brasília, quando a cédula tem prazo. */
  prazoTexto: string | null;
  total: number;
  /** `n` da opção em que a pessoa já votou, se votou. */
  meuVoto: number | null;
  /** Opção clicada no e-mail da votação (#15950): já vem marcada e, com JS, vota
   *  sozinha. `null`/ausente = a pessoa abriu a página sem escolher. */
  escolhaDoEmail?: number | null;
  opcoes: Array<{ n: number; titulo: string; descricao: string; votos: number }>;
}

/** Quem clicou numa opção do e-mail e não teve o voto dado precisa saber que o
 *  clique não valeu, e por quê (#15950). */
export const AVISOS_VOTO = {
  fechada: "Seu voto não foi registrado: esta votação não está aberta para você agora. Ela pode já ter encerrado.",
  opcao: "Seu voto não foi registrado: a opção do link não existe nesta votação. Escolha uma abaixo.",
  indisponivel: "Seu voto não foi registrado: não consegui abrir a votação agora. Clique de novo no link do e-mail em alguns minutos.",
  leitura: "Seu voto não foi registrado: este link é só de leitura. Vote pelo e-mail da votação.",
  incompleto:
    "Seu voto não foi registrado: o link veio incompleto. Clique de novo no botão do e-mail ou, se a votação aparecer abaixo, escolha uma opção.",
} as const;
export type AvisoVoto = keyof typeof AVISOS_VOTO;

export interface ApoiadorPageOptions {
  /** Chegou por um link de voto do e-mail, mas aquele voto não pode ser dado. */
  avisoVoto?: AvisoVoto | null;
  /** E-mail já mascarado (`maskEmail`), nunca o endereço inteiro. */
  emailMascarado: string;
  /** `null` = o nível ainda não está na tabela de sync (ver `README.md`). */
  nivel: ApoioNivel | null;
  /** Token do link, já validado (32 hex ou 24 hex): vai no `action` dos
   *  formulários, que só existem com escrita. NUNCA vai nos links do arquivo. */
  token: string;
  /** Token de CONTEÚDO (só leitura, #16024) que os links do arquivo levam. `null`
   *  = não há um conhecido: os links não saem, e o token de escrita nunca vaza
   *  para a URL de outro Worker (#16022). */
  tokenConteudo: string | null;
  /** Link de leitura (token de conteúdo ou `apoio_token` legado, #16024): sem
   *  formulário de e-mails, sem voto e sem o e-mail mascarado. */
  somenteLeitura?: boolean;
  optouts: readonly ApoioEmailKind[];
  /** E-mails que a página mostra para este nível (`kindsDoNivel`). */
  kinds: readonly ApoioEmailKind[];
  /** `true` na resposta do POST. */
  salvo: boolean;
  /** `false` quando o token só identifica (token antigo sem escrita): esconde o
   *  formulário. Hoje sempre `true`; fica para a retirada dos tokens antigos. */
  podeSalvar?: boolean;
  /** Votação do tema aberta para a pessoa (`voto.ts`); ausente = sem seção. */
  votacao?: VotacaoPagina | null;
  /** `true` na resposta do POST `/votar`. */
  votoSalvo?: boolean;
  /** Meses no Núcleo e caneca (#15950); só o Núcleo, e só com o início gravado. */
  contagem?: NucleoContagem | null;
  /** Edições do Atualiza AI e do Claude em Dia (#16298); ausente = sem lista. */
  semanais?: SemanaisIndice;
  /** Convite do grupo da Sala do Núcleo, já validado (`grupoNucleoUrl`). */
  grupoNucleo?: string | null;
}

const AVISO_SEM_ARQUIVO =
  "O arquivo abre pelos links dos e-mails de entrega, ou por este mesmo link num e-mail mais recente.";

const AVISO_SO_LEITURA =
  "Este link é só de leitura. Para mudar suas escolhas de e-mail, abra o link “Seus benefícios e preferências de e-mail” no rodapé de um e-mail da diar.ia.br.";

/** Pure: a linha de contagem da caneca, ou `""`. A Hora Prática não mostra data
 *  de entrada nem total de meses (decisão do editor, 22/12/2026). */
export function renderContagem(id: string, c: NucleoContagem | null | undefined): string {
  if (!c) return "";
  if (id === "caneca") {
    return c.canecaFechada
      ? `<span class="contagem">Os ${CANECA_MESES} meses fecharam em ${htmlEscape(dataBr(c.canecaEm))}: a caneca é sua.</span>`
      : `<span class="contagem">${c.meses > 0 ? `${c.meses} de ${CANECA_MESES} meses. ` : ""}Você completa os ${CANECA_MESES} meses em ${htmlEscape(dataBr(c.canecaEm))}.</span>`;
  }
  return "";
}

/** Pure: a seção "O que você tem", ou `""` sem bônus (nunca só o título, #16286). */
export function renderSecaoBonus(itens: string): string {
  return itens ? `<h2>O que você tem</h2>
     ${itens}` : "";
}

/** Links visíveis de cada arquivo; o resto abre num clique (os semanais crescem toda semana). */
export const ARQUIVO_VISIVEIS = 8;

function renderArquivo(links: readonly ArquivoLink[]): string {
  const ul = (xs: readonly ArquivoLink[]) =>
    `<ul>${xs.map((a) => `<li><a href="${htmlEscape(a.url)}">${htmlEscape(a.rotulo)}</a></li>`).join("")}</ul>`;
  const antigas = links.slice(ARQUIVO_VISIVEIS);
  return ul(links.slice(0, ARQUIVO_VISIVEIS)) +
    (antigas.length ? `<details><summary>Edições anteriores (${antigas.length})</summary>${ul(antigas)}</details>` : "");
}

function renderBonus(
  nivel: ApoioNivel,
  tokenConteudo: string | null,
  contagem?: NucleoContagem | null,
  semanais?: SemanaisIndice,
  grupoNucleo?: string | null,
): string {
  return beneficiosDoNivel(nivel)
    .map((b) => {
      const arquivo = tokenConteudo ? arquivoDoBeneficio(b.id, tokenConteudo, semanais) : [];
      const lista = arquivo.length
        ? renderArquivo(arquivo)
        : !tokenConteudo && arquivoDoBeneficio(b.id, "x", semanais).length
          ? `<span>${htmlEscape(AVISO_SEM_ARQUIVO)}</span>`
          : "";
      const grupo = b.id === "sala-nucleo" && grupoNucleo
        ? `<ul><li><a href="${htmlEscape(grupoNucleo)}">Entrar no grupo</a></li></ul>`
        : "";
      return `<div class="bonus"><strong>${htmlEscape(b.titulo)}</strong><span>${htmlEscape(b.descricao)}</span>${renderContagem(b.id, contagem)}${lista}${grupo}</div>`;
    })
    .join("\n");
}

function renderProximo(nivel: ApoioNivel): string {
  const prox = proximoNivel(nivel);
  if (!prox) return "";
  const itens = prox.novos.map((b) => `<li><strong>${htmlEscape(b.titulo)}</strong>: ${htmlEscape(b.descricao)}</li>`).join("");
  return `<h2>No ${htmlEscape(prox.label)} você também recebe</h2>
     <div class="proximo"><ul>${itens}</ul></div>`;
}

/**
 * Vota sozinho quando a pessoa chega pelo botão de uma opção do e-mail (#15950):
 * mantém o "1 clique" decidido na #8371. O GET segue sem gravar; quem grava é o
 * POST do mesmo formulário, que sem JS fica com a opção marcada e o botão. Tira
 * `ciclo`/`opcao` da URL antes do envio: voltar no navegador não vota de novo.
 * O ciclo fica em `cedula` (só mostra a cédula, sem intenção de voto, #16344).
 */
const AUTO_VOTO_SCRIPT = `<script>
  (function () {
    var f = document.getElementById("form-voto");
    if (!f) return;
    var u = new URL(location.href);
    var c = u.searchParams.get("ciclo");
    if (c) u.searchParams.set("cedula", c);
    u.searchParams.delete("ciclo");
    u.searchParams.delete("opcao");
    history.replaceState(null, "", u.pathname + u.search + u.hash);
    f.submit();
  })();
  </script>`;

/** O voto do tema do mês: um formulário comum que faz POST em `/votar`. */
export function renderVotacao(v: VotacaoPagina, token: string, votoSalvo: boolean): string {
  // Depois do POST quem manda é o voto gravado, nunca a escolha da URL.
  const escolha = votoSalvo ? null : v.escolhaDoEmail ?? null;
  const pendente = escolha !== null && escolha !== v.meuVoto;
  const marcada = pendente ? escolha : v.meuVoto;
  const opcoes = v.opcoes
    .map((o) => {
      const checked = marcada === o.n ? " checked" : "";
      return `<label class="opcao"><input type="radio" name="opcao" value="${o.n}"${checked} required>
      <div><strong>${htmlEscape(o.titulo)}</strong><span class="votos">${o.votos} ${o.votos === 1 ? "voto" : "votos"}</span><span>${htmlEscape(o.descricao)}</span></div></label>`;
    })
    .join("\n");
  const aviso = votoSalvo ? `<div class="salvo">Voto registrado. Você pode trocar até o fim da votação.</div>` : "";
  const prazo = v.prazoTexto ? ` A votação fecha em ${htmlEscape(v.prazoTexto)}.` : "";
  const proprio = pendente
    ? " A opção que você escolheu no e-mail está marcada: confirme no botão."
    : v.meuVoto !== null && !votoSalvo ? " Seu voto atual está marcado; mudar vale até o fim." : "";
  return `<h2>Voto do tema do mês</h2>
     <div class="voto">
       <p class="sub"><strong>${htmlEscape(v.titulo)}</strong>.${prazo}${proprio} Parcial: ${v.total} ${v.total === 1 ? "voto" : "votos"}.</p>
       ${aviso}
       <form id="form-voto" method="POST" action="/votar?t=${encodeURIComponent(token)}&amp;cedula=${htmlEscape(v.ciclo)}#voto">
         <input type="hidden" name="ciclo" value="${htmlEscape(v.ciclo)}">
         ${opcoes}
         <button class="cta" type="submit">${v.meuVoto !== null ? "Trocar meu voto" : "Votar"}</button>
       </form>
     </div>${pendente ? AUTO_VOTO_SCRIPT : ""}`;
}

function renderCaixas(kinds: readonly ApoioEmailKind[], optouts: ReadonlySet<ApoioEmailKind>): string {
  return kinds
    .map((k) => {
      const info = APOIO_EMAIL_KIND_INFO[k];
      const checked = optouts.has(k) ? "" : " checked";
      // `mostrado` diz ao POST quais caixas a pessoa viu (#14679 item 6): só
      // elas viram opt-out quando desmarcadas.
      return `<input type="hidden" name="mostrado" value="${htmlEscape(k)}">
      <label class="opcao"><input type="checkbox" name="receber" value="${htmlEscape(k)}"${checked}>
      <div><strong>${htmlEscape(info.label)}</strong><span>${htmlEscape(info.descricao)}</span></div></label>`;
    })
    .join("\n");
}

export function renderApoiadorPage(opts: ApoiadorPageOptions): string {
  const optouts = new Set(opts.optouts);
  const comDiaria = opts.kinds.includes("diaria");
  const salvo = opts.salvo
    ? `<div class="salvo">${
        comDiaria
          ? "Escolhas salvas. Elas valem para os próximos envios. Na edição diária, a mudança pode levar até um dia para valer."
          : "Escolhas salvas. Elas valem para os próximos envios."
      }</div>`
    : "";
  // #16057: no link só de leitura a seção de e-mails não tem formulário; a frase
  // sobre as escolhas "abaixo" só vale quando há formulário.
  const fraseEscolhas = opts.somenteLeitura === true
    ? "Para mudar suas escolhas de e-mail, use o link do rodapé dos e-mails."
    : "As escolhas de e-mail abaixo já funcionam.";
  const nivelHtml = opts.nivel
    ? `<p class="sub"><span class="nivel">${htmlEscape(APOIADOR_NIVEL_LABEL[opts.nivel])}</span></p>`
    : `<p class="sub">Ainda não encontrei o seu nível de apoio. O cadastro sincroniza uma vez por dia: se você apoiou há pouco, volte amanhã. ${fraseEscolhas}</p>`;
  const bonus = opts.nivel
    ? `${renderSecaoBonus(renderBonus(opts.nivel, opts.tokenConteudo, opts.contagem, opts.semanais, opts.grupoNucleo))}
     ${renderProximo(opts.nivel)}`
    : "";
  // A âncora `#voto` do link envolve o aviso e a cédula: o aviso nunca fica acima da tela.
  const voto =
    (opts.avisoVoto ? `<div class="erro">${htmlEscape(AVISOS_VOTO[opts.avisoVoto])}</div>` : "") +
    (opts.votacao ? renderVotacao(opts.votacao, opts.token, opts.votoSalvo === true) : "");
  const votacao = voto && `<div id="voto">${voto}</div>`;
  const leitura = opts.somenteLeitura === true;
  const form = leitura
    ? `<h2>Seus e-mails</h2>
     <p class="nota">${htmlEscape(AVISO_SO_LEITURA)}</p>`
    : opts.podeSalvar === false || opts.kinds.length === 0
      ? ""
      : `<h2>Seus e-mails</h2>
     <p class="sub">Marque o que você quer receber.</p>
     ${salvo}
     <form method="POST" action="/?t=${encodeURIComponent(opts.token)}">
       <input type="hidden" name="enviado" value="1">
       ${renderCaixas(opts.kinds, optouts)}
       <p class="nota">${
         comDiaria
           ? "Seu apoio continua igual, qualquer que seja a escolha. Não use o link de descadastro no fim da diária para parar de recebê-la: ele tira você de todos os e-mails, inclusive os do apoio."
           : "A edição diária não entra aqui: para deixar de recebê-la, use o link de descadastro no fim dela. Seu apoio continua igual, qualquer que seja a escolha."
       }</p>
       <button class="cta" type="submit">Salvar escolhas</button>
     </form>`;
  return shell(
    "Sua página de apoiador",
    `<h1>Sua página de apoiador</h1>
     <p class="sub">${
       leitura
         ? "Link de leitura."
         : `Link de ${htmlEscape(opts.emailMascarado)}. O link é só seu: não o encaminhe.`
     }</p>
     ${nivelHtml}
     ${bonus}
     ${votacao}
     ${form}`,
  );
}

export function renderApoiadorErroPage(mensagem: string): string {
  return shell(
    "Sua página de apoiador",
    `<h1>Não foi possível abrir sua página</h1><div class="erro">${htmlEscape(mensagem)}</div>`,
  );
}
