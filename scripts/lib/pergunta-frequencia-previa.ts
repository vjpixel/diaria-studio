/**
 * A prévia do gate 4 parte do HTML neutro (`newsletter-final.html`), que não
 * leva a pergunta de frequência: só o do Kit leva (#16510). Nas edições da
 * janela, a prévia mostra o bloco no topo com uma nota (#16537). Só prévia —
 * nunca aplicar a HTML que será enviado ou publicado.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { renderPerguntaFrequencia } from "./newsletter-render-html.ts";
import { perguntaFrequenciaAtiva, FREQUENCIA_BASE_URL, type PerguntaFrequenciaConfig } from "./pergunta-frequencia.ts";

export const NOTA_PREVIA_FREQUENCIA =
  "Só na prévia: esta edição leva a pergunta abaixo. No e-mail ela entra antes do D1.";

const CONFIG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "platform.config.json");

/** `pergunta_frequencia` do config; ilegível = prévia sem o bloco, com aviso. */
export function lerPerguntaFrequencia(): PerguntaFrequenciaConfig | null {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8")).pergunta_frequencia ?? null;
  } catch (e) {
    console.error(`⚠️  prévia sem a pergunta de frequência: platform.config.json não lido (${(e as Error).message}).`);
    return null;
  }
}

export function adicionarPerguntaNaPrevia(
  html: string,
  edition: string,
  config: PerguntaFrequenciaConfig | null | undefined,
): string {
  if (!perguntaFrequenciaAtiva(edition, config) || html.includes(`${FREQUENCIA_BASE_URL}/`)) return html;
  const bloco =
    `<div style="max-width:600px;margin:0 auto 16px;border:2px dashed #00A0A0;">` +
    `<p style="font-family:sans-serif;font-size:13px;margin:8px 12px;">${NOTA_PREVIA_FREQUENCIA}</p>` +
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0">${renderPerguntaFrequencia(edition)}</table></div>\n`;
  const body = /<body\b[^>]*>/i.exec(html);
  const at = body ? body.index + body[0].length : 0;
  return html.slice(0, at) + bloco + html.slice(at);
}
