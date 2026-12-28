/**
 * #17332: cada consumidor que ranqueia por clique lê o desconto. Sem ele, a
 * ordem de A (6 cliques, 4 de verificador) e B (4) se inverte. Dados inventados.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { caminhoDoDesconto, carregarDesconto, montarDesconto } from "../scripts/lib/desconto-cliques-automaticos.ts";
import { runOneMode } from "../scripts/prep-weekly-twitter.ts";
import { main as publishWeekly } from "../scripts/publish-weekly-social.ts";
import { main as selectLinkedin } from "../scripts/select-linkedin-weekly.ts";
import { buildTopClickedRecent } from "../scripts/build-diaria-dashboard-data.ts";
import { cliquesDoArquivo } from "../scripts/whatsapp-share-report.ts";
import { WHATSAPP_SHARE_UTM } from "../scripts/lib/shared/utm-registry.ts";
import { resolveBoxesForEdition } from "../scripts/select-boxes-by-clicks.ts";

const A = "https://exemplo.invalid/materia-a";
const B = "https://exemplo.invalid/materia-b";
const SABADO = "261205";

function escrever(path: string, conteudo: unknown) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof conteudo === "string" ? conteudo : JSON.stringify(conteudo));
}

/** 4 dos cliques de A são de verificador; B não tem nenhum. */
function artefato(dataDir: string, url = A) {
  escrever(
    caminhoDoDesconto(dataDir),
    montarDesconto({
      geradoEm: "2026-12-28T00:00:00Z",
      nivel: "intermediario",
      marcados: new Set(["r1", "r2", "r3", "r4"]),
      datas: new Map([["100", "2026-11-30"]]),
      cliques: ["r1", "r2", "r3", "r4"].map((key) => ({ edicao: "100", url, key })),
    }),
  );
}

function broadcast(dir: string, clicks: [string, number][]) {
  escrever(join(dir, "100.json"), {
    id: 100,
    subject: "s",
    status: "completed",
    send_at: "2026-11-30T09:00:00Z",
    public_url: "https://diar.ia.br/p/sintetica",
    stats: { recipients: 100, emails_opened: 100 },
    clicks: clicks.map(([url, n]) => ({ url, unique_clicks: n, click_to_delivery_rate: 0, click_to_open_rate: 0 })),
  });
}

/** Raiz com uma edição (D1 = A, D2 = B) e o broadcast dela. */
function raiz() {
  const root = mkdtempSync(join(tmpdir(), "desc-consumidores-"));
  const data = join(root, "data");
  const bloco = (n: number, url: string) =>
    `**DESTAQUE ${n} | MERCADO**\n\n**[Materia ${url.slice(-1).toUpperCase()}](${url})**\n\nCorpo.\n\nPor que isso importa:\n\nExplicação.\n`;
  escrever(join(data, "editions/261130/02-reviewed.md"), `${bloco(1, A)}\n---\n\n${bloco(2, B)}`);
  escrever(join(data, "editions/261130/06-public-images.json"), {
    images: { d1: { url: "https://cdn.invalid/1.jpg" }, d2: { url: "https://cdn.invalid/2.jpg" } },
  });
  broadcast(join(data, "kit-cache/broadcasts"), [[A, 6], [B, 4]]);
  return { root, data };
}

async function saida(fn: () => unknown): Promise<string> {
  const linhas: string[] = [];
  const { log, warn, error } = console;
  console.log = console.warn = console.error = (...a: unknown[]) => void linhas.push(a.map(String).join(" "));
  try {
    await fn();
  } finally {
    Object.assign(console, { log, warn, error });
  }
  return linhas.join("\n");
}

