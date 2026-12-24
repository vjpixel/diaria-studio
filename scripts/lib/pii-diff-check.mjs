// scripts/lib/pii-diff-check.mjs (#16425)
//
// Checagem de dado pessoal (e-mail) e de artefato de execução sobre um diff.
// Fonte única, consumida pelo hook do `gh pr create`
// (`.claude/hooks/block-pr-create-pii-runtime-artifacts.mjs`, que reexporta
// tudo) e pelo pre-push (`scripts/hooks/pre-push-scan.mjs`). Funções puras, ou
// com `git` injetado; nenhum I/O próprio. Os comentários que citam "o hook"
// vêm do arquivo de origem.

import { isAllowedEmail, isNotAnEmail, isPersonalProviderEmail } from "./email-allowlist.mjs";

/** Padrões de path que nunca deveriam estar versionados — artefato de
 * runtime (#6753). Casam contra o path RELATIVO ao repo (barras `/`, nunca
 * `\`).
 *
 * **Ajustados no fleet review pós-PR #6776 (findings 2 e 3):**
 * - `dump` era substring livre (`[^/]*dump[^/]*`) e colidia com o arquivo
 *   real `scripts/dump-worker-logs.ts` (código-fonte legítimo, "dump" é só
 *   parte do nome). Restrito a "dump"/"dumps" como SEGMENTO de diretório
 *   inteiro, ou como SUFIXO de nome de arquivo antes da extensão
 *   (`*-dump.ext`, `*_dump.ext`, `dump.ext` bare) — nunca como prefixo de
 *   um nome maior.
 * - `backup` só casava a forma DIRETÓRIO (`*-backup3/`) — um arquivo bare
 *   como `subscribers-backup.json` (sem diretório dedicado) passava
 *   despercebido. Adicionado o par em forma de ARQUIVO.
 */
export const RUNTIME_ARTIFACT_PATH_PATTERNS = [
  /(^|\/)_tmp_[^/]*(\/|$)/i, // scripts/_tmp_*/ (o padrão exato do incidente)
  /(^|\/)tmp_[^/]*(\/|$)/i,
  /^data\//i, // qualquer path sob data/ — CLAUDE.md: nada ali é pra ir pro repo
  /(^|\/)[\w.-]*-backup\d*\//i, // diretório *-backup*/ (scripts/_tmp_engagement_backup3/)
  /(^|\/)[\w.-]*[-_]backups?\.(?!(?:[^/]*\.)?(?:ts|mts|mjs)$)[^/]+$/i, // arquivo bare *-backup.ext / *_backups.ext
  /(^|\/)dumps?(\/|$)/i, // diretório (ou arquivo sem extensão) literalmente "dump"/"dumps"
  /(^|\/)dumps?\.[^/]+$/i, // arquivo bare "dump.ext"/"dumps.ext" (sem prefixo)
  /(^|\/)[\w.-]*[-_]dumps?\.(?!(?:[^/]*\.)?(?:ts|mts|mjs)$)[^/]+$/i, // arquivo *-dump.ext / *_dumps.ext
  /(^|\/)\.cache(\/|$)/i,
  /\.tmp$/i,
  // #6971 — rascunho de SESSÃO (corpo de PR, comentário de review, patch
  // temporário) largado solto na raiz do checkout compartilhado em vez de
  // /tmp ou do scratchpad da sessão (Direção 3 da issue: "parar de usar o
  // checkout como área de rascunho entre sessões" — não impede a escrita
  // untracked em si, mas barra que ela seja COMMITADA via `gh pr create`,
  // reduzindo o hábito). Padrões vistos ao vivo no `git status` da rodada
  // 01-02/09/2026: `_tmp_cover_snippet.js`/`_tmp_gencover.mjs` (já cobertos
  // acima, prefixo `_tmp_`), `all_issues_tmp.json`/`rest_issues_tmp.json`
  // (sufixo `_tmp.ext`, forma NOVA — não casava nenhum padrão acima) e
  // `scratch-drift.ts`. `.prNNNN-review.md` é o nome exato do arquivo do
  // incidente de origem (#6971 — `rm -f .pr6950-review.md`); `_prbody`/
  // `_commitmsg` são os nomes sugeridos no checklist de dispatch (item 20
  // de `context/overnight-dispatch-rules.md`) para quem hoje monta corpo de
  // PR/commit num arquivo solto em vez de heredoc/Write no scratchpad.
  /(^|\/)[\w.-]*_tmp\.[^/]+$/i, // arquivo bare *_tmp.ext (sufixo — all_issues_tmp.json)
  /(^|\/)scratch[-_.][\w.-]*$/i, // scratch-*/scratch_*/scratch.* (scratch-drift.ts)
  /(^|\/)\.pr\d+-review\.[^/]+$/i, // .prNNNN-review.md — nome exato do incidente de origem
  /(^|\/)_(prbody|commitmsg)[\w.-]*$/i, // _prbody*/_commitmsg* — corpo de PR/commit num arquivo solto
];

