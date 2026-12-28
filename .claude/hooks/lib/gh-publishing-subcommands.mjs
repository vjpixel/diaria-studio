// Subcomandos do `gh` que publicam texto no GitHub (#16623): tabela única do
// hook `block-gh-comment-secrets.mjs` e do wrapper do Hermes
// (`hermes/scripts/lib/gh-wrapper-core.mjs`). Entrada só num dos dois lados era
// comando publicando sem checagem de segredo no outro.
//
// `repo` só publica quando traz `-d`/`--description`; cada consumidor confere
// isso. `gh api` não entra: publica conforme método e campos, não subcomando.
// `new` é o apelido de `create` no `gh`.

const PR_ISSUE = ["comment", "create", "new", "edit", "review", "close", "reopen", "revert"];

export const GH_PUBLISHING_SUBCOMMANDS = Object.freeze({
  pr: Object.freeze([...PR_ISSUE, "merge"]),
  issue: Object.freeze([...PR_ISSUE]),
  release: Object.freeze(["create", "new", "edit", "upload"]),
  gist: Object.freeze(["create", "new", "edit", "rename"]),
  repo: Object.freeze(["create", "new", "edit"]),
});
