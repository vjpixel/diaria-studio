/**
 * #16732: receita de prompt não monta comando de shell com título, URL ou texto
 * livre entre aspas duplas (ou sem aspas), nem com crase dentro de aspas duplas.
 * O valor entra por arquivo (`--<flag>-file`, `--in`, `< arquivo`).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve, win32 } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const SCOPE = [".claude/agents", ".claude/skills", "hermes/skills", "context"];

/** Achado aceito, por arquivo e trecho da linha. Entrada sem achado reprova. */
const ALLOW: { file: string; contains: string; why: string }[] = [
  {
    file: "hermes/skills/hermes-diaria-continuo/SKILL.md",
    contains: "printf '%s' \"Implemente a issue #N",
    why: "{owner}/{repo} são os literais do gh api dentro de um prompt fixo; não há valor de terceiro.",
  },
  // `gh` não lê título de arquivo; o título é o da PR que a própria rodada abriu.
  ...["diaria-develop", "diaria-overnight"].map((s) => ({
    file: `.claude/skills/${s}/SKILL.md`,
    contains: "--subject '{título} (#NNNN)'",
    why: "gh pr merge --subject não tem forma por arquivo.",
  })),
  // Texto escrito por nós e aprovado pelo editor; o script não tem opção por arquivo.
  ...(
    [
      ["diaria-clarice-envio", "{assunto do ciclo}", "assunto do ciclo, nosso."],
      ["diaria-clarice-novos", "{ASSUNTO}", "assunto da edição mensal, nosso."],
      ["diaria-manual-bolso", "{o que a pessoa leva", "frase do guia, nossa."],
      ["diaria-manual-bolso", "{assunto aprovado}", "assunto aprovado, nosso."],
    ] as const
  ).map(([s, contains, why]) => ({ file: `.claude/skills/${s}/SKILL.md`, contains, why })),
];

const DANGEROUS =
  /(url|link|t[ií]tul|title|texto|motivo|reason|mensagem|message|^nota\b|note|evid|pergunta|resposta|resumo|summary|assunto|subject|nome|pedido|request|descri|sender|remetente|aprovados|stderr|trecho|conte[uú]do|^o que |meta_description)/i;
/** Placeholder cujo valor é nosso: caminho, data, número, slug, SHA, id e URL que nós geramos. */
const OURS =
  /^[A-Z_]*DIR$|^AAMM(DD)?$|slug|sha|_path$|\.(json|md|txt)$|_at$|_id$|_count$|^(newsletter|edition|whatsapp|published|studio)_url$|^conte[uú]do$|^(tamanho|size)|^nome$/i;
const FREE_TEXT_FLAGS = /^(reason|pergunta|resposta|note|evidence|title|message|summary|request|body|subject|texto)$/;
/** Bloco sem linguagem só é shell quando a 1ª linha útil é um comando (o resto é mensagem de gate). */
const COMMAND = /^\s*(npx|gh|git|node|curl|echo|printf|[A-Z_]+=\S+ npx)\s/;

/**
 * Entre aspas simples só o texto copiado de fora (saída de comando, editor,
 * terceiro) é recusado: o apóstrofo dele fecha as aspas. Motivo escrito pelo
 * próprio agent passa.
 */
const COPIED =
  /stderr|^reason$|\bdo JSON\b|resposta|t[ií]tul|title|assunto|subject|sender|remetente|aprovados|pedido|request|selo|trecho|texto d|conte[uú]do|description|^o que /i;

