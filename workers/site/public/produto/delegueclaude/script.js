// Página de vendas da turma ao vivo "Delegue ao Claude sem programar" (18 a 21/01/2027, R$ 297).
// Mesma medição da página do Conteúdo Autêntico (produto/conteudo-autentico/b/script.js):
// os parâmetros da visita seguem para o checkout da Hotmart (src/sck mostram a origem da venda;
// fbclid deixa o pixel do checkout reconhecer o clique no anúncio). Eventos com prefixo DelegueTurma.
// Produto 9237893 na Hotmart (Evento Online, oferta padrão de R$ 297, até 12x com juros do comprador).

const CHECKOUT_URL = "https://pay.hotmart.com/F108929669M";

const internalMode = window.__DIA_INTERNO__ === true;
const TRACKING_PARAMS = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid", "gclid"];

function checkoutHref(base) {
  const url = new URL(base);
  const visit = new URLSearchParams(window.location.search);
  TRACKING_PARAMS.forEach((key) => {
    const value = visit.get(key);
    if (value) url.searchParams.set(key, value);
  });
  const source = visit.get("utm_source");
  const content = (visit.get("utm_content") || "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "");
  if (source && !url.searchParams.has("src")) url.searchParams.set("src", source);
  if (!url.searchParams.has("sck")) url.searchParams.set("sck", ["lp", "delegue-turma", content].filter(Boolean).join("-"));
  return url.toString();
}

// Origem da visita (#10079): utm_source, "meta" com fbclid, senão "direto".
function visitOrigin(search) {
  const visit = new URLSearchParams(search);
  const clean = (key) => (visit.get(key) || "").trim().slice(0, 100).trim();
  const data = { origem: clean("utm_source") || (clean("fbclid") ? "meta" : "direto") };
  if (clean("utm_campaign")) data.utm_campaign = clean("utm_campaign");
  if (clean("utm_content")) data.utm_content = clean("utm_content");
  return data;
}
const visitData = visitOrigin(window.location.search);

function track(event, data) {
  if (internalMode || typeof window.fbq !== "function") return;
  try {
    window.fbq("trackCustom", `DelegueTurma${event}`, Object.assign({}, visitData, data));
  } catch (e) {
    // fail-soft: o pixel nunca impede a ida ao checkout
  }
}

track("Visita");

// Bônus da segunda onda (fluxo-criativo#87): valem até 16/01, às 23h59 de Brasília.
// Depois disso a turma continua à venda pelo mesmo preço, e tudo o que fala dos bônus
// (marcado com data-bonus no HTML) sai da página. ?fim_bonus=1 simula o depois.
const BONUS_ATE = Date.parse("2027-01-16T23:59:59-03:00");
const bonusVencidos = Date.now() > BONUS_ATE || new URLSearchParams(window.location.search).has("fim_bonus");
if (bonusVencidos) document.querySelectorAll("[data-bonus]").forEach((el) => el.remove());

// Sessão individual de 1 hora, só para as 10 primeiras compras. O editor desliga à mão:
// depois da 10ª, trocar para false aqui e em SESSAO_1H_DISPONIVEL (hotmart-boas-vindas.ts);
// um teste trava os dois juntos. ?fim_sessao=1 simula o depois.
const SESSAO_1H_DISPONIVEL = true;
if (!SESSAO_1H_DISPONIVEL || new URLSearchParams(window.location.search).has("fim_sessao")) {
  document.querySelectorAll("[data-sessao]").forEach((el) => el.remove());
}

// O checkout abre em nova aba: esta aba não navega, e o evento do pixel não é cancelado (#8982).
// Sem CHECKOUT_URL, os botões levam à caixa da oferta.
if (CHECKOUT_URL) {
  const href = checkoutHref(CHECKOUT_URL);
  document.querySelectorAll(".checkout-link").forEach((link) => {
    link.href = href;
    link.addEventListener("click", () => track("Clique", { posicao: link.dataset.posicao || "sem-posicao" }));
  });
} else {
  document.querySelectorAll(".checkout-link").forEach((link) => link.removeAttribute("target"));
}

// Profundidade de leitura.
const reached = new Set();
window.addEventListener(
  "scroll",
  () => {
    const doc = document.documentElement;
    const pct = ((window.scrollY + window.innerHeight) / doc.scrollHeight) * 100;
    [25, 50, 90].forEach((mark) => {
      if (pct >= mark && !reached.has(mark)) {
        reached.add(mark);
        track(`Rolagem${mark}`);
      }
    });
  },
  { passive: true },
);
