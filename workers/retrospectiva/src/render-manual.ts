/**
 * workers/retrospectiva/src/render-manual.ts (#14545)
 *
 * Telas do gate do **Manual de Bolso** (`/manual-de-bolso/AAMM`): form de
 * e-mail, paywall e "não encontrado". O guia completo NÃO é renderizado aqui:
 * chega pronto do KV `ARTICLES` (HTML gerado na produção do guia, gravado por
 * `scripts/publish-manual-de-bolso.ts`). Mesma divisão de `render-mensal.ts`.
 *
 * Diferente da Retrospectiva, o guia não tem trecho público: quem não passou
 * no gate vê só o convite. A copy cita R$ 25 porque é o limiar da allowlist
 * `emails-manual-de-bolso` (`MANUAL_DE_BOLSO_NIVEIS`,
 * `scripts/lib/shared/manual-de-bolso.ts`); `test/manual-de-bolso-14545.test.ts`
 * trava os dois juntos.
 */
import { GATE_MOBILE_CSS } from "./render-mensal.ts";

const INK = "#171411";
const TEAL = "#00A0A0";
const PAPER = "#FBFAF6";
const BEGE = "#EBE5D0";

/** Credencial com que o leitor passou no gate (#14576), repassada ao link do PDF. */
export type ManualPdfCredencial = { via: "token"; token: string } | { via: "email"; email: string };

/** URL canônica de apoio (espelha `DIARIA_APOIASE_URL`, `scripts/lib/canonical-urls.ts`). */
export const APOIASE_URL = "https://apoia.se/diaria";

const MESES = [
  "janeiro", "fevereiro", "março", "abril", "maio", "junho",
  "julho", "agosto", "setembro", "outubro", "novembro", "dezembro",
] as const;

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** "de dezembro de 2026" a partir de `2612`; o próprio AAMM se não parsear. */
function mesExtenso(aamm: string): string {
  const mes = Number(aamm.slice(2));
  const ano = 2000 + Number(aamm.slice(0, 2));
  const nome = MESES[mes - 1];
  return nome ? `de ${nome} de ${ano}` : aamm;
}

