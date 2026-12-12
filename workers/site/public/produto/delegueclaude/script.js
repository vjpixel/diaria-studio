// Página de vendas da turma ao vivo "Delegue ao Claude sem programar" (11 a 14/01/2027, R$ 297).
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
