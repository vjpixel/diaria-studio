/**
 * Regressão #16402 — destaque que fica por falta de candidato não entrava na
 * comparação de assunto, e o substituto de outro slot podia repetir a história
 * dele sem aviso.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  planUnreadableHighlightFallback,
  sameStorySignal,
  type PrimarySourceStatus,
} from "../scripts/lib/diaria/unreadable-highlight-fallback.ts";

const LONG = "Resumo longo o bastante para contar como fonte lida pelo Stage 1, com mais de sessenta caracteres.";
const art = (url: string, title: string, extra: Record<string, unknown> = {}) => ({
  url,
  title,
  summary: LONG,
  verify_verdict: "accessible",
  ...extra,
});
const wrap = (a: Record<string, unknown>) => ({ url: a.url, article: a });

const KEPT = art("https://a.example.com/openai-equipe", "OpenAI demite equipe de segurança do ChatGPT", { negative_impact: true });
const OTHER = art("https://b.example.org/nvidia-chip", "Nvidia apresenta chip para treinar modelos");
const READ = art("https://c.example.net/anvisa", "Anvisa regula software médico com inteligência artificial");
const REPEAT = art("https://d.example.info/openai-crise", "OpenAI demite equipe de segurança do ChatGPT após crise");
const DISTINCT = art("https://e.example.dev/petrobras-poco", "Petrobras usa modelo próprio para prever falha em poço");

const blocked = (destaque: number, url: string): PrimarySourceStatus => ({ destaque, url, status: "blocked", erro: "HTTP 403" });

function plan(order: Record<string, unknown>[]) {
  const data = {
    highlights: order.map((a, i) => ({ rank: i + 1, url: a.url, article: a })),
    runners_up: [REPEAT, DISTINCT].map(wrap),
    lancamento: [],
    radar: [],
    use_melhor: [],
    video: [],
  };
  const manifest = order.map((a, i) =>
    a === READ ? { destaque: i + 1, url: a.url as string, status: "ok" as const, words: 900 } : blocked(i + 1, a.url as string),
  );
  return planUnreadableHighlightFallback({ capped: data, approved: data, manifest, extras: [], sourcesDir: "/x" });
}

describe("planUnreadableHighlightFallback — destaque mantido sem candidato (#16402)", () => {
  it("premissa: o 1º candidato repete o destaque que fica", () => {
    assert.ok(sameStorySignal(wrap(KEPT), wrap(REPEAT)));
  });

  it("sem candidato antes: o slot seguinte compara com o destaque mantido", () => {
    const [first, second] = plan([KEPT, OTHER, READ]);
    assert.equal(first.action, "no_candidate");
    assert.equal(second.action, "replaced");
    if (second.action !== "replaced") return;
    assert.equal(second.replacement.url, DISTINCT.url);
    assert.equal(second.same_story, undefined);
  });

  it("ordem inversa: o slot decidido antes também compara com quem acabou ficando", () => {
    const [first, second] = plan([OTHER, KEPT, READ]);
    assert.equal(second.action, "no_candidate");
    assert.equal(first.action, "replaced");
    if (first.action !== "replaced") return;
    assert.equal(first.replacement.url, DISTINCT.url);
    assert.equal(first.same_story, undefined);
  });
});
