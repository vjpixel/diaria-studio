/**
 * #17271: `quiz_*` sai do endereço antes de o pixel da Meta carregar e não vai
 * no `referrer` da inscrição; o resultado segue nos campos do Kit. Roda os
 * scripts inline da própria página, na ordem em que o navegador os rodaria.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const ler = (p: string) => readFileSync(new URL(`../workers/site/public/${p}`, import.meta.url), "utf8");
const AULA = "evento/delegueclaude/index.html";
const PAGINAS = [AULA, "evento/delegueclaude/confirme/index.html", "evento/delegueclaude/confirmado/index.html", "produto/delegueclaude/index.html"];
const QUIZ = "quiz_nivel=avancado&quiz_auto=basico&quiz_sessao=abc12345";
const UTMS = "utm_source=quiz&utm_content=a%20b-quiz-nivel&fbclid=fb1";
const CAMPOS = { "fields[quiz_nivel]": "avancado", "fields[quiz_autoavaliacao]": "basico", "fields[quiz_sessao]": "abc12345" };

const scripts = (html: string) => [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);

function armazem(): Record<string, unknown> {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
}

interface Opcoes {
  sessao?: Record<string, unknown> | null;
  local?: Record<string, unknown> | null;
  semReplace?: boolean;
}

/** Carrega a página: devolve o endereço visto quando o pixel entra e uma função que envia o formulário. */
function abrir(pagina: string, endereco: string, opc: Opcoes = {}) {
  let url = new URL(endereco);
  const noPixel: string[] = [];
  const envios: Map<string, string>[] = [];
  const destinos: string[] = [];
  const location = {
    get href() { return url.href; },
    set href(v: string) { destinos.push(v); },
    get search() { return url.search; },
    get pathname() { return url.pathname; },
    get hostname() { return url.hostname; },
    get hash() { return url.hash; },
  };
  const ouvintes: Record<string, (e: unknown) => void> = {};
  const campo = (value = "") => ({ value, hidden: false, textContent: "", focus() {}, addEventListener() {}, setAttribute() {}, removeAttribute() {} });
  const elementos: Record<string, ReturnType<typeof campo>> = { nome: campo("Fulana Teste"), email: campo("fulana@example.com"), whatsapp: campo("(11) 91234-5678") };
  const form = {
    ...campo(),
    action: "https://app.kit.com/forms/1/subscriptions",
    checkValidity: () => true,
    reportValidity: () => true,
    addEventListener: (t: string, f: (e: unknown) => void) => void (ouvintes[t] = f),
    querySelector: (s: string) => elementos[s.slice(1)] ?? campo(),
  };
  const document = {
    cookie: "",
    referrer: "",
    createElement: () => ({}),
    getElementsByTagName: () => [{ parentNode: { insertBefore: () => void noPixel.push(url.href) } }],
    getElementById: (id: string) => (id === "inscricao" ? form : (elementos[id] ??= campo())),
    querySelector: () => campo(),
    querySelectorAll: () => [],
    addEventListener() {},
  };
  class Dados extends Map<string, string> {
    constructor() { super(); }
  }
  const janela: Record<string, unknown> = {
    location, document, URL, URLSearchParams, FormData: Dados,
    navigator: { userAgent: "" },
    history: {
      state: null,
      replaceState: (_s: unknown, _t: string, u: string) => {
        if (opc.semReplace) throw new Error("SecurityError");
        url = new URL(u, url);
      },
    },
    setTimeout: (f: () => void) => f(),
    addEventListener() {},
    fetch: (_a: string, o: { body: Map<string, string> }) => {
      envios.push(o.body);
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    },
  };
  // `null` = navegador que recusa o storage: o acesso à propriedade lança.
  for (const [nome, dado] of [["sessionStorage", opc.sessao], ["localStorage", opc.local]] as const) {
    if (dado === null) Object.defineProperty(janela, nome, { get: () => { throw new Error("SecurityError"); } });
    else janela[nome] = dado ?? armazem();
  }
  janela.window = janela;
  vm.createContext(janela);
  for (const s of scripts(ler(pagina))) vm.runInContext(s, janela);
  return {
    noPixel,
    final: () => url.href,
    async enviar() {
      ouvintes.submit({ preventDefault() {} });
      await new Promise((r) => setImmediate(r));
      assert.equal(envios.length, 1, "o formulário não foi enviado");
      return { dados: envios[0], destino: destinos[0] };
    },
  };
}

const doQuiz = (d: Map<string, string>) => Object.fromEntries([...d].filter(([k]) => k.startsWith("fields[quiz_")));
const link = (pagina: string) => `https://diar.ia.br/${pagina.replace(/\/?index\.html$/, "")}?${UTMS}&${QUIZ}`;

describe("#17271: quiz fora do endereço", () => {
  for (const pagina of PAGINAS) {
    it(`${pagina}: o endereço já está limpo quando o pixel entra, com o resto intacto`, () => {
      const { noPixel, final } = abrir(pagina, link(pagina));
      assert.equal(noPixel.length, 1, "o pixel não carregou");
      assert.equal(new URL(noPixel[0]).search, `?${UTMS}`);
      assert.equal(final(), noPixel[0]);
    });
  }

  it("a inscrição leva o resultado nos campos, sem quiz_* no referrer nem no /confirme", async () => {
    const { dados, destino } = await abrir(AULA, link(AULA)).enviar();
    assert.deepEqual(doQuiz(dados), CAMPOS);
    assert.doesNotMatch(dados.get("referrer") ?? "quiz_", /quiz_(nivel|auto|sessao)/);
    assert.match(dados.get("referrer") ?? "", /utm_source=quiz&.*fbclid=fb1/);
    assert.equal(destino, `/evento/delegueclaude/confirme?${UTMS}`);
  });

  it("recarregar a aba (endereço já limpo) mantém o resultado do link", async () => {
    const sessao = armazem();
    const primeira = abrir(AULA, link(AULA), { sessao });
    const { dados } = await abrir(AULA, primeira.final(), { sessao }).enviar();
    assert.deepEqual(doQuiz(dados), CAMPOS);
  });

  it("sem storage (modo privado) a inscrição sai com o resultado do link", async () => {
    const pag = abrir(AULA, link(AULA), { sessao: null, local: null });
    assert.equal(new URL(pag.noPixel[0]).search, `?${UTMS}`);
    const { dados } = await pag.enviar();
    assert.deepEqual(doQuiz(dados), CAMPOS);
  });

  it("se o replaceState falhar, o referrer ainda sai sem quiz_*", async () => {
    const { dados } = await abrir(AULA, link(AULA), { semReplace: true }).enviar();
    assert.deepEqual(doQuiz(dados), CAMPOS);
    assert.doesNotMatch(dados.get("referrer") ?? "quiz_", /quiz_(nivel|auto|sessao)/);
  });
});