/** `true` se `path` bate algum padrão de artefato de runtime acima. */
export function isRuntimeArtifactPath(path) {
  if (typeof path !== "string" || path === "") return false;
  const normalized = path.replaceAll("\\", "/");
  return RUNTIME_ARTIFACT_PATH_PATTERNS.some((re) => re.test(normalized));
}

/** Paths de fixture/teste declarados. #16383: não são mais isentos da checagem
 * de PII, só podem usar o que a allowlist de `scripts/lib/email-allowlist.mjs`
 * aceita. Cobre a convenção real do repo: `test/**`, `*.test.ts`/`*.spec.ts`,
 * `__fixtures__/`, `fixtures/`. */
export function isFixturePath(path) {
  if (typeof path !== "string" || path === "") return false;
  const normalized = path.replaceAll("\\", "/");
  return (
    /^test\//i.test(normalized) ||
    /(^|\/)__fixtures__\//i.test(normalized) ||
    /(^|\/)fixtures\//i.test(normalized) ||
    /\.(test|spec)\.[jt]sx?$/i.test(normalized)
  );
}

/** Regex de detecção de e-mail — mesma forma usada em todo o repo
 * (`scripts/lib/canonicalize-gmail.ts` e afins), suficiente pra detecção
 * (não precisa de RFC completo pra este guard). */
// Tamanhos limitados (parte local 64, domínio 253): sem isso, sequência longa
// sem quebra custa tempo quadrático. Endereço colado em texto longo ainda casa,
// pelo trecho final.
export const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,253}\.[A-Za-z]{2,}/;

/**
 * Endereços que casam `EMAIL_RE` mas comprovadamente NÃO são PII de ninguém
 * (#7244) — SÓ placeholder de formulário, literal por literal.
 *
 * **Por que existe.** `seu@email.com` é o `placeholder=` do campo de e-mail
 * do formulário de inscrição, embutido no HTML de TODA página de hub gerada
 * (`workers/arquivo/src/hubs/*.generated.ts`, 1 ocorrência por hub). Como
 * esses arquivos são gerados, qualquer `generate-hub-sources.ts` +
 * `build-hub-page.ts` desloca linhas e faz o placeholder contar como "linha
 * adicionada" — o guard barrava a PR inteira por uma string que já está em
 * master há meses. Não era um falso positivo pontual: era um bloqueio
 * PERMANENTE de toda PR de regen de hub (achado ao vivo em #7101/#7102/#7103).
 *
 * **Por que isto NÃO enfraquece o guard.** A allowlist é de LITERAIS exatos,
 * não de padrão nem de path: um e-mail real continua sendo pego mesmo na
 * mesma linha, mesmo no mesmo arquivo (a linha só é dispensada quando NENHUM
 * e-mail sobra depois de remover os literais permitidos).
 *
 * **Por que NÃO é uma regra de domínio reservado (RFC 2606).** A 1ª versão
 * desta allowlist dispensava qualquer endereço em `example.com`/`.invalid`/
 * `.test`, e o teste de reconstituição do incidente original (#6753) reprovou
 * na hora: a fixture daquele teste usa `sintetico.fixture@exemplo-teste
 * .invalid` justamente pra não versionar PII real, e o guard PRECISA
 * continuar acusando ali — no incidente verdadeiro aqueles endereços eram
 * reais. Uma regra por domínio cegaria o guard pro formato que o incidente
 * tinha (arquivo de dump cheio de endereços), que é exatamente o que ele
 * existe pra pegar. Literal exato não tem esse efeito colateral.
 *
 * Acrescentar aqui exige a mesma prova: uma string FIXA de UI/documentação,
 * idêntica em toda ocorrência. Endereço "de teste" que varia, ou que usa
 * domínio real (`gmail.com`, `@diar.ia.br`), NÃO entra — pra isso existe o
 * path de fixture, que `isFixturePath` já isenta.
 */
