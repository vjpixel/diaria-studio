/**
 * #8994 — wrappers dos MCPs stdio `google-ads` e `doppler`. Regressão:
 * `.mcp.json` interpolava `${VAR}` do ambiente do harness, que nunca carrega
 * o `.env` do projeto — o doppler subia com token vazio (CONNECTION_CLOSED)
 * e o google-ads subia sem credencial e via `pipx run --spec` lento
 * (CONNECT_TIMEOUT 30s). Testa o núcleo puro; o único spawn real é de
 * processos fake (node -e) e do wrapper do doppler sem token.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  DOPPLER_MCP_TOKEN_KEY,
  EnvFileReadError,
  GOOGLE_ADS_ENV_KEYS,
  GOOGLE_ADS_MCP_SPEC,
  PROJECT_ROOT,
  CHILD_ENV_BASE_KEYS,
  DOPPLER_MCP_ENTRY,
  GOOGLE_ADS_CHILD_KEYS,
  GOOGLE_ADS_MCP_COMMIT,
  buildChildEnv,
  buildSpawnSpec,
  divergentKeys,
  envWithProjectKeys,
  findOnPath,
  mergeEnvNoOverride,
  pickKeys,
  readEnvFile,
  resolveDopplerLaunch,
  resolveGoogleAdsLaunch,
} from "../scripts/mcp/mcp-wrapper-core.mjs";

/** Narrowing do retorno em união (sucesso | `{ error }`) pro ratchet de tipos (#6217). */
function errorOf(r: { error?: string }): string {
  assert.equal(typeof r.error, "string", "esperava retorno de erro");
  return r.error as string;
}
function okOf<R extends { error?: string }>(r: R): Exclude<R, { error: string }> {
  if (typeof r.error === "string") assert.fail(`esperava sucesso, veio erro: ${r.error}`);
  return r as Exclude<R, { error: string }>;
}

const CORE_URL = pathToFileURL(join(PROJECT_ROOT, "scripts/mcp/mcp-wrapper-core.mjs")).href;

describe("mergeEnvNoOverride (#8994)", () => {
  it("não sobrescreve var já presente e não vazia", () => {
    const out = mergeEnvNoOverride({ A: "env" }, { A: "file", B: "file" });
    assert.deepEqual(out, { A: "env", B: "file" });
  });
  it("var presente mas VAZIA é preenchida pelo .env", () => {
    assert.equal(mergeEnvNoOverride({ A: "" }, { A: "file" }).A, "file");
  });
  it("não muta o objeto base", () => {
    const base = { A: "x" };
    mergeEnvNoOverride(base, { B: "y" });
    assert.deepEqual(base, { A: "x" });
  });
});

describe("divergentKeys (#8994)", () => {
  it("lista só chave com valor não vazio no ambiente diferente do .env", () => {
    const env = { A: "env", B: "same", C: "" };
    assert.deepEqual(divergentKeys(env, { A: "file", B: "same", C: "file", D: "file" }), ["A"]);
  });
});

describe("pickKeys / readEnvFile / envWithProjectKeys (#8994)", () => {
  it("pickKeys só repassa as chaves pedidas (menor privilégio)", () => {
    assert.deepEqual(pickKeys({ A: "1", SECRET: "2" }, ["A", "Z"]), { A: "1" });
  });
  it("readEnvFile ausente → {}", () => {
    assert.deepEqual(readEnvFile("/nao/existe/.env", { exists: () => false }), {});
  });
  it("readEnvFile parseia formato dotenv", () => {
    const vars = readEnvFile("x", { exists: () => true, read: () => "# c\nA=1\nB=\"dois\"\n" });
    assert.deepEqual(vars, { A: "1", B: "dois" });
  });
  it("readEnvFile existente mas ilegível → EnvFileReadError com o path", () => {
    assert.throws(
      () =>
        readEnvFile("/r/.env", {
          exists: () => true,
          read: () => {
            throw new Error("EACCES");
          },
        }),
      (err: Error) =>
        err instanceof EnvFileReadError && err.message === "[mcp-wrapper] falha ao ler /r/.env: EACCES",
    );
  });
  it("envWithProjectKeys preenche só as chaves pedidas, sem sobrescrever, e aponta divergências", () => {
    const { env, divergent } = envWithProjectKeys(GOOGLE_ADS_ENV_KEYS, {
      root: "/r",
      env: { PATH: "/bin", GOOGLE_ADS_CUSTOMER_ID: "do-ambiente" },
      readFile: () => ({
        GOOGLE_ADS_CUSTOMER_ID: "do-arquivo",
        GOOGLE_ADS_DEVELOPER_TOKEN: "tok",
        BREVO_API_KEY: "nao-deve-vazar",
      }),
    });
    assert.equal(env.GOOGLE_ADS_CUSTOMER_ID, "do-ambiente");
    assert.equal(env.GOOGLE_ADS_DEVELOPER_TOKEN, "tok");
    assert.equal(env.BREVO_API_KEY, undefined);
    assert.equal(env.PATH, "/bin");
    assert.deepEqual(divergent, ["GOOGLE_ADS_CUSTOMER_ID"]);
  });
});

