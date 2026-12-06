/**
 * scripts/lib/shared/private-claude-link.ts (#14825)
 *
 * Link do claude.ai que só abre para quem está logado na conta do editor:
 * conversa (`/chat/…`), projeto (`/project/…`), artefato NÃO publicado
 * (`/artifacts/…`) e telas da conta (`/new`, `/recents`, `/settings`). O
 * leitor que clica cai numa tela de login ou de "sem acesso".
 *
 * Incidente que motivou (#14825): a caixa do quiz agendada para a 261207
 * (#14819) foi escrita com o link de um artefato do Claude ainda privado; o
 * quiz depois foi publicado em diar.ia.br/quiz/nivel-ia (#14820), e o snippet
 * vive em `data/snippets/` (fora do git, #5227), onde nenhum commit o revisa.
 *
 * Fica de fora o que é público por construção: `claude.ai/public/artifacts/…`
 * (artefato publicado), `claude.ai/share/…` (conversa compartilhada), a home e
 * páginas institucionais, e `claude.site` (domínio antigo de publicação).
 */

const PRIVATE_FIRST_SEGMENTS: ReadonlySet<string> = new Set([
  "chat",
  "project",
  "projects",
  "artifacts",
  "new",
  "recents",
  "settings",
]);

const URL_RE = /https?:\/\/[^\s)<>\]"']+/gi;

/** `true` quando `url` é um endereço do claude.ai que exige o login do dono. */
export function isPrivateClaudeUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "claude.ai" && host !== "www.claude.ai") return false;
  const first = parsed.pathname.split("/").filter(Boolean)[0]?.toLowerCase();
  return first !== undefined && PRIVATE_FIRST_SEGMENTS.has(first);
}

/** Primeiro link privado do claude.ai em `text` (markdown ou texto cru), ou `null`. */
export function findPrivateClaudeLink(text: string): string | null {
  for (const m of text.matchAll(URL_RE)) {
    if (isPrivateClaudeUrl(m[0])) return m[0];
  }
  return null;
}
