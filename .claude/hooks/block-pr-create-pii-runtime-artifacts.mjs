// PreToolUse hook — recusa `gh pr create` quando o CONTEÚDO DA BRANCH (diff
// contra `origin/master`/`master`, não só o comando em si) carrega um
// artefato de runtime versionado (`_tmp_*`, `data/**`, dumps/backups/caches)
// ou PII de assinante (regex de e-mail em linha ADICIONADA fora de
// fixture/teste declarado) — #6753.
//
// Incidente de origem: branch `continuo/fix-6678-brevo-diaria-origin`
// (commit `f107aa08`) misturou um fix legítimo (#6678) com scope creep +
// ~20 arquivos de dump em `scripts/_tmp_eng*/` contendo e-mail e
// `subscriber_id` reais de assinante. Dois commits de "limpeza" seguintes
// falharam: `.gitignore` não afeta arquivo já TRACKED, e `git rm --cached`
// deixou 1 arquivo pra trás (`scripts/_tmp_engagement_backup3/
// b29f6620_p1.json`, 100 registros de assinante) — que só foi achado ~14h
// depois pelo `daily-review` (#6691), já em `master`. Nenhum guard mecânico
// existia no caminho de abertura de PR pra pegar isso ANTES do merge; o
// review por PR do contínuo é auto-assinado (#6732), então esse gate também
// não protegia. Causa-raiz completa (a regra de `.gitignore` do #6541 estava
// SINTATICAMENTE morta por um comentário inline — `.gitignore` não suporta
// `# comentário` no fim da linha) e purga confirmada do histórico remoto:
// ver #6753 (comentário de fechamento) e PR #6707.
//
// Por que olhar o DIFF DA BRANCH inteira, não só o `git diff` sem stage ou o
// que este comando `Bash` adicionaria: o `.gitignore` protege só contra
// `git add` de arquivo NOVO — nunca contra um arquivo já TRACKED (que foi
// exatamente o modo de falha real). O guard aqui compara o HEAD da branch
// contra o merge-base com `origin/master`/`master` — cobre TUDO que a PR vai
// levar pra master, não só o commit mais recente, então mesmo se um commit
// de "limpeza" tivesse rodado só um `git rm --cached` incompleto (como
// aconteceu de verdade), o arquivo que sobrou ainda aparece como `A`
// (added) nesse diff acumulado.
//
// Dois sinais, cada um objetivo e barato (item 1/2 da proposta da issue —
// item 3, "fora do escopo declarado da issue", ficou de fora de propósito,
// porque exige julgamento de escopo que este guard não tenta fazer):
//
//   1. **Artefato de runtime tracked** (`isRuntimeArtifactPath`) — qualquer
//      arquivo NOVO (status `A`) ou renomeado PARA (status `R…`) um path que
//      bate um padrão de diretório/arquivo de runtime (`_tmp_*`, `data/**`,
//      `*-backup*/`, `*dump*`, `.cache/`, `*.tmp`). Estes NUNCA deveriam
//      estar versionados (mesmo invariante do CLAUDE.md — `data/` é
//      link pro Google Drive com `.gitignore` blanket).
//   2. **PII de e-mail em linha ADICIONADA** (`EMAIL_RE`). Em teste/fixture
//      (`isFixturePath`) só passa o que está em `scripts/lib/email-allowlist.mjs`
//      (#16383). Escaneia só as linhas
//      `+` do diff acumulado (não o arquivo inteiro), porque a maioria dos
//      arquivos do repo já tem e-mails legítimos e ESTÁVEIS em partes não
//      tocadas por esta PR (config do projeto, endereço interno em
//      comentário, domínio sintético de teste) — só o que esta BRANCH
//      efetivamente introduz de novo importa. Testado ao vivo contra o repo
//      real (260829): `platform.config.json`/`scripts/lib/clarice-db.ts`
//      têm dezenas de e-mails legítimos pré-existentes; escanear o arquivo
//      inteiro bloquearia qualquer PR futura que tocasse 1 linha desses
//      arquivos. Escanear só `+` evita esse falso positivo em massa E ainda
//      pega o caso real (o dump era 100% linhas novas — arquivo inteiro
//      recém-criado na branch).
//
// Fail-soft/fail-open em qualquer falha de infraestrutura (git indisponível,
// não é um repo, sem `origin/master` nem `master` resolvível, comando não
// reconhecido como `gh pr create`) — mesma filosofia dos hooks irmãos
// (`block-gh-pr-merge-subagent.mjs`, `block-branch-checkout-main.mjs`): um
// guard que não consegue AVALIAR o risco não pode travar `gh pr create`
// legítimo por um soluço de infra. A defesa em profundidade continua
// existindo (`daily-review`, review por PR) — este guard reduz a janela de
// exposição, não a substitui.
//
// Self-contained (nenhum import de `scripts/*.ts`) — mesma razão documentada
// nos hooks irmãos: um import estático de `.ts` quebra o hook inteiro,
// silenciosamente, num Node sem type-stripping nativo. As funções PURAS
// abaixo são exportadas (não duplicadas em outro arquivo) porque este
// próprio arquivo já é `.mjs` puro — `test/block-pr-create-pii-runtime-artifacts.test.ts`
// importa direto daqui, sem precisar de cópia.
//
// Schema do hook `PreToolUse`: mesmo contrato dos hooks irmãos — JSON no
// stdin com `session_id`/`tool_name`/`tool_input`, saída
// `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision:
// "deny", permissionDecisionReason: "..." } }` em stdout com exit 0 para
// bloquear; nenhuma saída para permitir (equivalente a "defer").