export const ALLOWLISTED_EMAILS = [
  "seu@email.com",
  "your@email.com",
];

/**
 * Pura: `true` se a linha não tem NENHUM e-mail além dos literais permitidos.
 * Remove os permitidos e só então reaplica `EMAIL_RE` — assim uma linha que
 * misture placeholder e e-mail real continua barrada pelo e-mail real.
 */
export function isAllowlistedEmailLine(line) {
  return isEmailLineFullyExempt(line, null);
}

/**
 * Generalização de `isAllowlistedEmailLine` (#7822) — mesma lógica de
 * remoção de token inteiro, mas aceita um segundo conjunto de e-mails
 * isentos além de `ALLOWLISTED_EMAILS`: os e-mails que JÁ ESTAVAM na versão
 * de BASE do MESMO arquivo (#7662/#7822 — ver `readBaseEmailSet`/
 * `buildBaseEmailsByFile` abaixo). `extraExemptSet`, quando fornecido, deve
 * conter e-mails já em minúsculas (mesma convenção de `ALLOWLISTED_EMAILS`
 * comparado via `.toLowerCase()`).
 *
 * `extraExemptSet` nulo/undefined não isenta nada além do allowlist fixo —
 * é o estado "não verifiquei a base" (arquivo novo, `git show` falhou), e
 * precisa continuar barrando: por isso o 2º parâmetro nunca tem default de
 * `Set` vazio automático aqui — quem chama decide explicitamente `null`
 * (nenhuma isenção extra) ou um `Set` de fato lido da base.
 */
export function isEmailLineFullyExempt(line, extraExemptSet) {
  if (typeof line !== "string") return false;
  // Deriva de `EMAIL_RE` em vez de copiar o padrão (review da PR #7245):
  // duplicar convidava as duas cópias a divergirem numa edição futura.
  // O match é do TOKEN INTEIRO e guloso, e é isso que impede o
  // contrabando por substring — `notseu@email.com` casa inteiro, não bate
  // nenhum literal da allowlist/base, e a linha segue barrada.
  const stripped = line.replace(new RegExp(EMAIL_RE.source, "g"), (m) => {
    const lower = m.toLowerCase();
    if (ALLOWLISTED_EMAILS.includes(lower)) return "";
    if (extraExemptSet && extraExemptSet.has(lower)) return "";
    if (isNotAnEmail(lower)) return "";
    return m;
  });
  return !EMAIL_RE.test(stripped);
}

/**
 * Extrai, em minúsculas, todos os e-mails que casam `EMAIL_RE` em `text`
 * (conteúdo inteiro de um arquivo, não linha a linha) — usado só para
 * derivar o conjunto de e-mails já presentes na versão de BASE de um
 * arquivo (#7822), nunca para escanear a branch em si (isso continua sendo
 * só as linhas `+`, ver `parseAddedLinesByFile`).
 */
export function extractEmailsSet(text) {
  const out = new Set();
  if (typeof text !== "string" || text === "") return out;
  const re = new RegExp(EMAIL_RE.source, "g");
  for (const m of text.matchAll(re)) out.add(m[0].toLowerCase());
  return out;
}