export function shell(title: string, bodyHtml: string): string {
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>${escHtml(title)}</title>
<style>
  body { margin:0; padding:0; background:${BEGE}; font-family: Georgia, 'Times New Roman', serif; color:${INK}; }
  .wrap { max-width:520px; margin:0 auto; padding:64px 24px; box-sizing:border-box; }
  .card { background:${PAPER}; border:1px solid ${BEGE}; border-radius:12px; padding:36px 32px; }
  h1 { font-size:24px; line-height:1.3; margin:0 0 16px; }
  p { font-size:16px; line-height:1.6; margin:0 0 16px; font-family: -apple-system, Helvetica, Arial, sans-serif; }
  a { color:${INK}; text-decoration-color:${TEAL}; }
  a.button {
    display:inline-block; background:${TEAL}; color:#fff !important; text-decoration:none;
    font-family: -apple-system, Helvetica, Arial, sans-serif; font-weight:bold;
    padding:14px 28px; border-radius:8px; font-size:16px;
  }
  button.button {
    display:inline-block; background:${TEAL}; color:#fff; text-decoration:none;
    font-family: -apple-system, Helvetica, Arial, sans-serif; font-weight:bold;
    padding:14px 28px; border-radius:8px; border:none; cursor:pointer; font-size:16px;
    width:100%;
  }
  input[type=email] {
    width:100%; box-sizing:border-box; padding:12px 14px; font-size:16px;
    border:1px solid ${BEGE}; border-radius:8px; margin:0 0 16px; font-family:inherit;
  }
  .muted { font-size:13px; color:${INK}; opacity:0.7; font-family: -apple-system, Helvetica, Arial, sans-serif; }
  ${GATE_MOBILE_CSS}
</style>
</head>
<body>
  <div class="wrap"><div class="card">${bodyHtml}</div></div>
</body>
</html>`;
}

/** Form "já apoia? entre com seu e-mail"; `enviaLink` como em `renderEmailForm` (#16508). */
export function renderManualEmailForm(aamm: string, enviaLink = false): string {
  const action = `/manual-de-bolso/${encodeURIComponent(aamm)}`;
  const body = `
    <h1>Manual de Bolso ${escHtml(mesExtenso(aamm))}</h1>
    <p>O Manual de Bolso é a recompensa de quem apoia a diar.ia.br no Conselho e no Núcleo, a partir de R$ 25/mês. Digite o e-mail que você usa para apoiar${enviaLink ? " e mandamos o link de acesso para ele" : ""}:</p>
    <form method="${enviaLink ? "POST" : "GET"}" action="${escHtml(action)}">
      <input type="email" name="email" placeholder="seu@email.com" required />
      <button class="button" type="submit">${enviaLink ? "Receber o link" : "Abrir o guia"}</button>
    </form>
    <p class="muted">Ainda não apoia? <a href="${APOIASE_URL}">Conheça o apoia.se da diar.ia.br</a>.</p>
  `;
  return shell(`diar.ia.br — Manual de Bolso ${mesExtenso(aamm)}`, body);
}

/**
 * #14576: substitui o form quando o `?email=` foi desligado
 * (`APOIO_GATE_ACCEPT_EMAIL = "false"`). A entrada é o link mágico do e-mail
 * de entrega do guia, que já leva o token.
 */
export function renderManualUseEmailLink(aamm: string): string {
  const body = `
    <h1>Manual de Bolso ${escHtml(mesExtenso(aamm))}</h1>
    <p>O Manual de Bolso é a recompensa de quem apoia a diar.ia.br no Conselho e no Núcleo, a partir de R$ 25/mês. Para abrir, use o link do e-mail do guia que a diar.ia.br mandou para você: ele já identifica o seu apoio, sem senha.</p>
    <p class="muted">Ainda não apoia? <a href="${APOIASE_URL}">Conheça o apoia.se da diar.ia.br</a>.</p>
  `;
  return shell(`diar.ia.br — Manual de Bolso ${mesExtenso(aamm)}`, body);
}

/** Página de quem informou um e-mail fora da allowlist (ou allowlist indisponível). */
export function renderManualPaywall(aamm: string): string {
  const body = `
    <h1>O Manual de Bolso é para quem apoia a diar.ia.br</h1>
    <p>O guia faz parte da recompensa do Conselho e do Núcleo, a partir de R$ 25/mês. Não encontramos um apoio ativo nesse nível para esse e-mail neste mês.</p>
    <p><a class="button" href="${APOIASE_URL}">Apoiar a diar.ia.br</a></p>
    <p class="muted">Já apoia e acha que isso é um erro? <a href="/manual-de-bolso/${escHtml(encodeURIComponent(aamm))}?entrar=1">Entre com seu e-mail</a>.</p>
  `;
  return shell("diar.ia.br — Manual de Bolso para apoiadores", body);
}

/** 404 dedicada: o leitor passou no gate, mas não há guia publicado nesse mês. */
export function renderManualNotFound(aamm: string): string {
  const body = `
    <h1>Guia não encontrado</h1>
    <p>Não há um Manual de Bolso publicado para <strong>${escHtml(aamm)}</strong>.</p>
  `;
  return shell("diar.ia.br — Manual de Bolso não encontrado", body);
}

/** 503/500: o guia existe, mas não deu para ler ou está corrompido. */
export function renderManualUnavailable(): string {
  const body = `
    <h1>Guia indisponível no momento</h1>
    <p>Não conseguimos abrir o Manual de Bolso agora. Tente de novo em alguns minutos.</p>
  `;
  return shell("diar.ia.br — Manual de Bolso indisponível", body);
}

/** 400: path do Manual de Bolso fora do formato `/manual-de-bolso/AAMM`. */
export function renderManualBadPath(): string {
  const body = `
    <h1>Endereço inválido</h1>
    <p>O endereço do Manual de Bolso tem o formato <strong>/manual-de-bolso/AAMM</strong>, por exemplo /manual-de-bolso/2612.</p>
  `;
  return shell("diar.ia.br — Manual de Bolso", body);
}

/**
 * Injeta, antes do ÚLTIMO `</body>`, o link para baixar o PDF do mesmo mês,
 * carregando a MESMA credencial com que o leitor passou no gate (o PDF passa
 * pelo mesmo gate): o token do link mágico (`?t=`, #14576) quando ele entrou
 * por token, o e-mail (`?email=`) quando entrou pelo caminho antigo, na
 * transição. Nunca troca token por e-mail: o link do PDF não pode reexpor o
 * e-mail cru que o link mágico deixou de levar. Sem `</body>` devolve o HTML
 * intacto: o guia sem o link ainda é o guia, e falhar aqui negaria o conteúdo
 * a quem já passou no gate.
 *
 * @pure
 */
export function injectManualPdfLink(html: string, aamm: string, credencial: ManualPdfCredencial): string {
  const ocorrencias = [...html.matchAll(/<\/body\s*>/gi)];
  const ultima = ocorrencias.at(-1);
  if (ultima?.index === undefined) return html;
  const query = credencial.via === "token" ? `t=${encodeURIComponent(credencial.token)}` : `email=${encodeURIComponent(credencial.email)}`;
  const href = `/manual-de-bolso/${encodeURIComponent(aamm)}.pdf?${query}`;
  const bloco = `
<div id="manual-de-bolso-pdf" style="max-width:720px;margin:32px auto;padding:16px 20px;border-top:1px solid ${BEGE};font-family:-apple-system,Helvetica,Arial,sans-serif;font-size:15px;">
  <a href="${escHtml(href)}" style="color:${INK};font-weight:bold;text-decoration-color:${TEAL};">Baixar o guia em PDF</a>
</div>
<style>@media print { #manual-de-bolso-pdf { display:none !important; } }</style>`;
  return `${html.slice(0, ultima.index)}${bloco}\n${html.slice(ultima.index)}`;
}