import { spawnSync } from "node:child_process";
import { dirname, join, resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripQuotedSpans } from "./lib/shell-quote-strip.mjs";
import { normalizeMsysPath } from "./lib/msys-path.mjs";
import { ghPrSegments, repoFromCwdOrigin, withoutMessageHeredocs } from "./lib/gh-target-repo.mjs";
import { runsGhPrCreate } from "./lib/gh-pr-create-command.mjs";
import { isAllowedEmail } from "../../scripts/lib/email-allowlist.mjs";

/**
 * Remove o CONTEÚDO de spans entre aspas (simples ou duplas), preservando
 * tudo fora deles. Duplicado de `block-branch-checkout-main.mjs`/
 * `block-gh-pr-merge-subagent.mjs` — mesma razão self-contained.
 */
export { stripQuotedSpans };

/**
 * `true` quando `command` contém `gh pr create` como comando REAL — início
 * de string ou depois de um separador de comando (`&&`/`;`/`|`/newline),
 * depois de remover o conteúdo de aspas (nunca casa uma citação de
 * "gh pr create" dentro de um `--body`/string). Versão simplificada
 * (booleana, não 3-state) de `isGhPrCreateCommand` em `pr-create-review.mjs`
 * — este guard é PreToolUse (decide ANTES da execução) e prefere fail-open
 * (não bloquear) quando o comando não é reconhecido com confiança, então o
 * 3º estado "unknown" colapsa em `false` aqui.
 *
 * **Exceção deliberada à regra "aspas nunca contam" (fleet review pós-PR
 * #6776, finding 1):** um `gh pr create` embrulhado em `bash -c "..."`/
 * `sh -c "..."`/`zsh -c "..."` é uma invocação REAL, não uma citação — mas
 * `stripQuotedSpans` remove o conteúdo de QUALQUER string entre aspas,
 * inclusive o argumento de `-c`, então a checagem principal (sobre o
 * comando stripado) nunca veria esse `gh pr create`. `containsShellWrappedGhPrCreate`
 * checa o comando BRUTO (não stripado) só quando há sinal de um
 * interpretador `-c`/`--command`, evitando reabrir a brecha original (uma
 * citação solta tipo `echo "rodar gh pr create depois"` continua sem
 * interpretador `-c`, então não é afetada).
 */
export function containsShellWrappedGhPrCreate(command) {
  if (typeof command !== "string") return false;
  return (
    /\b(?:bash|sh|zsh)\s+(?:-\w*c\w*\s|--command[= ])/i.test(command) &&
    /\bgh\s+pr\s+create\b/i.test(command)
  );
}