/**
 * Lê a versão de BASE (`git show <base>:<path>`) de um arquivo via
 * `gitRunner` injetável (mesma forma de `resolveGitRoot`, testável sem
 * git) e devolve o conjunto de e-mails já presentes nela — `null` quando a
 * leitura falha (arquivo novo sem versão-base, path renomeado, `git`
 * indisponível, timeout).
 *
 * **`null` é o sinal de "não verificado" — NUNCA de "sem e-mails".** É essa
 * distinção que `buildBaseEmailsByFile` usa para decidir se isenta ou não:
 * ver a docstring de lá para o porquê disso ter que ser fail-CLOSED (mantém
 * o bloqueio), ao contrário de todo o resto deste hook, que é fail-open por
 * infra.
 */
export function readBaseEmailSet(path, base, cwd, gitRunner) {
  const content = gitRunner(["show", `${base}:${path}`], cwd);
  if (content === null) return null;
  return extractEmailsSet(content);
}

/**
 * Monta `Map<path, Set<string>>` dos e-mails já presentes na BASE, um
 * conjunto por arquivo TOCADO pela branch (#7822 — "linha `+` cujos e-mails
 * já aparecem na versão da BASE do MESMO arquivo").
 *
 * **Por que um arquivo pode ficar de FORA do Map (fail-closed por
 * construção, não por exceção especial):**
 *   - status `A` (arquivo NOVO) — não existe versão-base para comparar.
 *     Isso preserva a cobertura do incidente de origem (#6753) por
 *     construção: aquele dump era 100% arquivo novo, então nenhum endereço
 *     dele seria isento por esta rota, com ou sem `git show` funcionando.
 *   - `readBaseEmailSet` devolveu `null` (`git show` falhou — base
 *     indisponível, path renomeado cujo destino não existe na base, timeout,
 *     git fora do PATH) — "não consegui verificar" nunca pode virar "está
 *     tudo bem", que é exatamente o inverso do fail-open do resto do hook
 *     (comentário no chamador explica a assimetria).
 *
 * Em QUALQUER um desses casos o path simplesmente não entra no Map — e
 * `findDangerousDiffContent` trata `baseEmailsByFile.get(path)` ausente
 * (`undefined`) como "nenhuma isenção extra", que é o comportamento
 * fail-closed desejado sem precisar de um 3º estado explícito no Map.
 *
 * Não busca base para teste/fixture: ali o critério é a allowlist (#16383),
 * sem isenção por e-mail já presente no arquivo.
 */
export function buildBaseEmailsByFile(nameStatusEntries, touchedPaths, base, cwd, gitRunner) {
  const map = new Map();
  const statusByPath = new Map(nameStatusEntries.map((e) => [e.path, e.status]));
  for (const path of touchedPaths) {
    if (isFixturePath(path)) continue;
    const status = statusByPath.get(path);
    if (status && status.startsWith("A")) continue; // arquivo novo: sem base, sem isenção
    const emails = readBaseEmailSet(path, base, cwd, gitRunner);
    if (emails !== null) map.set(path, emails);
    // emails === null (cannot-verify): path fica de fora do Map de propósito.
  }
  return map;
}

/**
 * Isenção por CAMINHO JSON estrutural (#9414, decisão do editor 01/10/2026).
 *
 * `newsletter_auto_capture.senders` em `platform.config.json` é a lista de
 * REMETENTES PÚBLICOS de newsletters capturadas (a fonte, não um assinante) —
 * toda PR que acrescenta um remetente NOVO caía no guard, porque a isenção do
 * #7822 só cobre e-mails já presentes na base. Isentar por padrão de e-mail
 * ou por domínio está fora de cogitação (reprovaria a reconstituição do
 * #6753, ver docstring de `ALLOWLISTED_EMAILS`); isentar pelo LUGAR do JSON
 * onde o endereço mora não tem esse efeito colateral.
 *
 * Cada entrada: `file` (path relativo exato) + `jsonPath` (chaves até um
 * array de strings) + `shape` opcional: `"array"` (default) isenta os itens
 * do array; `"object-keys"` (#12188) isenta só as CHAVES de um objeto, nunca
 * os valores. Chave em provedor de e-mail pessoal nunca é isenta (#16649):
 * é pessoa física, não remetente público. Acrescentar aqui exige a mesma prova: a estrutura inteira
 * guarda endereços PÚBLICOS por definição de produto.
 *
 * **Custo aceito:** o guard deixa de inspecionar o que entra nesse array —
 * um endereço privado colado ali passa. Quem revisa a PR responde por ele.
 */