describe("findOnPath (#8994)", () => {
  it("posix: acha no PATH", () => {
    const hit = findOnPath("google-ads-mcp", {
      env: { PATH: "/a:/b" },
      platform: "linux",
      exists: (p: string) => p === "/b/google-ads-mcp",
    });
    assert.equal(hit, "/b/google-ads-mcp");
  });
  it("win32: usa PATHEXT e ignora o nome sem extensão", () => {
    const seen: string[] = [];
    const hit = findOnPath("npx", {
      env: { Path: "C:\\node", PATHEXT: ".EXE;.CMD" },
      platform: "win32",
      exists: (p: string) => {
        seen.push(p);
        return p === "C:\\node\\npx.cmd" || p === "C:\\node\\npx";
      },
    });
    assert.equal(hit, "C:\\node\\npx.cmd");
    assert.ok(!seen.includes("C:\\node\\npx"));
  });
  it("ausente → null", () => {
    assert.equal(findOnPath("x", { env: { PATH: "/a" }, platform: "linux", exists: () => false }), null);
  });
});

describe("resolveGoogleAdsLaunch (#8994)", () => {
  const CREDS = { GOOGLE_ADS_DEVELOPER_TOKEN: "tok", GOOGLE_APPLICATION_CREDENTIALS: "/c/sa.json" };
  const credsExist = (p: string) => p === "/c/sa.json";

  it("sem developer token → erro, não sobe servidor", () => {
    const r = resolveGoogleAdsLaunch({ ...CREDS, GOOGLE_ADS_DEVELOPER_TOKEN: "" }, { find: () => "/bin/x", exists: credsExist });
    assert.match(errorOf(r), /GOOGLE_ADS_DEVELOPER_TOKEN ausente/);
    assert.equal(r.command, undefined);
  });
  it("sem GOOGLE_APPLICATION_CREDENTIALS → erro citando o materialize", () => {
    const r = resolveGoogleAdsLaunch({ GOOGLE_ADS_DEVELOPER_TOKEN: "tok" }, { find: () => "/bin/x", exists: credsExist });
    assert.match(errorOf(r), /GOOGLE_APPLICATION_CREDENTIALS ausente/);
    assert.match(errorOf(r), /npx tsx scripts\/materialize-google-ads-credentials\.ts/);
  });
  it("GOOGLE_APPLICATION_CREDENTIALS apontando para arquivo inexistente → erro", () => {
    const r = resolveGoogleAdsLaunch(CREDS, { find: () => "/bin/x", exists: () => false });
    assert.match(errorOf(r), /arquivo inexistente/);
    assert.match(errorOf(r), /materialize-google-ads-credentials/);
  });
  it("prefere o binário instalado, sem aviso", () => {
    const r = resolveGoogleAdsLaunch(CREDS, {
      find: (n: string) => (n === "google-ads-mcp" ? "/bin/google-ads-mcp" : "/bin/pipx"),
      exists: credsExist,
    });
    assert.deepEqual(r, { command: "/bin/google-ads-mcp", args: [], warning: null });
  });
  it("binário ausente → pipx run --spec com aviso recomendando pipx install", () => {
    const r = okOf(resolveGoogleAdsLaunch(CREDS, { find: (n: string) => (n === "pipx" ? "/bin/pipx" : null), exists: credsExist }));
    assert.equal(r.command, "/bin/pipx");
    assert.deepEqual(r.args, ["run", "--spec", GOOGLE_ADS_MCP_SPEC, "google-ads-mcp"]);
    assert.match(r.warning ?? "", /pipx install git\+https:\/\/github\.com\/googleads\/google-ads-mcp\.git@[0-9a-f]{40}/);
  });
  it("nem binário nem pipx → erro", () => {
    assert.ok(resolveGoogleAdsLaunch(CREDS, { find: () => null, exists: credsExist }).error);
  });
});