/**
 * Desde o #13550 a leitura pela posição de comando vem de `runsGhPrCreate`
 * (`lib/gh-pr-create-command.mjs`): atribuição de ambiente, `env`/`command`/
 * `time`/`nohup`, `&`, subshell e flag global do gh na frente do `gh pr
 * create` deixaram de tirar o comando deste guard (e dos que importam esta
 * função: typecheck, import de test runner, snapshot do orchestrator).
 */
export function isGhPrCreateCommand(command) {
  if (typeof command !== "string") return false;
  return runsGhPrCreate(command);
}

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
  /(^|\/)[\w.-]*[-_]backups?\.[^/]+$/i, // arquivo bare *-backup.ext / *_backups.ext
  /(^|\/)dumps?(\/|$)/i, // diretório (ou arquivo sem extensão) literalmente "dump"/"dumps"
  /(^|\/)dumps?\.[^/]+$/i, // arquivo bare "dump.ext"/"dumps.ext" (sem prefixo)
  /(^|\/)[\w.-]*[-_]dumps?\.[^/]+$/i, // arquivo *-dump.ext / *_dumps.ext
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
export const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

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
 * os valores. Acrescentar aqui exige a mesma prova: a estrutura inteira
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
    const path = status.startsWith("R") || status.startsWith("C") ? parts[2] : parts[1];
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

/** Monta a mensagem de recusa (nunca imprime o e-mail em si — só path +
 * contagem, #6753: evitar que a própria mensagem de bloqueio vire mais um
 * lugar onde a PII aparece em texto). */
export function buildDenyMessage(findings) {
  const lines = [
    "gh pr create bloqueado pelo guard mecânico de higiene de commit (#6753): a branch contém conteúdo perigoso que não deveria ir pra master.",
  ];
  for (const f of findings) {
    lines.push(`  - [${f.kind}] ${f.path} — ${f.detail}`);
  }
  lines.push(
    "Remova o(s) arquivo(s)/linha(s) acima da branch (git rm --cached + commit, ou reescreva o histórico da branch) antes de abrir a PR. " +
      "Se for falso positivo, confirme manualmente e peça pro editor revisar — este guard nunca deve ser contornado sem revisão humana.",
  );
  return lines.join("\n");
}

/** Resolve o alvo de comparação: a branch default do repo (`origin/HEAD`,
 * ex. `origin/main` no vjpixel/diaria-design, #10618), depois `origin/master`,
 * `origin/main`, `master`, `main`. `null` se nenhum resolver — o chamador
 * recusa (fail-closed): sem base não dá pra saber o que a PR leva. */
export function resolveBaseRef(cwd) {
  const head = runGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], cwd);
  const candidates = [head ? head.trim() : "", "origin/master", "origin/main", "master", "main"].filter(Boolean);
  for (const ref of candidates) {
    // windowsHide (#7959): sem isso, este `spawnSync("git", ...)` aloca
    // console próprio no Windows a cada `gh pr create` interceptado.
    const result = spawnSync("git", ["rev-parse", "--verify", ref], {
      cwd,
      encoding: "utf8",
      timeout: 15_000,
      windowsHide: true,
    });
    if (!result.error && result.status === 0) return ref;
  }
  return null;
}

function denyWith(reason) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  );
}

/**
 * #10618 — o repo que o `gh pr create` mira bate com o checkout que este
 * guard vai auditar? Devolve a mensagem de recusa, ou `null` quando está tudo
 * certo (nenhum repo explícito, ou explícito igual ao `origin` do checkout).
 */
export function repoMismatchReason(command, cwd, originOf = repoFromCwdOrigin) {
  const segments = ghPrSegments(command, ["create"]);
  if (segments.some((sg) => sg.source === "unparseable")) {
    return (
      "gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): o repo alvo (`-R`/`--repo`/URL/`GH_REPO`) " +
      "está ilegível ou contraditório — não dá pra saber qual checkout auditar. Use `owner/name` literal ou rode " +
      "de dentro do checkout do repo alvo, sem `-R`."
    );
  }
  const explicit = [...new Set(segments.filter((sg) => sg.repo).map((sg) => sg.repo))];
  if (explicit.length === 0) return null;
  const origin = originOf(cwd);
  if (explicit.length === 1 && origin === explicit[0]) return null;
  return (
    `gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): a PR mira ${explicit.join(", ")}, mas o ` +
    `checkout auditado ("${cwd}") é de ${origin ?? "repo indeterminado"} — o guard diffaria a branch errada. Rode o ` +
    "`gh pr create` de dentro do checkout do repo alvo (`cd <checkout> && gh pr create ...`)."
  );
}

