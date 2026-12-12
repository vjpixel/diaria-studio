/**
 * workers/artigos/src/preferencias-page.ts (#14537, fatia 2)
 *
 * HTML da central de preferências dos e-mails do apoio (e da edição diária,
 * quando `PREF_DIARIA_ATIVA` a mostra, #15389/#15436): o formulário (uma
 * caixa por e-mail, marcada = "quero receber") e a tela de erro. Mesmo estilo
 * mínimo de `voto-tema-page.ts`: sem framework, CSS inline, `noindex`.
 */
import {
  APOIO_EMAIL_KIND_INFO,
  visibleApoioEmailKinds,
  type ApoioEmailKind,
} from "../../../scripts/lib/shared/apoio-preferencias.ts";

function htmlEscape(s: string): string {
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
  h1 { font-size: 1.5rem; margin: 0 0 4px; }
  .sub { color: #6b6558; margin: 0 0 24px; }
  .opcao { display: flex; gap: 12px; align-items: flex-start; border: 1px solid var(--rule); border-radius: 10px; padding: 14px 16px; margin-bottom: 12px; cursor: pointer; }
  .opcao input { margin-top: 5px; width: 18px; height: 18px; accent-color: var(--teal); flex: none; }
  .opcao span { display: block; color: #6b6558; font-size: 0.9rem; }
  .cta { display: inline-block; background: var(--teal); color: #fff; padding: 12px 22px; border-radius: 8px; font-weight: 600; border: none; font-size: 1rem; cursor: pointer; margin-top: 8px; }
  .salvo { background: #eafafa; border: 1px solid var(--teal); padding: 10px 14px; border-radius: 8px; margin-bottom: 20px; font-size: 0.95rem; }
  .nota { color: #6b6558; font-size: 0.85rem; margin-top: 24px; }
  .erro { background: #fdeceb; border: 1px solid #e08a80; padding: 16px; border-radius: 8px; }
`;

function shell(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="pt-br">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${htmlEscape(title)} · diar.ia.br</title>
<style>${BASE_STYLE}</style>
</head>
<body>
<main>${body}</main>
</body>
</html>`;
}

export interface PreferenciasPageOptions {
  /** E-mail já mascarado (`maskEmail`), nunca o endereço inteiro. */
  emailMascarado: string;
  optouts: readonly ApoioEmailKind[];
  /** Path relativo do POST (`/preferencias?t=...`). */
  actionPath: string;
  /** `true` na resposta do POST: mostra a confirmação acima do formulário. */
  salvo: boolean;
  /** Kinds que a página mostra (`visibleApoioEmailKinds`). Ausente = todos
   *  menos a diária, o estado de antes do #15389. */
  kinds?: readonly ApoioEmailKind[];
}

export function renderPreferenciasPage(opts: PreferenciasPageOptions): string {
  const optouts = new Set(opts.optouts);
  const kinds = opts.kinds ?? visibleApoioEmailKinds({ diariaAtiva: false });
  const caixas = kinds.map((k) => {
    const info = APOIO_EMAIL_KIND_INFO[k];
    const checked = optouts.has(k) ? "" : " checked";
    // `mostrado` diz ao POST quais caixas a pessoa viu (#14679 item 6): só
    // elas viram opt-out quando desmarcadas.
    return `<input type="hidden" name="mostrado" value="${htmlEscape(k)}">
      <label class="opcao"><input type="checkbox" name="receber" value="${htmlEscape(k)}"${checked}>
      <div><strong>${htmlEscape(info.label)}</strong><span>${htmlEscape(info.descricao)}</span></div></label>`;
  }).join("\n");
  // #15436: com a diária visível, a página deixa de ser só dos e-mails do
  // apoio, e a confirmação avisa que o opt-out da diária pode levar um dia:
  // o sync da tag roda às 05:30 (Passo 3f do `brevo-diaria-run.ts`), então a
  // escolha salva depois disso só vale no envio do dia seguinte.
  const comDiaria = kinds.includes("diaria");
  const titulo = comDiaria ? "Seus e-mails da diar.ia.br" : "Seus e-mails do apoio";
  const salvo = opts.salvo
    ? `<div class="salvo">${
        comDiaria
          ? "Escolhas salvas. Elas valem para os próximos envios. Na edição diária, a mudança pode levar até um dia para valer."
          : "Escolhas salvas. Elas valem para os próximos envios."
      }</div>`
    : "";
  return shell(
    titulo,
    `<h1>${htmlEscape(titulo)}</h1>
     <p class="sub">Marque o que você quer receber. Preferências de ${htmlEscape(opts.emailMascarado)}.</p>
     ${salvo}
     <form method="POST" action="${htmlEscape(opts.actionPath)}">
       <input type="hidden" name="enviado" value="1">
       ${caixas}
       <button class="cta" type="submit">Salvar escolhas</button>
     </form>
     <p class="nota">${
       comDiaria
         ? "Seu apoio continua igual, qualquer que seja a escolha. Não use o link de descadastro no fim da diária para parar de recebê-la: ele tira você de todos os e-mails, inclusive os do apoio."
         : "A edição diária não entra aqui: para deixar de recebê-la, use o link de descadastro no fim dela. Seu apoio continua igual, qualquer que seja a escolha."
     }</p>`,
  );
}

export function renderPreferenciasErroPage(mensagem: string): string {
  return shell(
    "Preferências",
    `<h1>Não foi possível abrir suas preferências</h1><div class="erro">${htmlEscape(mensagem)}</div>`,
  );
}