export const STRUCTURAL_EMAIL_EXEMPTIONS = [
  { file: "platform.config.json", jsonPath: ["newsletter_auto_capture", "senders"] },
  // #12188 (decisão do editor, 07/11/2026): registro versionado de remetentes
  // de newsletter (aprovado/rejeitado). `senders` é um OBJETO cujas CHAVES são
  // os endereços públicos dos remetentes; os VALORES (status/reason/decided_at)
  // não são isentos — e-mail dentro de `reason` continua barrado.
  { file: "seed/newsletter-senders.json", jsonPath: ["senders"], shape: "object-keys" },
];

/**
 * Pura: dado o conteúdo (texto JSON) de um arquivo e o `jsonPath` de um array
 * isento, devolve o `Set` (minúsculas) dos e-mails que aparecem DENTRO desse
 * array e em NENHUM outro lugar do arquivo (chaves ou valores de qualquer
 * outra parte da árvore). `null` quando o JSON não parseia ou o caminho não
 * leva a um array — fail-closed, nenhuma isenção.
 *
 * **Por que subtrair o "resto do arquivo".** O hook só vê linhas `+` soltas,
 * sem saber a que chave pertencem. Um e-mail que mora SÓ no array isento só
 * pode ter entrado no diff pela linha do array; um e-mail que também aparece
 * em outra chave poderia ser a linha da outra chave — e "qualquer outro
 * e-mail no arquivo continua barrado" (decisão do editor). Na dúvida, barra.
 */
export function extractStructurallyExemptEmails(content, jsonPath, shape = "array") {
  if (typeof content !== "string" || !Array.isArray(jsonPath) || jsonPath.length === 0) return null;
  if (shape !== "array" && shape !== "object-keys") return null;
  let root;
  try {
    root = JSON.parse(content);
  } catch {
    return null;
  }
  let target = root;
  for (const key of jsonPath) {
    if (target === null || typeof target !== "object" || Array.isArray(target)) return null;
    target = target[key];
  }
  const isObjectKeys = shape === "object-keys";
  if (isObjectKeys) {
    if (target === null || typeof target !== "object" || Array.isArray(target)) return null;
  } else if (!Array.isArray(target)) return null;

  // Strings isentas: os itens do array, ou (#12188) as CHAVES do objeto.
  const exemptStrings = isObjectKeys ? Object.keys(target) : target.filter((item) => typeof item === "string");

  const inside = new Set();
  for (const item of exemptStrings) {
    for (const e of extractEmailsSet(item)) inside.add(e);
  }

  const elsewhere = new Set();
  const walk = (node) => {
    if (node === target) {
      // Array isento: nada dele conta como "outro lugar". Objeto isento
      // (#12188): só as CHAVES são isentas; os valores são "outro lugar".
      if (isObjectKeys) for (const v of Object.values(node)) walk(v);
      return;
    }
    if (typeof node === "string") {
      for (const e of extractEmailsSet(node)) elsewhere.add(e);
    } else if (Array.isArray(node)) {
      for (const child of node) walk(child);
    } else if (node !== null && typeof node === "object") {
      for (const [k, v] of Object.entries(node)) {
        for (const e of extractEmailsSet(k)) elsewhere.add(e);
        walk(v);
      }
    }
  };
  walk(root);

  // Chave JSON duplicada some no `JSON.parse` (fica só o último valor), então
  // a árvore parseada pode esconder uma ocorrência "em outro lugar" (review
  // da PR #9426). Confere também o TEXTO cru: o e-mail só é isento se o
  // número de ocorrências no arquivo bater com o número dentro do array.
  const countAll = (text) => {
    const counts = new Map();
    for (const m of text.matchAll(new RegExp(EMAIL_RE.source, "g"))) {
      const e = m[0].toLowerCase();
      counts.set(e, (counts.get(e) ?? 0) + 1);
    }
    return counts;
  };
  const rawCounts = countAll(content);
  const insideCounts = countAll(exemptStrings.join("\n"));

  const out = new Set();
  for (const e of inside) {
    if (elsewhere.has(e)) continue;
    if (isObjectKeys && isPersonalProviderEmail(e)) continue; // #16649
    if ((rawCounts.get(e) ?? 0) !== (insideCounts.get(e) ?? 0)) continue;
    out.add(e);
  }
  return out;
}