function runGit(args, cwd) {
  // windowsHide (#7959): mesma razão do spawnSync acima.
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  if (result.error || result.status !== 0) return null;
  return result.stdout ?? "";
}

/**
 * Diretório de um `cd` explícito no PRÓPRIO comando interceptado (#7241).
 *
 * `cd <dir> && gh pr create …` é a forma como uma sessão que trabalha em
 * worktree tipicamente abre a PR — e `gh` age sobre o repositório do
 * diretório em que roda, ou seja, sobre `<dir>`. Esse é o sinal SEMÂNTICO
 * exato de qual repo o guard precisa inspecionar, e o único que não depende
 * de o harness ter atualizado o cwd da sessão antes do `PreToolUse` disparar
 * (a doc é explícita que `cwd` "follows Claude ... after Claude runs `cd`",
 * mas o `PreToolUse` corre ANTES da execução do comando, então um `cd` inline
 * no mesmo comando ainda não se refletiu no `cwd` do payload).
 *
 * Pega o ÚLTIMO `cd` que aparece antes do `gh pr create` (cobre
 * `cd a && cd b && gh pr create`); `cd` depois do `gh` é ignorado. Path
 * relativo é resolvido contra `base`. Devolve `null` quando não há `cd`, o
 * que é o caso comum e não tem nada de errado.
 */
/** `/c/...` do Git Bash para caminho do Node (#14216); vive em `./lib/msys-path.mjs` desde o #14321. */
export { normalizeMsysPath };

export function cdTargetFromCommand(command, base, platform = process.platform) {
  if (typeof command !== "string" || command === "") return null;
  // #14449: corpo de heredoc de mensagem é dado — uma menção a `gh pr create`
  // ou uma linha `cd x` lá dentro não é o `gh`/`cd` real do comando.
  command = withoutMessageHeredocs(command);
  const ghAt = command.search(/\bgh\s+pr\s+create\b/i);
  const scope = ghAt >= 0 ? command.slice(0, ghAt) : command;
  const re = /(?:^|&&|\|\||;|\n)\s*cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
  let alvo = null;
  for (let m = re.exec(scope); m !== null; m = re.exec(scope)) {
    alvo = m[1] ?? m[2] ?? m[3] ?? null;
  }
  if (alvo === null || alvo === "" || alvo === "-") return null;
  try {
    return resolvePath(typeof base === "string" && base !== "" ? base : process.cwd(), normalizeMsysPath(alvo, platform));
  } catch {
    return null;
  }
}