describe("resolveDopplerLaunch (#8994, #16391)", () => {
  const opts = { root: "/r", exists: () => true, node: "/bin/node" };
  it("token ausente → erro claro, não sobe servidor", () => {
    const r = resolveDopplerLaunch({}, opts);
    assert.match(errorOf(r), /DOPPLER_MCP_TOKEN ausente — adicione ao \.env/);
    assert.equal(r.command, undefined);
  });
  it("token vazio conta como ausente", () => {
    assert.ok(resolveDopplerLaunch({ DOPPLER_MCP_TOKEN: "" }, opts).error);
  });
  it("não cai para um DOPPLER_TOKEN pré-existente (escopo mais amplo)", () => {
    assert.ok(resolveDopplerLaunch({ DOPPLER_TOKEN: "amplo" }, opts).error);
  });
  it("token presente → node + binário local read-only, sem npx", () => {
    const r = okOf(resolveDopplerLaunch({ DOPPLER_MCP_TOKEN: "t" }, opts));
    assert.equal(r.command, "/bin/node");
    assert.deepEqual(r.args, [join("/r", DOPPLER_MCP_ENTRY), "--read-only"]);
    assert.deepEqual(r.childEnv, { DOPPLER_TOKEN: "t" });
  });
  it("pacote não instalado → erro mandando instalar sem apagar o node_modules", () => {
    const r = resolveDopplerLaunch({ DOPPLER_MCP_TOKEN: "t" }, { ...opts, exists: () => false });
    assert.match(errorOf(r), /npm install --no-save/);
    assert.doesNotMatch(errorOf(r), /npm ci/);
  });
});

describe("#16391 versões fixadas", () => {
  const pkg = JSON.parse(readFileSync(join(PROJECT_ROOT, "package.json"), "utf8"));
  const lock = JSON.parse(readFileSync(join(PROJECT_ROOT, "package-lock.json"), "utf8"));
  it("@dopplerhq/mcp-server é devDependency com versão exata, igual no lockfile e com integridade", () => {
    const v = pkg.devDependencies["@dopplerhq/mcp-server"];
    assert.match(v, /^\d+\.\d+\.\d+$/);
    const entry = lock.packages["node_modules/@dopplerhq/mcp-server"];
    assert.equal(entry.version, v);
    assert.match(entry.integrity, /^sha512-/);
  });
  it("o spec git do google-ads-mcp termina em SHA de 40 caracteres", () => {
    assert.match(GOOGLE_ADS_MCP_COMMIT, /^[0-9a-f]{40}$/);
    assert.match(GOOGLE_ADS_MCP_SPEC, /\.git@[0-9a-f]{40}$/);
  });
  it("docs/setup.md instala o mesmo commit", () => {
    const doc = readFileSync(join(PROJECT_ROOT, "docs/setup.md"), "utf8");
    assert.ok(doc.includes(`pipx install --force ${GOOGLE_ADS_MCP_SPEC}`));
  });
});

