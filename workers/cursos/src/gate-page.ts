/**
 * workers/cursos/src/gate-page.ts (#4052)
 *
 * HTML da tela de gate (`GET /gate`) — campo de e-mail que primeiro tenta
 * `POST /gate/verify` (assinante já ativo → desbloqueia sem novo cadastro);
 * se não achar, o MESMO form vira cadastro inline (`POST /gate/subscribe`,
 * honeypot + opt-in), reusando o padrão do #3580 (ver subscribe.ts). Estilo
 * inline mínimo — espelha a paleta do DS canônico (teal/ink/paper/rule) já
 * usada em `scripts/lib/shared/curadoria-page.ts`, sem puxar o módulo inteiro
 * (esta é uma única página curta, não vale o import cruzado scripts/→worker
 * só por CSS).
 */
import { renderAnalyticsHead, pushSignupConversionEventJs } from "../../../scripts/lib/shared/seo-meta.ts"; // #5498: container GTM; #7358: evento de conversão no sucesso do CADASTRO (nunca da verificação)

export function renderGatePage(): string {
  return `<!DOCTYPE html>
<html lang="pt-br">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Desbloquear cursos completos · diar.ia.br</title>
<meta name="robots" content="noindex">
<style>
  :root { --teal: #00A0A0; --ink: #171411; --paper: #FBFAF6; --rule: #EBE5D0; }
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, system-ui, sans-serif; margin: 0; background: var(--paper); color: var(--ink); line-height: 1.55; }
  .wrap { max-width: 480px; margin: 0 auto; padding: 64px 24px; }
  h1 { font-family: Georgia, serif; font-size: 26px; margin: 0 0 12px; }
  p { font-size: 14px; margin: 0 0 20px; }
  label { display: block; font-size: 13px; font-weight: 700; margin-bottom: 6px; }
  input[type="email"], input[type="text"] { width: 100%; padding: 10px 12px; border: 1px solid var(--rule); border-radius: 6px; font-size: 14px; margin-bottom: 16px; }
  .optin { display: flex; align-items: flex-start; gap: 8px; font-size: 12px; font-weight: 400; margin-bottom: 16px; }
  .optin input { width: auto; margin: 3px 0 0; }
  button { width: 100%; padding: 12px; background: var(--teal); color: #FFFFFF; border: 0; border-radius: 6px; font-size: 14px; font-weight: 700; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: default; }
  .msg { font-size: 13px; margin-top: 14px; min-height: 18px; }
  .msg.error { color: #b00020; }
  .msg.ok { color: var(--teal); }
  .website { position: absolute; left: -9999px; }
  a { color: var(--teal); }
</style>
${renderAnalyticsHead()}
</head>
<body>
  <div class="wrap">
    <h1>Já é assinante da diar.ia.br?</h1>
    <p>Confirme seu e-mail pra desbloquear os cursos completos. Ainda não assina? O mesmo formulário te cadastra na newsletter.</p>
    <form id="gate-form">
      <label for="email">E-mail</label>
      <input type="email" id="email" name="email" required autocomplete="email">
      <label for="name" id="name-label" style="display:none">Nome (opcional)</label>
      <input type="text" id="name" name="name" style="display:none" autocomplete="name">
      <input type="text" name="website" class="website" tabindex="-1" autocomplete="off">
      <div class="optin" id="optin-row" style="display:none">
        <input type="checkbox" id="optin" name="optin">
        <label for="optin" style="font-weight:400">Quero receber a diar.ia.br (5 minutos diários sobre IA) por e-mail. Veja a <a href="https://arquivo.diar.ia.br/privacidade">política de privacidade</a>.</label>
      </div>
      <button type="submit" id="submit-btn">Desbloquear</button>
      <p class="msg" id="msg" role="status"></p>
    </form>
  </div>
<script>
(function () {
  var form = document.getElementById('gate-form');
  var msg = document.getElementById('msg');
  var btn = document.getElementById('submit-btn');
  var nameField = document.getElementById('name');
  var nameLabel = document.getElementById('name-label');
  var optinRow = document.getElementById('optin-row');
  var optinInput = document.getElementById('optin');
  var mode = 'verify';
  // #7535 (Camada 1): utm_source cru do querystring — o servidor decide se
  // casa a allowlist antes de gravar em origem_paga (nunca sobrescreve o
  // triplo UTM fixo do gate).
  var utmSource = new URLSearchParams(window.location.search).get('utm_source') || '';

  function setMsg(text, cls) {
    msg.textContent = text;
    msg.className = 'msg' + (cls ? ' ' + cls : '');
  }

  function showSubscribeFields() {
    mode = 'subscribe';
    nameField.style.display = '';
    nameLabel.style.display = '';
    optinRow.style.display = 'flex';
    btn.textContent = 'Assinar e desbloquear';
    setMsg('Não encontramos assinatura ativa com esse e-mail. Confirme abaixo pra assinar a diar.ia.br e desbloquear.', '');
  }

  form.addEventListener('submit', function (ev) {
    ev.preventDefault();
    btn.disabled = true;
    var email = document.getElementById('email').value.trim();
    var name = nameField.value.trim();
    var website = form.website.value;

    if (mode === 'verify') {
      fetch('/gate/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: email, website: website }),
      }).then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
        .then(function (r) {
          btn.disabled = false;
          if (r.data && r.data.ok) {
            setMsg('Verificado! Redirecionando…', 'ok');
            window.location.href = '/?c=' + Math.floor(Date.now() / 60000);
            return;
          }
          if (r.status === 429) { setMsg('Muitas tentativas. Tente novamente em alguns minutos.', 'error'); return; }
          showSubscribeFields();
        })
        .catch(function () { btn.disabled = false; setMsg('Erro de rede. Tente novamente.', 'error'); });
      return;
    }

    if (!optinInput.checked) { btn.disabled = false; setMsg('Marque a caixinha de opt-in para continuar.', 'error'); return; }
    // #8003: referrer/click_id como sinal SEPARADO do utm_source acima —
    // nunca sobrescreve origem_paga/o triplo UTM fixo do gate (ver docstring
    // de clientOriginSignalPayloadFieldsJs, scripts/lib/shared/client-utm-payload.ts).
    var referrer = (document.referrer || '').slice(0, 300);
    var clickId = (function () {
      var p = new URLSearchParams(window.location.search);
      if (p.get('gclid')) return 'gclid:' + p.get('gclid');
      if (p.get('fbclid')) return 'fbclid:' + p.get('fbclid');
      if (p.get('msclkid')) return 'msclkid:' + p.get('msclkid');
      return '';
    })();
    fetch('/gate/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: email, name: name, optin: optinInput.checked, website: website, utm_source: utmSource, referrer: referrer, click_id: clickId }),
    }).then(function (res) { return res.json().then(function (data) { return { status: res.status, data: data }; }); })
      .then(function (r) {
        btn.disabled = false;
        if (r.data && r.data.ok) {
          // #7358: evento de conversão pro GTM — só aqui, no sucesso do
          // CADASTRO (/gate/subscribe), nunca no ramo 'verify' acima
          // (assinante já ativo confirmando e-mail não é conversão nova).
          ${pushSignupConversionEventJs("email", "r.data.event_id")}
          setMsg('Assinatura confirmada! Redirecionando…', 'ok'); window.location.href = '/?c=' + Math.floor(Date.now() / 60000); return;
        }
        if (r.status === 429) { setMsg('Muitas tentativas. Tente novamente em alguns minutos.', 'error'); return; }
        if (r.data && r.data.error === 'subscribe_unavailable') { setMsg('Cadastro indisponível no momento — assine em diar.ia.br.', 'error'); return; }
        setMsg('Não foi possível concluir. Tente novamente.', 'error');
      })
      .catch(function () { btn.disabled = false; setMsg('Erro de rede. Tente novamente.', 'error'); });
  });
})();
</script>
</body>
</html>
`;
}