/**
 * Candidatos a raiz do repositório, em ordem de preferência (#7241).
 *
 * **O bug.** Até o #7241 o hook usava UM valor só — `join(hookDir, "..", "..")`.
 * Como `.claude/settings.json` registra todo hook por
 * `${CLAUDE_PROJECT_DIR}/.claude/hooks/*.mjs`, e a doc do Claude Code é
 * explícita que **`${CLAUDE_PROJECT_DIR}` "stays put" — segue apontando pra
 * raiz onde a SESSÃO começou, mesmo depois de entrar num worktree** —, esse
 * valor resolve pro checkout de origem, não pro diretório em que o
 * `gh pr create` de fato roda. Quem acompanha o worktree, pela mesma doc, é o
 * campo `cwd` do payload ("`cwd` follows Claude").
 *
 * As duas direções de falha, e a segunda é a grave:
 *   1. falso positivo — recusa PR limpa porque o checkout de origem está com
 *      outra branch suja (achado ao vivo 03/09/2026: PR de `#7234` recusada
 *      citando arquivos de `develop/fix-7101-7103-hub-prose-pass`, de outra
 *      sessão);
 *   2. falso NEGATIVO — branch de worktree com PII real PASSA, porque o guard
 *      olhou outra branch. O guard responde "limpo" sobre algo que nunca
 *      inspecionou. Mesma classe do #6090 ("guard defasado concorda com
 *      sujeito defasado"): não erra o julgamento, erra o SUJEITO.
 *
 * **Correção a uma versão anterior desta docstring (review da PR #7256).**
 * Ela afirmava que `hookDir` "NUNCA acompanha o worktree", como se valesse
 * para todo cenário. O reviewer apontou, com razão, que
 * `pr-create-review.mjs` documenta o oposto para subagente com
 * `isolation: "worktree"` ("derivar de `import.meta.url` … resolveria pra
 * dentro do worktree"). A doc oficial resolve a contradição a favor do
 * comportamento descrito acima para o caso DOCUMENTADO (sessão que entra em
 * worktree / roda `cd`), e deixa o caso de subagente isolado explicitamente
 * **não documentado**. Por isso `hookDir` não foi REMOVIDO: continua como
 * último candidato, cobrindo justamente o cenário em que ele é o certo.
 *
 * Ordem, do mais específico ao mais genérico:
 *   1. `cd` explícito do próprio comando — onde o `gh` vai de fato rodar;
 *   2. `payloadCwd` — o `cwd` do `PreToolUse`, que a doc garante acompanhar
 *      o worktree e os `cd` já executados;
 *   3. `process.cwd()` — o hook é spawnado no cwd corrente da sessão;
 *   4. `hookDir/../..` — comportamento histórico, e o caminho certo no caso
 *      de subagente isolado que a doc não cobre.
 *
 * Pura e exportada pra ser testável sem git: devolve os candidatos na ordem,
 * já deduplicados (normalizando `\` → `/` pra não repetir o mesmo path no
 * Windows) e sem entradas vazias.
 */
export function resolveRepoRootCandidates(payloadCwd, hookDir, command) {
  const seen = new Set();
  const out = [];
  const cdAlvo = cdTargetFromCommand(command, payloadCwd);
  for (const candidate of [cdAlvo, payloadCwd, process.cwd(), join(hookDir, "..", "..")]) {
    if (typeof candidate !== "string" || candidate.trim() === "") continue;
    const norm = candidate.replaceAll("\\", "/").replace(/\/+$/, "");
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(candidate);
  }
  return out;
}

/**
 * Primeiro candidato que é de fato um repo git — devolve o toplevel resolvido
 * por `git rev-parse --show-toplevel` (num worktree isso devolve o path do
 * WORKTREE, que é exatamente o que se quer). `null` se nenhum resolver, e aí
 * o chamador faz fail-open como já fazia pros demais erros de git.
 */
export function resolveGitRoot(candidates, gitRunner = runGit) {
  for (const candidate of candidates) {
    const top = gitRunner(["rev-parse", "--show-toplevel"], candidate);
    if (top === null) continue;
    const trimmed = top.trim();
    if (trimmed !== "") return trimmed;
  }
  return null;
}

// #2019-style CLI guard — só roda o corpo do hook quando este arquivo é o
// entrypoint (nunca ao ser importado por test/block-pr-create-pii-runtime-artifacts.test.ts).
/**
 * Primeiro filtro do hook: só Bash com `gh pr create`. Exportado para o
 * despachante único (#14045), que só spawna este hook quando ele se aplica;
 * o CLI abaixo usa a mesma função, então o filtro dos dois é um só.
 */
export function appliesTo(payload) {
  if (payload.tool_name && payload.tool_name !== "Bash") return false;
  return isGhPrCreateCommand(payload.tool_input?.command);
}

