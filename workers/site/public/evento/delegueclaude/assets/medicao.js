// Medição da aula gratuita "Delegue ao Claude" (14/01/2027, antes 17/12/2026), no mesmo pixel das outras páginas da diar.ia.br.
// Eventos próprios, com prefixo DelegueClaude: Visita (página de inscrição), Inscricao (formulário aceito pelo Kit)
// e Confirmado (página /confirmado do fluxo antigo de 3 passos; desde #15193 o fluxo tem 2 passos, sem confirmação
// de e-mail, e ela só recebe quem chega por link antigo, #15212) e GrupoWhatsapp (clique em "Entrar no grupo de avisos" na
// página /confirme, hoje o último passo do funil). O formulário da página de inscrição também envia FormInicio
// (primeira interação, com o campo) e FormAbandono (saiu sem se inscrever, com o último campo), vjpixel/fluxo-criativo#23.
// Cada evento leva a origem da visita (utm_source, ou "meta"
// com fbclid, ou "direto"), a campanha e o conteúdo, para separar inscrições de anúncio das orgânicas.
(function () {
  var internalMode = window.__DIA_INTERNO__ === true;
  var params = new URLSearchParams(window.location.search);
  var clean = function (key) { return (params.get(key) || "").trim().slice(0, 100).trim(); };
  // Sem UTM nem fbclid no endereço, vale a origem guardada pelo quiz nos últimos 30 dias
  // (window.__DIA_ORIGEM__, montada na página; vjpixel/fluxo-criativo#16).
  var guardada = window.__DIA_ORIGEM__ || null;
  if (guardada) clean = function (key) { return String(guardada[key] || "").trim().slice(0, 100).trim(); };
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

  // Correspondência avançada: depois da inscrição, o pixel recebe e-mail, WhatsApp e nome (ele mesmo os criptografa
  // antes de enviar), para a Meta reconhecer quem se inscreveu e montar públicos de remarketing.
  window.delegueIdentify = function (dados) {
    if (internalMode || typeof window.fbq !== "function") return;
    try {
      var ud = { external_id: window.__DIA_VID__ };
      if (dados.em) ud.em = String(dados.em).trim().toLowerCase();
      if (dados.ph) ud.ph = String(dados.ph).replace(/\D/g, "");
      if (dados.fn) ud.fn = String(dados.fn).trim().split(/\s+/)[0].toLowerCase();
      window.fbq("init", "1285191740325112", ud);
    } catch (e) {
      // fail-soft
    }
  };

  var pagina = document.currentScript && document.currentScript.dataset.pagina;
  if (pagina) window.delegueTrack(pagina);
})();
