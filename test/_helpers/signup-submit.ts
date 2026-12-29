/** Roda um script de cadastro publicado, sem rede (#17714, #17735). */
import vm from "node:vm";
import { El, parseForm } from "./signup-mini-dom.ts";

/** Cadastra pelo script dado e devolve o form, o POST e o dataLayer. */
export async function submitSignup(formHtml: string, js: string, email?: string) {
  const form = parseForm(formHtml);
  if (email !== undefined) form.querySelector('input[name="email"]')!.value = email;
  const sent: Array<{ url: string; body: Record<string, unknown> }> = [];
  El.focused = null;
  const fetch = async (url: string, opts: { body: string }) => {
    sent.push({ url, body: JSON.parse(opts.body) });
    return { status: 200, json: async () => ({ ok: true, confirm: false, event_id: "ev-1" }) };
  };
  const document = {
    cookie: "_fbc=fbc-1; _fbp=fbp-1",
    referrer: "https://exemplo.test/",
    querySelectorAll: () => [form],
    get activeElement() {
      return El.focused;
    },
  };
  const window: Record<string, unknown> = {
    fetch,
    __DIA_VID__: "vid-1",
    location: { search: "?utm_source=x&gclid=g1", hostname: "diar.ia.br" },
  };
  // Contexto sem `crypto`: cobre o navegador sem `crypto.subtle`.
  vm.runInNewContext(js, { window, document, URLSearchParams, setTimeout: () => 0, clearTimeout() {} });
  form.listeners.submit({ preventDefault() {} });
  await new Promise((r) => setImmediate(r));
  const dataLayer = JSON.parse(JSON.stringify(window.dataLayer ?? [])) as Array<{
    event: string;
    eventProps: Record<string, unknown>;
  }>;
  return { form, sent, dataLayer, tracked: JSON.stringify({ sent, dataLayer }) };
}