const _argv1 = process.argv[1]?.replaceAll("\\", "/") ?? "";
if (
  // #9197: path com espaço/não-ASCII chega percent-encoded em import.meta.url
  (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) ||
  import.meta.url === `file://${_argv1}` ||
  import.meta.url === `file:///${_argv1.replace(/^\//, "")}`
) {
  let data = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => (data += chunk));
  process.stdin.on("end", () => {
    try {
      const payload = JSON.parse(data || "{}");
      if (!appliesTo(payload)) return;
      const command = payload.tool_input?.command;

      const hookDir = dirname(fileURLToPath(import.meta.url));
      // #7241 — o diretório de onde o `gh pr create` SAIU, não o path do hook.
      // Ver `resolveRepoRootCandidates` pro porquê (o valor antigo era cego a
      // worktree e fazia o guard julgar a branch errada).
      const cwd = resolveGitRoot(resolveRepoRootCandidates(payload.cwd, hookDir, command));
      if (cwd === null) return; // fail-open: nenhum candidato é repo git
      // #10618: este guard vale pra PR de QUALQUER repo (inclusive o
      // vjpixel/diaria-design) — é guard de segurança (PII/artefato de
      // runtime), não regra editorial do diaria-studio. Não pular por repo.
      // Mas ele só sabe auditar o checkout em `cwd`: um `-R`/URL/GH_REPO que
      // aponte pra OUTRO repo (ou ilegível) faria o guard diffar a branch
      // errada — recusa com instrução em vez de passar sem ter olhado.
      const mismatch = repoMismatchReason(command, cwd);
      if (mismatch) {
        denyWith(mismatch);
        return;
      }

      const baseRef = resolveBaseRef(cwd);
      // #10618: fail-CLOSED — antes era `return` (fail-open), e o diaria-design
      // (branch default `main`) passava sem auditoria nenhuma.
      if (!baseRef) {
        denyWith(
          `gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): não achei a branch base em "${cwd}" ` +
            "(origin/HEAD, origin/master, origin/main, master, main) — sem base não dá pra auditar o que a PR leva. " +
            "Rode `git fetch origin` (ou `git remote set-head origin -a`) e tente de novo.",
        );
        return;
      }

      const mergeBase = runGit(["merge-base", baseRef, "HEAD"], cwd);
      const base = mergeBase === null ? "" : mergeBase.trim();
      if (!base) {
        denyWith(
          `gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): sem merge-base entre ${baseRef} e HEAD ` +
            `em "${cwd}" — não dá pra auditar o que a PR leva. Confira a branch e rode \`git fetch origin\`.`,
        );
        return;
      }

      const nameStatusRaw = runGit(["diff", "--name-status", base, "HEAD"], cwd);
      const diffRaw = nameStatusRaw === null ? null : runGit(["diff", base, "HEAD"], cwd);
      if (nameStatusRaw === null || diffRaw === null) {
        // #10618: fail-CLOSED — sem o diff não dá pra saber o que a PR leva.
        denyWith(
          `gh pr create bloqueado pelo guard de PII/artefato (#6753/#10618): \`git diff ${base}..HEAD\` falhou em ` +
            `"${cwd}" — não dá pra auditar o que a PR leva. Confira o checkout e tente de novo.`,
        );
        return;
      }

      const nameStatusEntries = parseNameStatus(nameStatusRaw);
      const addedLinesByFile = parseAddedLinesByFile(diffRaw);
      // #7822 — isenta linha `+` cujo e-mail já estava na BASE do MESMO
      // arquivo. `readBaseEmailSet` via `runGit` devolve `null` em qualquer
      // falha de leitura (git indisponível, path sem base) e
      // `buildBaseEmailsByFile` propaga isso como "path fora do Map" —
      // fail-CLOSED aqui é intencional, ao contrário do resto deste hook:
      // ver a docstring de `buildBaseEmailsByFile`/`readBaseEmailSet`.
      const baseEmailsByFile = buildBaseEmailsByFile(
        nameStatusEntries,
        addedLinesByFile.keys(),
        base,
        cwd,
        runGit,
      );
      // #9414 — remetentes públicos em `newsletter_auto_capture.senders`.
      addStructuralExemptions(baseEmailsByFile, addedLinesByFile.keys(), "HEAD", cwd, runGit);
      const findings = findDangerousDiffContent(nameStatusEntries, addedLinesByFile, baseEmailsByFile);

      if (findings.length > 0) {
        process.stdout.write(
          JSON.stringify({
            hookSpecificOutput: {
              hookEventName: "PreToolUse",
              permissionDecision: "deny",
              permissionDecisionReason: buildDenyMessage(findings),
            },
          }),
        );
      }
      // Sem findings: não emitir nada — cai no fluxo normal de permissão.
    } catch {
      // Fail-open, sempre: um hook quebrado não pode travar `gh pr create`
      // legítimo de uma sessão coordenadora ou interativa comum.
    }
  });
}

