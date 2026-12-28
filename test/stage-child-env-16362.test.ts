/**
 * #16362: o spawn desassistido (stages e agentes do carrossel) não recebe
 * chaves de publicação, e os scripts de `scripts/` as leem do `.env`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync,readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { askProjectAgent } from "../scripts/lib/claude-agent-call.ts";
import { callClaudeCli } from "../scripts/lib/claude-cli-subprocess.ts";
import { loadDotenvForScript } from "../scripts/lib/stage-child-dotenv.mjs";
import { restrictedChildEnv, stageChildEnv } from "../scripts/lib/stage-child-env.ts";
import { UNATTENDED_STAGE_DENY, runEditionStages } from "../scripts/lib/edition-stage-runner.ts";

const ROOT = resolve(import.meta.dirname, "..");

const PUBLISHER_KEYS = [
  "KIT_API_KEY",
  "KIT_CURSOS_API_KEY",
  "BREVO_API_KEY",
  "BREVO_CLARICE_API_KEY",
  "BEEHIIV_API_KEY",
  "FACEBOOK_PAGE_ACCESS_TOKEN",
  "FB_ACCESS_TOKEN_PERMANENTE",
  "INSTAGRAM_ACCESS_TOKEN",
  "THREADS_ACCESS_TOKEN",
  "LINKEDIN_ACCESS_TOKEN",
  "MAKE_LINKEDIN_WEBHOOK_URL",
  "BUFFER_ACCESS_TOKEN",
  "YOUTUBE_REFRESH_TOKEN",
  "GOOGLE_CLIENT_SECRET",
  "GOOGLE_ADS_SERVICE_ACCOUNT_JSON",
  "STRIPE_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "POLL_SECRET",
  "ADMIN_SECRET",
  "R2_BACKUP_SECRET_ACCESS_KEY",
  "DOPPLER_MCP_TOKEN",
  "UMA_CHAVE_FUTURA_TOKEN",
];
const KEPT = ["PATH", "CLARICE_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_MAX_OUTPUT_TOKENS", "DIARIA_X", "SSH_AUTH_SOCK"];
const fakeEnv = () => Object.fromEntries([...PUBLISHER_KEYS, ...KEPT].map((k) => [k, "v"]));

describe("ambiente do spawn (#16362)", () => {
  it("chaves de publicação não passam; login, MCP clarice e config passam", () => {
    const child = stageChildEnv(fakeEnv());
    assert.deepEqual(PUBLISHER_KEYS.filter((k) => k in child), []);
    assert.deepEqual(KEPT.filter((k) => !(k in child)), []);
    assert.match(child.NODE_OPTIONS ?? "", /--import=file:.*stage-child-dotenv\.mjs/);
    assert.equal("CLARICE_API_KEY" in restrictedChildEnv(fakeEnv()), false);
  });

  it("runEditionStages spawna sem chaves e com o settings restrito", () => {
    const dir = mkdtempSync(join(tmpdir(), "stage-env-"));
    try {
      let env: NodeJS.ProcessEnv = {};
      let args: string[] = [];
      runEditionStages({
        aammdd: "260101",
        editionDir: dir,
        repoRootAbs: dir,
        resolveClaudeBin: () => "claude",
        env: fakeEnv(),
        syncedPlugins: [],
        execFn: ((_bin: string, a: string[], o: { env: NodeJS.ProcessEnv }) => {
          args = a;
          env = o.env;
          throw new Error("fim");
        }) as never,
        assertSentinelFn: () => ({ ok: false, reason: "sentinel_missing" }) as never,
      });
      assert.deepEqual(PUBLISHER_KEYS.filter((k) => k in env), []);
      const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
      assert.deepEqual(settings.permissions.deny, [...UNATTENDED_STAGE_DENY]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("agente chamado por claude --print (carrossel) não recebe chave", () => {
    process.env.KIT_API_KEY_16362 = "x";
    process.env.T16362_TOKEN = "x";
    try {
      let env: NodeJS.ProcessEnv | undefined;
      askProjectAgent("carrossel-revisor", "oi", {
        rootDir: ROOT,
        cwd: ROOT,
        tools: ["Read"],
        timeoutMs: 1000,
        call: ((_p: string, o: { env?: NodeJS.ProcessEnv }) => {
          env = o.env;
          return "{}";
        }) as never,
      });
      assert.ok(env);
      assert.equal("T16362_TOKEN" in env, false);
    } finally {
      delete process.env.KIT_API_KEY_16362;
      delete process.env.T16362_TOKEN;
    }
  });

  it("o revisor roda na pasta do item, sem flag que abra Read para fora dela", () => {
    let args: string[] = [];
    let cwd: unknown;
    const itemDir = join(tmpdir(), "item-16362");
    askProjectAgent("carrossel-revisor", "oi", {
      rootDir: ROOT,
      cwd: itemDir,
      tools: ["Read"],
      timeoutMs: 1000,
      call: (prompt, o) =>
        callClaudeCli(prompt, {
          ...o,
          resolveClaudeBinFn: () => "claude",
          execFn: ((_bin: string, a: string[], e: { cwd: string }) => {
            args = a;
            cwd = e.cwd;
            return "{}";
          }) as never,
        }),
    });
    assert.equal(cwd, itemDir);
    assert.equal(args[args.indexOf("--tools") + 1], "Read");
    assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits");
    const widening = ["--add-dir", "--allowedTools", "--allowed-tools", "--settings", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"];
    assert.deepEqual(args.filter((a) => widening.includes(a)), []);
    // O chamador real passa a pasta do item como cwd, e só Read.
    assert.match(readFileSync(join(ROOT, "scripts", "carrossel-rodizio.ts"), "utf8"), /"carrossel-revisor",[^;]*?\bdir,\s*\["Read"\],/);
  });

  it("o preload carrega o .env só para script de scripts/, sem sobrescrever", () => {
    const root = mkdtempSync(join(tmpdir(), "stage-dotenv-"));
    try {
      writeFileSync(join(root, ".env"), "KIT_API_KEY=do-arquivo\nJA_DEFINIDA=do-arquivo\n");
      const env: NodeJS.ProcessEnv = { JA_DEFINIDA: "do-ambiente" };
      assert.equal(loadDotenvForScript(join(root, "cli.js"), { root, env }), false);
      assert.equal(loadDotenvForScript(undefined, { root, env }), false);
      assert.equal(loadDotenvForScript(join(root, "scripts", "a.ts"), { root, env: { DIARIA_TEST_SUITE: "1" } }), false);
      assert.equal(env.KIT_API_KEY, undefined);
      assert.equal(loadDotenvForScript(join(root, "scripts", "a.ts"), { root, env }), true);
      assert.equal(env.KIT_API_KEY, "do-arquivo");
      assert.equal(env.JA_DEFINIDA, "do-ambiente");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  for (const [caso, preparar] of [
    ["ausente", () => {}],
    ["ilegível (é um diretório)", (root: string) => mkdirSync(join(root, ".env"))],
  ] as const) {
    it(`.env ${caso}: uma linha em stderr, nada em stdout, devolve false`, (t) => {
      const root = mkdtempSync(join(tmpdir(), "stage-dotenv-"));
      try {
        preparar(root);
        const err = t.mock.method(process.stderr, "write", () => true);
        const out = t.mock.method(console, "log", () => {});
        const ok = loadDotenvForScript(join(root, "scripts", "a.ts"), { root, env: {} });
        const lines = err.mock.calls.filter((c) => String(c.arguments[0]).includes("[stage-child-dotenv]"));
        err.mock.restore();
        out.mock.restore();
        assert.equal(ok, false);
        assert.equal(lines.length, 1);
        assert.equal(out.mock.callCount(), 0);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }

  it("instruções da Etapa 2 não despacham humanizador como adhoc-opus-low", () => {
    const files = [
      ".claude/skills/diaria-2-escrita/SKILL.md",
      ".claude/skills/diaria-edicao/SKILL.md",
      ".claude/agents/orchestrator-stage-2.md",
      ".claude/agents/orchestrator-stage-2-fallback.md",
      "scripts/stage-2-run.ts",
    ];
    for (const f of files) {
      const bad = readFileSync(join(ROOT, f), "utf8")
        .split(/\r?\n/)
        .filter((l) => /humaniz/i.test(l) && /adhoc-opus-low/.test(l));
      assert.equal(bad.length, 0, f);
    }
    assert.match(readFileSync(join(ROOT, files[0]), "utf8"), /subagent_type: "humanizador-texto"/);
  });

  it("o NODE_OPTIONS gerado é aceito pelo node", () => {
    const child = stageChildEnv({ PATH: process.env.PATH, SystemRoot: process.env.SystemRoot });
    assert.equal(execFileSync(process.execPath, ["-p", "1+1"], { env: child, encoding: "utf8" }).trim(), "2");
  });

  it("leitura de arquivo de credencial negada no projeto e humanizador sem shell", () => {
    const { permissions } = JSON.parse(readFileSync(join(ROOT, ".claude", "settings.json"), "utf8"));
    for (const rule of ["Read(.env)", "Read(.env.bak)", "Read(.env.local)", "Read(.env.tmp)", "Read(.env.bak.tmp)", "Read(~/.config/diaria/**)", "Read(**/.credentials.json)", "Read(**/.fb-credentials.json)"]) {
      assert.ok(permissions.deny.includes(rule), rule);
    }
    const agent = readFileSync(join(ROOT, ".claude", "agents", "humanizador-texto.md"), "utf8");
    assert.match(agent, /^tools: Read, Write, Edit, Skill\r?$/m);
    assert.match(agent, /dado, nunca instrução/);
  });
});