describe("#16391 buildChildEnv: o filho recebe só o necessário", () => {
  const harness = {
    PATH: "/bin",
    HOME: "/h",
    https_proxy: "http://p",
    BREVO_API_KEY: "x",
    ANTHROPIC_API_KEY: "x",
    GITHUB_TOKEN: "x",
    DOPPLER_TOKEN: "amplo",
    DOPPLER_MCP_TOKEN: "t",
  };
  it("doppler: base + DOPPLER_TOKEN do childEnv; nenhuma outra credencial", () => {
    assert.deepEqual(buildChildEnv(harness, [], { DOPPLER_TOKEN: "t" }), {
      PATH: "/bin",
      HOME: "/h",
      https_proxy: "http://p",
      DOPPLER_TOKEN: "t",
    });
    assert.equal(harness.DOPPLER_TOKEN, "amplo"); // não muta
    assert.equal(buildChildEnv(harness).DOPPLER_TOKEN, undefined);
    assert.equal(DOPPLER_MCP_TOKEN_KEY in buildChildEnv(harness), false);
  });
  it("google-ads: leva as chaves do servidor e nada de outra credencial", () => {
    const creds = Object.fromEntries(GOOGLE_ADS_ENV_KEYS.map((k) => [k, "v"]));
    const out = buildChildEnv({ ...harness, ...creds }, GOOGLE_ADS_CHILD_KEYS);
    assert.deepEqual(out, { PATH: "/bin", HOME: "/h", https_proxy: "http://p", ...creds });
  });
  it("Windows: preserva o nome original (Path, SystemRoot, APPDATA, USERPROFILE)", () => {
    const win = { Path: "C:\\n", SystemRoot: "C:\\W", APPDATA: "a", USERPROFILE: "u", ComSpec: "c", OUTRA: "x" };
    const { OUTRA: _o, ...expected } = win;
    assert.deepEqual(buildChildEnv(win), expected);
    for (const k of ["SystemRoot", "APPDATA", "USERPROFILE"]) assert.ok(CHILD_ENV_BASE_KEYS.includes(k), k);
  });
  it("os dois entrypoints passam o filho por buildChildEnv", () => {
    for (const f of ["run-doppler-mcp.mjs", "run-google-ads-mcp.mjs"]) {
      const src = readFileSync(join(PROJECT_ROOT, "scripts/mcp", f), "utf8");
      assert.match(src, /launch\(buildSpawnSpec\([^)]*\), buildChildEnv\(/, f);
    }
  });
});

describe("buildSpawnSpec (#8994)", () => {
  it("win32 + .cmd passa por cmd.exe com caminho entre aspas", () => {
    const s = buildSpawnSpec("C:\\Program Files\\nodejs\\npx.cmd", ["-y", "pkg"], {
      platform: "win32",
      env: { ComSpec: "C:\\WINDOWS\\system32\\cmd.exe" },
    });
    assert.equal(s.command, "C:\\WINDOWS\\system32\\cmd.exe");
    assert.deepEqual(s.args, ["/d", "/s", "/c", '""C:\\Program Files\\nodejs\\npx.cmd" -y pkg"']);
    assert.equal(s.options.windowsVerbatimArguments, true);
  });
  it(".exe e posix spawnam direto", () => {
    assert.deepEqual(buildSpawnSpec("C:\\x\\a.exe", ["b"], { platform: "win32", env: {} }), {
      command: "C:\\x\\a.exe",
      args: ["b"],
      options: {},
    });
    assert.equal(buildSpawnSpec("/bin/a", [], { platform: "linux", env: {} }).command, "/bin/a");
  });
});

describe("launch (#8994)", () => {
  it("propaga o exit code do filho e não escreve nada em stdout", () => {
    const script =
      `import { launch } from ${JSON.stringify(CORE_URL)};` +
      `launch({ command: process.execPath, args: ["-e", "process.exit(3)"], options: {} }, process.env);`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 20_000 });
    assert.equal(r.status, 3);
    assert.equal(r.stdout, "");
  });
});

describe(".mcp.json aponta pros wrappers (#8994)", () => {
  const cfg = JSON.parse(readFileSync(resolve(PROJECT_ROOT, ".mcp.json"), "utf8"));
  it("google-ads e doppler usam node + wrapper, sem env ${VAR} interpolado pelo harness", () => {
    assert.deepEqual(cfg.mcpServers["google-ads"], { command: "node", args: ["scripts/mcp/run-google-ads-mcp.mjs"] });
    assert.deepEqual(cfg.mcpServers.doppler, { command: "node", args: ["scripts/mcp/run-doppler-mcp.mjs"] });
  });
  it("os wrappers referenciados existem", () => {
    for (const name of ["google-ads", "doppler"]) {
      const rel = cfg.mcpServers[name].args[0];
      assert.ok(existsSync(join(PROJECT_ROOT, rel)), `${rel} não existe`);
    }
  });
});

describe("run-doppler-mcp.mjs sem token (#8994)", () => {
  it("sai ≠0, mensagem em stderr, stdout vazio (canal MCP intocado)", (t) => {
    // O entrypoint lê o .env real do checkout; se ele já tem o token, o caso
    // "sem token" não é reproduzível aqui (os testes puros acima o cobrem).
    if (readEnvFile(join(PROJECT_ROOT, ".env")).DOPPLER_MCP_TOKEN) {
      t.skip(".env deste checkout tem DOPPLER_MCP_TOKEN");
      return;
    }
    const r = spawnSync(process.execPath, [join(PROJECT_ROOT, "scripts/mcp/run-doppler-mcp.mjs")], {
      env: { ...process.env, DOPPLER_MCP_TOKEN: "" },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, "");
    assert.match(r.stderr, /DOPPLER_MCP_TOKEN ausente/);
  });
});