/**
 * Soma ao `baseEmailsByFile` (mutando e devolvendo o mesmo Map) os e-mails
 * isentos por caminho estrutural (#9414), lendo a versão de `ref` (HEAD da
 * branch — o estado que a PR leva pra master) de cada arquivo tocado que tem
 * entrada em `STRUCTURAL_EMAIL_EXEMPTIONS`. Falha de leitura/parse não
 * acrescenta nada (fail-closed, mesma assimetria do #7822).
 */
export function addStructuralExemptions(baseEmailsByFile, touchedPaths, ref, cwd, gitRunner) {
  const touched = new Set(touchedPaths);
  for (const { file, jsonPath, shape } of STRUCTURAL_EMAIL_EXEMPTIONS) {
    if (!touched.has(file)) continue;
    const content = gitRunner(["show", `${ref}:${file}`], cwd);
    if (content === null) continue;
    const exempt = extractStructurallyExemptEmails(content, jsonPath, shape);
    if (!exempt || exempt.size === 0) continue;
    const merged = new Set(baseEmailsByFile.get(file) ?? []);
    for (const e of exempt) merged.add(e);
    baseEmailsByFile.set(file, merged);
  }
  return baseEmailsByFile;
}

/** Desfaz a citação em C que o git aplica a nome com caractere especial (#16431). */
export function unquoteGitPath(path) {
  if (path.length < 2 || !path.startsWith('"') || !path.endsWith('"')) return path;
  const escapes = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };
  const bytes = [];
  for (const m of path.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (m[1]) bytes.push(parseInt(m[1], 8));
    else bytes.push(...Buffer.from(m[2] ? (escapes[m[2]] ?? m[2]) : m[3], "utf8"));
  }
  return Buffer.from(bytes).toString("utf8");
}

/**
 * Parse de `git diff --name-status <base> <head>` — devolve
 * `{ status, path }[]`. Renomeações (`R100\told\tnew`) resolvem `path` pro
 * destino (`new`) — é o path que vai existir em `master` se a PR mergear.
 */
export function parseNameStatus(text) {
  if (typeof text !== "string" || text.trim() === "") return [];
  const out = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    const parts = line.split("\t");
    const status = parts[0];
    if (!status) continue;
    const moved = status.startsWith("R") || status.startsWith("C");
    const path = unquoteGitPath((moved ? parts[2] : parts[1]) ?? "");
    if (path) out.push({ status, path });
  }
  return out;
}

/**
 * Parse de um diff unificado (`git diff <base> <head>`) — devolve
 * `Map<path, string[]>` das linhas ADICIONADAS (`+`, excluindo o marcador
 * `+++`) por arquivo de DESTINO (o lado `b/`). Só as linhas `+` importam
 * para a checagem de PII (#6753 — conteúdo NOVO que esta branch introduz,
 * não o arquivo inteiro).
 */