describe("desconto nos consumidores (#17332)", () => {
  it("prep-weekly-twitter", async () => {
    const { data } = raiz();
    const roda = () => runOneMode("clicked", SABADO, join(data, "editions"), data, "11:00", undefined, false, true, true);
    const ordem = async () => {
      let texto = "";
      await saida(async () => void (texto = JSON.stringify((await roda()).posts)));
      return texto.indexOf("Materia B") < texto.indexOf("Materia A");
    };
    assert.equal(await ordem(), false);
    artefato(data);
    assert.equal(await ordem(), true);
  });

  it("publish-weekly-social", async () => {
    const { data } = raiz();
    artefato(data);
    const out = await saida(() =>
      publishWeekly(
        ["--saturday", SABADO, "--mode", "clicked", "--editions-root", join(data, "editions"), "--force-incomplete-week",
          "--force-incomplete-click-data", "--show-ranking"],
        { dataRoot: data },
      ),
    );
    assert.match(out, /\[2\.00%\] Materia A/);
  });

  it("select-linkedin-weekly", async () => {
    const { root, data } = raiz();
    artefato(data);
    const argv = process.argv;
    process.argv = ["node", "x", "--publish-monday", "261207"];
    try {
      await saida(() => selectLinkedin(root));
    } finally {
      process.argv = argv;
    }
    const semana = join(data, "weekly");
    const [ciclo] = readdirSync(semana);
    const json = readFileSync(join(semana, ciclo, "_internal/ln-selection.json"), "utf8");
    assert.ok(json.indexOf("Materia B") < json.indexOf("Materia A"), json);
  });

  it("build-diaria-dashboard-data e whatsapp-share-report", async () => {
    const data = mkdtempSync(join(tmpdir(), "desc-consumidores-"));
    const wa = `https://wa.me?utm_medium=${WHATSAPP_SHARE_UTM.medium}&utm_campaign=261130`;
    artefato(data, wa);
    const csv = join(data, "link-ctr-table.csv");
    escrever(
      csv,
      "date,post_title,anchor,base_url,unique_opens,verified_clicks,unique_verified_clicks,ctr_pct,category,section\n" +
        `2026-11-30,T,x,${wa},100,6,6,6.00,Outro,\n`,
    );
    let painel = "";
    const log = await saida(() => {
      painel = JSON.stringify(buildTopClickedRecent(csv));
      assert.equal(cliquesDoArquivo(csv).get("261130"), 2);
    });
    assert.match(log, /\[painel: mais clicados\] Cliques de verificador/);
    assert.match(painel, /"(total_)?(unique_verified_)?clicks":2\b/);
  });

  it("boxes: a janela de cliques inteira entra descontada no ranking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "desc-consumidores-"));
    const snippets = join(dir, "snippets");
    const boxes = [["a.md", A], ["b.md", B]];
    for (const [f, url] of boxes) escrever(join(snippets, f), `<!-- nome: ${f} -->\n**📚 ${f}**\n\n[Link](${url})`);
    const destaque = (n: number) => `**DESTAQUE ${n} | 🚀**\n\n[T](https://d${n}.invalid)\n\ncorpo`;
    const caixa = ([f, url]: string[]) => `**📚 ${f}**\n\n[Link](${url})`;
    escrever(
      join(dir, "editions/261130/02-reviewed.md"),
      [destaque(1), caixa(boxes[0]), destaque(2), caixa(boxes[1]), destaque(3)].join("\n\n---\n\n"),
    );
    // Edição anterior sem caixa, para a anti-repetição não tirar nenhuma das duas.
    escrever(join(dir, "editions/261201/02-reviewed.md"), "sem caixa\n");
    broadcast(join(dir, "kit"), [[A, 6], [B, 4]]);
    artefato(dir);
    let slot1: string | null = null;
    const out = await saida(() => {
      slot1 = resolveBoxesForEdition({
        aammdd: "261207",
        boxesCfg: { slot0: null, slot1: null, slot2: null, slot3: null },
        autoCfg: { enabled: true, pinnedSlots: new Set(), recentWindow: 3, priorWindow: 3, lastN: 20 },
        editionsDir: join(dir, "editions"),
        postsDir: join(dir, "sem-beehiiv"),
        kitBroadcastsDir: join(dir, "kit"),
        snippetsDir: snippets,
        reservedFiles: new Set(),
        desconto: carregarDesconto(caminhoDoDesconto(dir)),
      }).effective.slot1 ?? null;
    });
    assert.match(out, /4 clique\(s\) por link descontado/);
    assert.equal(slot1, "b.md", out);
  });
});
