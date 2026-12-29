
  (function () {
    function wireSignupForm(form) {
      if (!form) return;
      var qs = new URLSearchParams(window.location.search);
      ["utm_source", "utm_medium", "utm_campaign"].forEach(function (key) {
        var el = form.querySelector('input[name="' + key + '"]');
        var v = qs.get(key);
        if (el && v) el.value = v;
      });

      var status = form.querySelector(".signup-status");
      function setStatus(msg, ok) {
        if (!status) return;
        status.style.display = "block";
        status.textContent = msg;
        status.className = "signup-status" + (ok ? " ok" : " err");
      }
      function val(sel) {
        var el = form.querySelector(sel);
        return el ? el.value : "";
      }
      form.addEventListener("submit", function (ev) {
        ev.preventDefault();
        var optin = form.querySelector('input[name="optin"]');
        if (!optin || !optin.checked) {
          setStatus("Marque a caixinha de consentimento pra assinar.", false);
          return;
        }
        var email = (val('input[name="email"]') || "").trim();
        if (!email || email.indexOf("@") < 0) {
          setStatus("Digite um e-mail válido.", false);
          return;
        }
        var btn = form.querySelector('button[type="submit"]');
        if (btn) btn.disabled = true;
        setStatus("Enviando…", true);
        var payload = {
          email: email,
          optin: true,
          website: val('input[name="website"]') || "",
          source: "apex",
          utm_source: val('input[name="utm_source"]'),
          utm_medium: val('input[name="utm_medium"]'),
          utm_campaign: val('input[name="utm_campaign"]'),
          // #8003: sinal SEPARADO do triplo UTM acima — nunca sobrescreve
          // source/medium/campaign/utm_* (ver docstring de
          // clientOriginSignalPayloadFieldsJs, scripts/lib/shared/client-utm-payload.ts).
          referrer: (document.referrer || "").slice(0, 300),
          click_id: (function () {
            var p = new URLSearchParams(window.location.search);
            if (p.get("gclid")) return "gclid:" + p.get("gclid");
            if (p.get("fbclid")) return "fbclid:" + p.get("fbclid");
            if (p.get("msclkid")) return "msclkid:" + p.get("msclkid");
            return "";
          })(),
          // #8978 (fleet review, achado 1 do #8983): este form POSTa
          // CROSS-ORIGIN pra eia.diar.ia.br — sem credentials:"include"
          // (decisão de escopo), o servidor NUNCA recebe o cookie
          // _dia_vid/_fbc/_fbp via header. window.__DIA_VID__ já foi
          // exposto por renderAnalyticsHead() no <head> (visitorIdBootstrapJs);
          // _fbc/_fbp são lidos direto do document.cookie desta página.
          external_id: window.__DIA_VID__ || "",
          fbc: (function () { try { var m = String(document.cookie || "").match(/(?:^|; )_fbc=([^;]+)/); return m ? m[1] : ""; } catch (e) { return ""; } })(),
          fbp: (function () { try { var m = String(document.cookie || "").match(/(?:^|; )_fbp=([^;]+)/); return m ? m[1] : ""; } catch (e) { return ""; } })(),
        };
        if (typeof window.fetch !== "function") {
          // Sem fetch: deixa o form nativo submeter normalmente
          // (progressive enhancement) — ev.preventDefault() já foi chamado,
          // então reenvia.
          form.submit();
          return;
        }
        // #6979 achado 1: aborta o fetch depois de SIGNUP_FORM_FETCH_TIMEOUT_MS
        // e cai no MESMO .catch() de erro de rede abaixo (mesma mensagem,
        // botão reabilitado) — nunca deixa "Enviando…" pendurado pra sempre.
        var timeoutId = null;
        var controller = typeof window.AbortController === "function" ? new window.AbortController() : null;
        if (controller) {
          timeoutId = setTimeout(function () {
            controller.abort();
          }, 12000);
        }
        var fetchOpts = {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        };
        if (controller) fetchOpts.signal = controller.signal;
        window
          .fetch(form.getAttribute("action"), fetchOpts)
          .then(function (res) {
            if (timeoutId) clearTimeout(timeoutId);
            return res.json().then(
              function (d) {
                return { status: res.status, body: d };
              },
              function () {
                return { status: res.status, body: null };
              },
            );
          })
          .then(function (r) {
            if (r.status === 200 && r.body && r.body.ok) {
              // #7358: evento de conversão pro GTM — só no sucesso REAL do
              // cadastro, com o e-mail já validado acima.
              try { window.dataLayer = window.dataLayer || []; window.dataLayer.push({ event: "signedUp", eventProps: { email: email, event_id: r.body.event_id } }); } catch (e) {}
              form.reset();
              setStatus(r.body.confirm === false ? "Pronto! Sua assinatura já está valendo." : "Pronto! Confira seu e-mail pra confirmar a assinatura.", true);
              // #6979 achado 4: mesmo tratamento de sucesso de /assinar —
              // desabilita E esconde os campos, não só o botão.
              var fields = form.querySelectorAll("input, button");
            for (var i = 0; i < fields.length; i++) fields[i].disabled = true;
            var blocks = form.children;
            for (var j = 0; status && j < blocks.length; j++) {
              if (blocks[j] !== status) blocks[j].style.display = "none";
            }
            if (status && status.focus) {
              status.setAttribute("tabindex", "-1");
              status.style.outline = "none";
              status.focus({ preventScroll: true });
              if (document.activeElement === status) status.setAttribute("aria-live", "off");
            }
            if (status && status.scrollIntoView) status.scrollIntoView({ behavior: "smooth", block: "center" });
            } else if (r.status === 429) {
              setStatus("Muitas tentativas. Tente de novo mais tarde.", false);
              if (btn) btn.disabled = false;
            } else if (r.status === 503) {
              setStatus("Cadastro indisponível agora. Tente de novo em instantes.", false);
              if (btn) btn.disabled = false;
            } else {
              setStatus("Não deu pra assinar agora. Confira o e-mail e tente de novo.", false);
              if (btn) btn.disabled = false;
            }
          })
          .catch(function () {
            if (timeoutId) clearTimeout(timeoutId);
            setStatus("Erro de conexão. Tente de novo.", false);
            if (btn) btn.disabled = false;
          });
      });
    }

    var forms = document.querySelectorAll("form.signup");
    for (var i = 0; i < forms.length; i++) wireSignupForm(forms[i]);
  })();
  