function placeholders(s: string, quote: "" | '"' | "'" = ""): string[] {
  const out: string[] = [];
  for (const m of s.matchAll(/(?<![$\\%])\{([^{}"'\n]{1,80})\}|<([A-Za-zÀ-ú][^<>\n]{1,80})>/g)) {
    const name = (m[1] ?? m[2]).trim();
    if (!OURS.test(name) && (quote === "'" ? COPIED : DANGEROUS).test(name)) out.push(m[0]);
  }
  return out;
}

/** Trechos de um comando shell por tipo de aspas (comentário e heredoc citado ficam fora). */
function shellSegments(src: string): { quote: "" | '"' | "'"; text: string; line: number }[] {
  const segs: { quote: "" | '"' | "'"; text: string; line: number }[] = [];
  let quote = "" as "" | '"' | "'";
  let buf = "";
  let line = 0;
  let start = 0;
  let heredoc: string | null = null;
  const flush = (next: "" | '"' | "'") => {
    if (buf) segs.push({ quote, text: buf, line: start });
    buf = "";
    quote = next;
    start = line;
  };
  for (const raw of src.split("\n")) {
    if (heredoc !== null) {
      if (raw.trim() === heredoc) heredoc = null;
      line++;
      continue;
    }
    for (let i = 0; i < raw.length; i++) {
      const c = raw[i];
      if (c === "\\" && quote !== "'") {
        buf += c + (raw[++i] ?? "");
      } else if (quote === "" && c === "#" && (i === 0 || /\s/.test(raw[i - 1]))) {
        break;
      } else if (quote === "" && (c === '"' || c === "'")) {
        flush(c);
      } else if (c === quote) {
        flush("");
      } else {
        buf += c;
      }
    }
    const h = raw.match(/<<-?\s*(['"])(\w+)\1/);
    if (h) heredoc = h[2];
    if (quote === "") flush("");
    else buf += "\n";
    line++;
  }
  flush("");
  return segs;
}

export interface Finding {
  line: number;
  rule: "crase" | "placeholder" | "texto-livre" | "echo" | "js";
  text: string;
}

export function lintPrompt(md: string): Finding[] {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const found = new Map<string, Finding>();
  const add = (i: number, rule: Finding["rule"]) => {
    found.set(`${i}:${rule}`, { line: i + 1, rule, text: lines[i].trim() });
  };

  /** Flag seguida de valor, em qualquer linha (bloco ou prosa). */
  const flagValues = (i: number) => {
    for (const m of lines[i].matchAll(/(?<![\w-])--([A-Za-z][\w{}-]*)(?:[ =])("(?:[^"\\]|\\.)*"|'[^']*'|[{<][^{}<>\n]*[}>])/g)) {
      const [, flag, value] = m;
      // Aspas simples guardam a crase, mas não o apóstrofo de um texto livre.
      if (value.startsWith('"') && /(?<!\\)`/.test(value)) add(i, "crase");
      const single = value.startsWith("'");
      if (placeholders(value, single ? "'" : "").length) add(i, "placeholder");
      if (!single && FREE_TEXT_FLAGS.test(flag) && /\.\.\.|…/.test(value)) add(i, "texto-livre");
    }
  };

  const shellBlock = (from: number, to: number) => {
    for (const s of shellSegments(lines.slice(from, to).join("\n"))) {
      const at = (needle: string) => from + s.line + s.text.slice(0, s.text.indexOf(needle)).split("\n").length - 1;
      if (s.quote === '"' && /(?<!\\)`/.test(s.text)) add(at("`"), "crase");
      for (const p of placeholders(s.text, s.quote)) add(at(p), "placeholder");
    }
  };

  let fence: { lang: string; from: number } | null = null;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(```+|~~~+)\s*([\w-]*)/);
    if (m) {
      if (!fence) {
        fence = { lang: m[2].toLowerCase(), from: i + 1 };
      } else {
        const body = lines.slice(fence.from, i);
        const { lang, from } = fence;
        const first = body.find((l) => l.trim() && !l.trim().startsWith("#")) ?? "";
        if (/^(bash|sh|shell|zsh)$/.test(lang) || (lang === "" && COMMAND.test(first))) {
          shellBlock(from, i);
          body.forEach((l, k) => {
            if (/(^|[\s;&|])(echo|printf)\s.*(\{[^{}"$\n]+\}|<[A-Za-zÀ-ú][^<>\n]*>|\.\.\.)/.test(l)) add(from + k, "echo");
          });
        }
        if (/^(js|javascript)$/.test(lang)) {
          body.forEach((l, k) => {
            if (/(["'`])(?:(?!\1).)*<[A-Za-zÀ-ú][^<>\n]* [^<>\n]*>(?:(?!\1).)*\1/.test(l) && !/<\/|\w=["']/.test(l)) add(from + k, "js");
          });
        }
        fence = null;
      }
      continue;
    }
    flagValues(i);
    if (!fence) {
      for (const span of lines[i].matchAll(/`([^`]+)`/g)) {
        const code = span[1];
        if (!/^\s*(npx|gh|git|node|curl|echo|printf)\s/.test(code)) continue;
        for (const s of shellSegments(code)) if (placeholders(s.text, s.quote).length) add(i, "placeholder");
        if (/^\s*(echo|printf)\s.*(\{[^{}"$]+\}|<[A-Za-zÀ-ú][^<>]*>)/.test(code)) add(i, "echo");
      }
    }
  }
  return [...found.values()].sort((a, b) => a.line - b.line);
}

/** Separador `/` em qualquer SO: a allowlist é escrita assim (#16782). */
const toPosix = (path: string) => path.replace(/\\/g, "/");

const isAllowed = (file: string, text: string) =>
  ALLOW.some((a) => a.file === toPosix(file) && text.includes(a.contains));

function promptFiles(): string[] {
  return SCOPE.flatMap((dir) =>
    readdirSync(join(ROOT, dir), { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".md"))
      .map((f) => toPosix(join(dir, f))),
  );
}

describe("comandos dos prompts sem texto de terceiro (#16732)", () => {
  const all = promptFiles().flatMap((file) =>
    lintPrompt(readFileSync(join(ROOT, file), "utf8")).map((f) => ({ file, ...f })),
  );
  const allowed = (f: (typeof all)[number]) => isAllowed(f.file, f.text);

  it("nenhum achado fora da allowlist", () => {
    assert.deepEqual(all.filter((f) => !allowed(f)).map((f) => `${f.file}:${f.line} [${f.rule}] ${f.text.slice(0, 160)}`), []);
  });

  it("caminho com barra invertida casa com a allowlist (#16782)", () => {
    for (const a of ALLOW) assert.ok(isAllowed(win32.normalize(a.file), a.contains), a.file);
  });

  it("toda entrada da allowlist ainda corresponde a um achado", () => {
    assert.deepEqual(ALLOW.filter((a) => !all.some((f) => f.file === a.file && f.text.includes(a.contains))), []);
  });
});

/** Amostras do texto anterior de cada ponto da issue. */
const OLD: [string, Finding["rule"], string][] = [
  ["swap-destaques", "placeholder", 'x: `npx tsx scripts/swap-destaques.ts --d{N}-url {url} --d{N}-title "{título}"`'],
  ["beehiiv exit history", "echo", "```bash\necho '<resposta CRUA da MCP>' | npx tsx scripts/apply-mcp-exit-history.ts\n```"],
  ["beehiiv engagement", "echo", "```bash\necho '<JSON com {\"engagement\": page1}>' | npx tsx scripts/x.ts\n```"],
  ["beehiiv --title", "texto-livre", "```bash\n  --post-id X --title \"...\" --pages-fetched 1\n```"],
  ["fontes em echo", "echo", '```bash\necho \'[{"name":"...","url":"..."},...]\' | npx tsx scripts/check-source-blocklist.ts\n```'],
  ["título no stage 5", "placeholder", '```bash\nnpx tsx scripts/resolve-edition-url.ts --title "{titulo_d1}"\n```'],
  ["título no fetch", "placeholder", '0. `npx tsx scripts/fetch-test-email.ts --title "{edition_title}"`'],
  ["crase no --reason", "crase", '```bash\n    --action "rode `npx tsx scripts/close-poll.ts` manualmente"\n```'],
  ["crase no --action em prosa", "crase", 'banner `render-halt-banner.ts --action "re-roda `/diaria-3-imagens` para regravar"`'],
  ["crase no printf multilinha", "crase", "```bash\nprintf '%s' \"linha um\nrode `npx tsx scripts/x.ts` e pare\" | x.sh\n```"],
  ["urls posicionais", "placeholder", '```bash\nnpx tsx scripts/verify-accessibility.ts "{url1},{url2},{url3}" "out.json"\n```'],
  ["url sem aspas em prosa", "placeholder", "rode `npx tsx scripts/move-pool-item.ts --url {url} --to radar`"],
  ["url nova", "placeholder", "```bash\nnpx tsx scripts/swap-destaque-link.ts --url {url nova}\n```"],
  ["selo do YouTube", "placeholder", '```bash\nnpx tsx x.ts --record pinned --evidence "{texto do selo lido}"\n```'],
  ["assunto recebido", "placeholder", '```bash\nnpx tsx x.ts \\\n  --subject-received "{SUBJECT_RECEBIDO_DO_GMAIL}"\n```'],
  ["motivo livre", "texto-livre", '`npx tsx scripts/route-issue.ts --track develop --reason "..."`'],
  ["pergunta e resposta", "texto-livre", '`npx tsx scripts/lib/issue-decisions.ts --pergunta "..." --resposta "..."`'],
  ["pedido do editor", "placeholder", '`npx tsx scripts/check-pending-research.ts --request "{o que o editor pediu}"`'],
  ["remetentes", "placeholder", "```bash\nnpx tsx x.ts --senders {APROVADOS_SEPARADOS_POR_VÍRGULA}\n```"],
  ["stderr em aspas simples", "placeholder", "banner `render-halt-banner.ts --reason 'sentinel ilegível: {linha [error] do stderr}'`"],
  ["resposta em aspas simples", "placeholder", "```bash\nnpx tsx x.ts grant --confirmation '{resposta do editor}'\n```"],
  ["texto em javascript", "js", '```javascript\ndocument.execCommand(\'insertText\', false, "<texto do post>");\n```'],
  ["motivo do JSON na mensagem", "placeholder", "`log-event.ts --message 'pr gate bypass: {reason}'`"],
];

describe("o lint pega cada forma antiga (#16732)", () => {
  for (const [name, rule, md] of OLD) {
    it(name, () => {
      assert.ok(lintPrompt(md).some((f) => f.rule === rule), JSON.stringify(lintPrompt(md)));
    });
  }

  it("aceita id, contagem e URL nossa em comando (#16732)", () => {
    const ok = "```bash\nnpx tsx x.ts --id '{message_id}' --n {link_count} --url {newsletter_url}\n```";
    assert.deepEqual(lintPrompt(ok), []);
  });

  it("aceita arquivo, aspas simples, heredoc citado e valor nosso", () => {
    const ok = [
      "```bash",
      "npx tsx scripts/x.ts --title-file {EDITION_DIR}/_internal/title.txt --url-file u.txt --edition {AAMMDD}",
      "npx tsx scripts/y.ts < {EDITION_DIR}/_internal/resposta.json",
      "printf '%s' 'rode `x` e pare'",
      "cat <<'EOF'",
      "rode `x` em {url}",
      "EOF",
      'gh pr merge 1 --match-head-commit {head_sha} --body-file "{EDITION_DIR}/m.md"  # {título}',
      "```",
    ].join("\n");
    assert.deepEqual(lintPrompt(ok), []);
  });
});
