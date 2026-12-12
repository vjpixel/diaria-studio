/**
 * test/serie-vertical-15382.test.ts (#15382)
 *
 * Skill `/diaria-serie-vertical`: o episódio da série ("IA em 1 minuto") sai
 * com a versão certa em cada rede. Episódio #2 (11/12/2026, #15310): a versão
 * TikTok foi para todos os destinos da rota de corte e o YouTube precisou de
 * script avulso. Estes testes travam a resolução do episódio (tema pelo
 * índice da pasta, maior V por rede, extensão repetida do Premiere, variante
 * "- link" da sequência), o mapa `--video-for` e a validação do preset.
 * Sem rede e sem disco.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  captionsMissing,
  ctaExpired,
  defaultEpisodeDate,
  episodeSrts,
  nextEpisodeNumber,
  normalizeTema,
  parseEpisodeIndex,
  parseSeriePreset,
  pickSerieExports,
  planSerieEpisode,
  shellJoin,
  type SeriePreset,
} from "../scripts/lib/diaria/serie-vertical.ts";

const RAW_PRESET = {
  nome: "IA em 1 minuto",
  pasta: "CONTEÚDOS/IA EM 1 MINUTO",
  export_prefix: "IA em 1 minuto",
  projeto_prefix: "ia-em-1-minuto",
  horario: "12:00",
  destinos: ["youtube_shorts", "instagram", "facebook:diaria", "facebook:vjpixel", "linkedin_profile", "threads_profile"],
  rede_padrao: "tiktok",
  versoes: { youtube_shorts: "youtube", instagram: "instagram" },
  instagram_author: "vjpixel",
  instagram_collab: ["diar.ia.br"],
  hashtags: ["#IAem1Minuto"],
  cta: { texto: "Aula dia 17/12.", url: "https://diar.ia.br/evento/delegueclaude", valido_ate: "2026-12-17", palavra_instagram: "AULA" },
};

function preset(over: Record<string, unknown> = {}): SeriePreset {
  return parseSeriePreset({ publishing: { series: { "ia-em-1-minuto": { ...RAW_PRESET, ...over } } } }, "ia-em-1-minuto");
}

// Nomes reais da pasta da série em 12/12/2026.
const NAMES = [
  "BR5A8315.MP4",
  "ia-em-1-minuto_1 Skill - legendas.srt",
  "ia-em-1-minuto_1 Skill - link - legendas.srt",
  "ia-em-1-minuto_1 Skill - link.xml",
  "ia-em-1-minuto_1 Skill.xml",
  "ia-em-1-minuto_2 Prompt - legendas.srt",
  "ia-em-1-minuto_2 Prompt - link - legendas.srt",
  "ia-em-1-minuto_2 Prompt.xml",
  "ia-em-1-minuto_5 Alucinacao.xml",
];
const EDITADOS = [
  "IA em 1 minuto_Prompt_Instagram_V1.mp4",
  "IA em 1 minuto_Prompt_Tiktok_V1.mp4",
  "IA em 1 minuto_Prompt_Youtube_V1.mp4",
  "IA em 1 minuto_Skill_Instagram_V1.mp4",
  "IA em 1 minuto_Skill_Youtube_V1.mp4.mp4",
  "IA em 1 minuto_Skill_tiktok_V1.mp4",
  "desktop.ini",
];

const SERIE_DIR = "I:/Meu Drive/diaria-studio-video/CONTEÚDOS/IA EM 1 MINUTO";
const CORTE_DIR = "C:/repo/data/cortes/ia-em-1-minuto-2";

describe("serie-vertical (#15382): índice da pasta", () => {
  it("tema = trecho antes do 1º ' - ', variantes da sequência não criam tema novo", () => {
    const idx = parseEpisodeIndex(NAMES, "ia-em-1-minuto");
    assert.deepEqual([...idx.entries()].sort(), [[1, "Skill"], [2, "Prompt"], [5, "Alucinacao"]]);
  });

  it("dois temas no mesmo N: só aquele episódio fica ambíguo (null), os outros seguem", () => {
    const idx = parseEpisodeIndex(["ia-em-1-minuto_3 Tokens.xml", "ia-em-1-minuto_3 Modelo.xml", ...NAMES], "ia-em-1-minuto");
    assert.equal(idx.get(3), null);
    assert.equal(idx.get(2), "Prompt");
    const names = ["ia-em-1-minuto_3 Tokens.xml", "ia-em-1-minuto_3 Modelo.xml", ...NAMES];
    assert.throws(() => planSerieEpisode({ preset: preset(), episodio: 3, serieDir: SERIE_DIR, names, editadosNames: EDITADOS, date: "261213", at: "12:00", corteDir: CORTE_DIR }), /dois temas/);
    assert.equal(planSerieEpisode({ preset: preset(), episodio: 2, serieDir: SERIE_DIR, names, editadosNames: EDITADOS, date: "261211", at: "12:00", corteDir: CORTE_DIR }).tema, "Prompt");
  });

  it("zero à esquerda: o índice e as legendas leem _03 como 3", () => {
    const names = ["ia-em-1-minuto_03 Tokens.xml", "ia-em-1-minuto_03 Tokens - legendas.srt"];
    assert.equal(parseEpisodeIndex(names, "ia-em-1-minuto").get(3), "Tokens");
    assert.deepEqual(episodeSrts(names, "ia-em-1-minuto", 3), ["ia-em-1-minuto_03 Tokens - legendas.srt"]);
  });

  it("legendas do episódio: a principal antes da variante", () => {
    assert.deepEqual(episodeSrts(NAMES, "ia-em-1-minuto", 2), [
      "ia-em-1-minuto_2 Prompt - legendas.srt",
      "ia-em-1-minuto_2 Prompt - link - legendas.srt",
    ]);
  });

  it("tema casa sem acento e sem caixa", () => {
    assert.equal(normalizeTema("Alucinação"), normalizeTema("alucinacao"));
  });
});

describe("serie-vertical (#15382): exports por rede", () => {
  it("aceita .mp4.mp4 e rede em minúscula (episódio #1)", () => {
    const { picked, ambiguous } = pickSerieExports(EDITADOS, "IA em 1 minuto", "Skill");
    assert.equal(picked.youtube?.file, "IA em 1 minuto_Skill_Youtube_V1.mp4.mp4");
    assert.equal(picked.tiktok?.file, "IA em 1 minuto_Skill_tiktok_V1.mp4");
    assert.equal(picked.instagram?.file, "IA em 1 minuto_Skill_Instagram_V1.mp4");
    assert.deepEqual(ambiguous, {});
  });

  it("vale o maior V; empate no maior V é ambíguo", () => {
    const names = ["IA em 1 minuto_Tokens_Youtube_V1.mp4", "IA em 1 minuto_Tokens_Youtube_V2.mp4", "IA em 1 minuto_Tokens_Tiktok_V2.mp4", "IA em 1 minuto_Tokens_TikTok_V2.mp4.mp4"];
    const { picked, ambiguous } = pickSerieExports(names, "IA em 1 minuto", "Tokens");
    assert.equal(picked.youtube?.version, 2);
    assert.equal(picked.tiktok, undefined);
    assert.equal(ambiguous.tiktok?.length, 2);
  });

  it("export de outro tema não entra", () => {
    const { picked } = pickSerieExports(EDITADOS, "IA em 1 minuto", "Tokens");
    assert.deepEqual(picked, {});
  });
});

describe("serie-vertical (#15382): plano do episódio", () => {
  it("episódio #2: YouTube e Instagram com versão própria, TikTok como --video dos demais", () => {
    const plan = planSerieEpisode({ preset: preset(), episodio: 2, serieDir: SERIE_DIR, names: NAMES, editadosNames: EDITADOS, date: "261211", at: "12:00", corteDir: CORTE_DIR });
    assert.equal(plan.slug, "ia-em-1-minuto-2");
    assert.equal(plan.tema, "Prompt");
    assert.deepEqual(plan.missing, []);
    assert.equal(plan.video, `${CORTE_DIR}/ia-em-1-minuto-2--tiktok.mp4`);
    assert.deepEqual(plan.videoFor, {
      youtube_shorts: `${CORTE_DIR}/ia-em-1-minuto-2--youtube.mp4`,
      instagram: `${CORTE_DIR}/ia-em-1-minuto-2--instagram.mp4`,
    });
    // As cópias saem da pasta da série para a do corte (o timer do 300 só lê data/, #15322).
    assert.deepEqual(plan.copies.map((c) => [c.rede, c.from.split("/").pop(), c.to.split("/").pop()]), [
      ["instagram", "IA em 1 minuto_Prompt_Instagram_V1.mp4", "ia-em-1-minuto-2--instagram.mp4"],
      ["tiktok", "IA em 1 minuto_Prompt_Tiktok_V1.mp4", "ia-em-1-minuto-2--tiktok.mp4"],
      ["youtube", "IA em 1 minuto_Prompt_Youtube_V1.mp4", "ia-em-1-minuto-2--youtube.mp4"],
    ]);
    const cmd = plan.command;
    const val = (f: string) => cmd[cmd.indexOf(f) + 1];
    assert.equal(val("--corte"), "ia-em-1-minuto-2");
    // Mapa inteiro: destino sem versão própria vai como `default` (apaga entrada antiga do corte.json).
    assert.equal(
      val("--video-for"),
      [
        "facebook:diaria=default",
        "facebook:vjpixel=default",
        `instagram=${CORTE_DIR}/ia-em-1-minuto-2--instagram.mp4`,
        "linkedin_profile=default",
        "threads_profile=default",
        `youtube_shorts=${CORTE_DIR}/ia-em-1-minuto-2--youtube.mp4`,
      ].join(","),
    );
    assert.equal(val("--instagram-author"), "vjpixel");
    assert.equal(val("--instagram-collab"), "diar.ia.br");
    assert.equal(val("--captions-file"), `${CORTE_DIR}/serie-captions.json`);
    assert.equal(val("--youtube-comment-file"), `${CORTE_DIR}/serie-youtube-comment.txt`);
    assert.equal(val("--only"), RAW_PRESET.destinos.join(","));
    assert.equal(val("--title"), "{TITULO}");
    assert.ok(!cmd.includes("--publish"), "o comando é o plano (dry-run), nunca publica");
  });

  it("export ausente: missing, sem fallback silencioso", () => {
    const editados = EDITADOS.filter((n) => !n.includes("Prompt_Youtube"));
    const plan = planSerieEpisode({ preset: preset(), episodio: 2, serieDir: SERIE_DIR, names: NAMES, editadosNames: editados, date: "261211", at: "12:00", corteDir: CORTE_DIR });
    assert.deepEqual(plan.missing, ["youtube"]);
    assert.equal(plan.videoFor["youtube_shorts"], undefined);
  });

  it("--aceitar-faltantes: destino sem versão cai na rede padrão e fica listado", () => {
    const editados = EDITADOS.filter((n) => !n.includes("Prompt_Youtube"));
    const plan = planSerieEpisode({ preset: preset(), episodio: 2, serieDir: SERIE_DIR, names: NAMES, editadosNames: editados, date: "261211", at: "12:00", corteDir: CORTE_DIR, acceptMissing: true });
    assert.deepEqual(plan.missing, []);
    assert.deepEqual(plan.fallbackToDefault, ["youtube_shorts"]);
    // Regressão do review da PR #15388: o fallback precisa apagar a versão própria antiga
    // gravada no corte.json por um dry-run anterior, senão o timer publica a cópia rejeitada.
    const cmd = plan.command;
    assert.match(cmd[cmd.indexOf("--video-for") + 1]!, /(^|,)youtube_shorts=default(,|$)/);
  });

  it("rede padrão ausente nunca tem fallback", () => {
    const editados = EDITADOS.filter((n) => !n.includes("Prompt_Tiktok"));
    const plan = planSerieEpisode({ preset: preset(), episodio: 2, serieDir: SERIE_DIR, names: NAMES, editadosNames: editados, date: "261211", at: "12:00", corteDir: CORTE_DIR, acceptMissing: true });
    assert.deepEqual(plan.missing, ["tiktok"]);
  });

  it("episódio sem .xml/.srt na pasta lança", () => {
    assert.throws(() => planSerieEpisode({ preset: preset(), episodio: 9, serieDir: SERIE_DIR, names: NAMES, editadosNames: EDITADOS, date: "261211", at: "12:00", corteDir: CORTE_DIR }), /episódio 9 sem/);
  });

  it("shellJoin põe aspas em caminho com espaço", () => {
    assert.equal(shellJoin(["--video", "I:/Meu Drive/x.mp4", "--at", "12:00"]), '--video "I:/Meu Drive/x.mp4" --at 12:00');
  });
});

describe("serie-vertical (#15382): defaults", () => {
  it("próximo episódio = maior N registrado + 1", () => {
    // O CLI passa só os autorizados (publish_confirmed_at): o abortado no gate não conta.
    assert.equal(nextEpisodeNumber(["ia-em-1-minuto-1", "ia-em-1-minuto-2", "guia-261112", "ia-em-1-minuto-10x"], preset()), 3);
    assert.equal(nextEpisodeNumber([], preset()), 1);
  });

  it("data: hoje se faltam 30 min para o horário, senão amanhã (BRT)", () => {
    // 12/12/2026 10:00 BRT = 13:00Z
    assert.equal(defaultEpisodeDate(new Date("2026-12-12T13:00:00Z"), "12:00"), "261212");
    // 10:45 BRT: falta menos de 90 min
    assert.equal(defaultEpisodeDate(new Date("2026-12-12T13:45:00Z"), "12:00"), "261213");
    // episódio anterior já agendado para hoje: vai para amanhã
    assert.equal(defaultEpisodeDate(new Date("2026-12-12T12:00:00Z"), "12:00", "261212"), "261213");
    // anterior no futuro (agendado para amanhã): dia seguinte a ele
    assert.equal(defaultEpisodeDate(new Date("2026-12-12T12:00:00Z"), "12:00", "261213"), "261214");
    // 31/12 23:00 BRT vira o ano
    assert.equal(defaultEpisodeDate(new Date("2027-01-01T02:00:00Z"), "12:00"), "270101");
  });

  it("CTA vence depois de valido_ate", () => {
    assert.equal(ctaExpired(preset(), "261217"), false);
    assert.equal(ctaExpired(preset(), "261218"), true);
    assert.equal(ctaExpired(preset({ cta: null }), "261218"), null);
  });
});

describe("serie-vertical (#15382): preset", () => {
  it("versão para destino fora de destinos é recusada", () => {
    assert.throws(() => preset({ versoes: { x: "youtube" } }), /destino fora de destinos/);
  });

  it("rede desconhecida é recusada", () => {
    assert.throws(() => preset({ rede_padrao: "kwai" }), /rede_padrao/);
  });

  it("série ausente cita as conhecidas", () => {
    assert.throws(() => parseSeriePreset({ publishing: { series: { outra: {} } } }, "ia-em-1-minuto"), /conhecidas: outra/);
  });

  it("o preset do platform.config.json valida", () => {
    const cfg = JSON.parse(readFileSync(new URL("../platform.config.json", import.meta.url), "utf8"));
    const p = parseSeriePreset(cfg, "ia-em-1-minuto");
    assert.equal(p.rede_padrao, "tiktok");
    assert.deepEqual(p.versoes, { youtube_shorts: "youtube", instagram: "instagram" });
    assert.equal(p.instagram_author, "vjpixel");
  });
});

describe("serie-vertical (#15382): skill", () => {
  const skill = readFileSync(new URL("../.claude/skills/diaria-serie-vertical/SKILL.md", import.meta.url), "utf8");

  it("resolve o episódio pelo script e publica pela rota de corte com vídeo por destino", () => {
    assert.match(skill, /npx tsx scripts\/serie-vertical\.ts/);
    assert.match(skill, /--copiar/);
    assert.match(skill, /publish-shorts\.ts --corte \{slug\} --publish --confirm-publish \{AAMMDD\}/);
    assert.match(skill, /--video-for/);
    assert.match(skill, /--mark instagram=/);
    assert.match(skill, /video-publish-registry-status\.ts --corte \{slug\}/);
  });

  it("gate único antes do --publish e sem encadear outra skill", () => {
    assert.match(skill, /Gate único do editor/);
    assert.match(skill, /\*\*não encadeia\*\*/);
  });
});

describe("serie-vertical (#15382): legendas por destino", () => {
  it("destino sem legenda própria é listado (cairia na genérica sem CTA)", () => {
    assert.deepEqual(captionsMissing(preset(), { "facebook:diaria": "x", instagram: "y", youtube_shorts: "z", linkedin_profile: "  " }), [
      "facebook:vjpixel",
      "linkedin_profile",
      "threads_profile",
    ]);
    assert.deepEqual(captionsMissing(preset(), null), RAW_PRESET.destinos);
  });
});
