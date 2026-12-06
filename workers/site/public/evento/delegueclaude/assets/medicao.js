// Medição da aula gratuita "Delegue ao Claude" (17/12/2026), no mesmo pixel das outras páginas da diar.ia.br.
// Eventos próprios, com prefixo DelegueClaude: Visita (página de inscrição), Inscricao (formulário aceito pelo Kit)
// e Confirmado (a pessoa clicou no link do e-mail). Cada evento leva a origem da visita (utm_source, ou "meta"
// com fbclid, ou "direto"), a campanha e o conteúdo, para separar inscrições de anúncio das orgânicas.
(function () {
  var internalMode = window.__DIA_INTERNO__ === true;
  var params = new URLSearchParams(window.location.search);
  var clean = function (key) { return (params.get(key) || "").trim().slice(0, 100).trim(); };
  var visit = { origem: clean("utm_source") || (clean("fbclid") ? "meta" : "direto") };
  if (clean("utm_campaign")) visit.utm_campaign = clean("utm_campaign");
  if (clean("utm_content")) visit.utm_content = clean("utm_content");

  window.delegueTrack = function (event, data) {
    if (internalMode || typeof window.fbq !== "function") return;
    try {
      window.fbq("trackCustom", "DelegueClaude" + event, Object.assign({}, visit, data || {}));
    } catch (e) {
      // fail-soft: o pixel nunca impede a inscrição
    }
  };

  var pagina = document.currentScript && document.currentScript.dataset.pagina;
  if (pagina) window.delegueTrack(pagina);
})();
