// #17649: registro por edição de cada uso da API paga de imagem. Em `.js` porque
// o gemini-image.js roda com `node` puro.
import fs from 'node:fs';
import path from 'node:path';

export const PAID_IMAGE_LEDGER = '_internal/paid-image-usage.jsonl';

/** US$ por imagem de saída (gemini-nano-banana-2.1, Standard). Conferido em
 * https://ai.google.dev/gemini-api/docs/pricing em 29/12/2026. */
export const PAID_IMAGE_COST_USD = { '1K': 0.0336, '2K': 0.0504 };

/** Falha ao gravar não derruba a imagem já paga, mas é gritada no stderr. */
export function appendPaidImageUsage(ledger, { use, target, model, image_size, ok }) {
  const entry = {
    ts: new Date().toISOString(),
    use: use ?? 'manual',
    target,
    model,
    image_size,
    cost_usd: PAID_IMAGE_COST_USD[image_size] ?? PAID_IMAGE_COST_USD['2K'],
    ok,
  };
  try {
    fs.mkdirSync(path.dirname(ledger), { recursive: true });
    fs.appendFileSync(ledger, JSON.stringify(entry) + '\n');
  } catch (e) {
    console.error(`[aviso] uso da API paga NÃO registrado em ${ledger}: ${e.message} — ${JSON.stringify(entry)}`);
  }
}