export function parseAddedLinesByFile(diffText) {
  const byFile = new Map();
  if (typeof diffText !== "string" || diffText === "") return byFile;
  let currentPath = null;
  for (const line of diffText.split("\n")) {
    if (line.startsWith("+++ ")) {
      const raw = line.slice(4).trim();
      if (raw === "/dev/null") {
        currentPath = null;
      } else {
        currentPath = raw.startsWith("b/") ? raw.slice(2) : raw;
        if (!byFile.has(currentPath)) byFile.set(currentPath, []);
      }
      continue;
    }
    if (line.startsWith("diff --git ")) {
      currentPath = null; // reset até o próximo "+++ b/..." confirmar o path
      continue;
    }
    if (currentPath && line.startsWith("+") && !line.startsWith("+++")) {
      byFile.get(currentPath).push(line.slice(1));
    }
  }
  return byFile;
}

/**
 * Pure: combina os dois sinais e devolve os findings — `[]` quando a branch
 * está limpa. `nameStatusEntries`/`addedLinesByFile` vêm de
 * `parseNameStatus`/`parseAddedLinesByFile` (produção) ou fixtures (teste).
 */
export function findDangerousDiffContent(nameStatusEntries, addedLinesByFile, baseEmailsByFile = new Map()) {
  const findings = [];

  for (const entry of nameStatusEntries) {
    if (!entry.status.startsWith("A") && !entry.status.startsWith("R")) continue;
    if (isRuntimeArtifactPath(entry.path)) {
      findings.push({
        path: entry.path,
        kind: "runtime-artifact",
        detail: "path bate padrão de artefato de runtime (_tmp_/data//*-backup*//dump/.cache/.tmp) — nunca deveria estar versionado",
      });
    }
  }

  for (const [path, lines] of addedLinesByFile.entries()) {
    // #16383: teste/fixture deixou de ser isento. Ali passa o que a allowlist
    // do repo aceita (fictício, projeto, institucional); fora de teste o
    // critério segue o de sempre.
    const fixture = isFixturePath(path);
    // #7244: isento fixo (`ALLOWLISTED_EMAILS`) dispensa só a linha cujos
    // ÚNICOS e-mails são literais de placeholder de UI. #7822: isento POR
    // ARQUIVO (`baseEmailsByFile.get(path)`) dispensa também os e-mails já
    // presentes na versão de BASE do MESMO arquivo — `undefined` (path fora
    // do Map: arquivo novo ou base não verificável, ver
    // `buildBaseEmailsByFile`) não isenta nada, então a linha segue barrada
    // por padrão (fail-closed). Nenhum dos dois é isenção por domínio (nem
    // RFC 2606): ver o porquê na docstring de `ALLOWLISTED_EMAILS`.
    const baseEmails = baseEmailsByFile.get(path);
    const emailLines = lines.filter(
      (l) =>
        EMAIL_RE.test(l) &&
        !isEmailLineFullyExempt(l, baseEmails) &&
        !(fixture && (l.match(new RegExp(EMAIL_RE, "g")) ?? []).every(isAllowedEmail)),
    );
    if (emailLines.length > 0) {
      findings.push({
        path,
        kind: "pii-email",
        detail: fixture
          ? `${emailLines.length} linha(s) de teste/fixture com e-mail fora de scripts/lib/email-allowlist.mjs (use example.com)`
          : `${emailLines.length} linha(s) adicionada(s) com padrão de e-mail fora de fixture/teste declarado`,
      });
    }
  }

  return findings;
}

/**
 * #16425 — critério do pre-push: quantas linhas têm algum e-mail fora de
 * `email-allowlist.mjs` e fora de `exempt` (e-mails que o arquivo já tinha).
 * Vale para qualquer caminho: barrar o push atinge toda sessão, então
 * `example.com` em código não conta, ao contrário do `gh pr create`. O teste
 * do `@` evita rodar a regex em linha longa sem e-mail possível.
 */
export function countDisallowedEmailLines(lines, exempt = new Set()) {
  const re = new RegExp(EMAIL_RE.source, "g");
  return lines.filter(
    (line) =>
      line.includes("@") &&
      (line.match(re) ?? []).some((e) => !isAllowedEmail(e) && !exempt.has(e.toLowerCase())),
  ).length;
}
