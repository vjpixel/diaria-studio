/** Mascara qualquer coisa com cara de token antes de ir pra `detail`/log. */
export function redactSecrets(s: string): string {
  return s
    // #16294: chave Google (39 chars, abaixo do corte genérico), token OAuth
    // `ya29.`, cabeçalho Bearer e segredo em query string de URL.
    .replace(/AIza[\w-]{10,}/g, "<chave-google>")
    .replace(/ya29\.[\w-]+/g, "ya29.***")
    .replace(/(Bearer )[^&\s"']+/g, "$1***")
    .replace(/([?&](?:key|code|access_token|refresh_token|client_secret)=)[^&\s"']+/g, "$1***")
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, "<jwt-redigido>")
    .replace(/\b(sk|rt|sess)-[A-Za-z0-9_-]{8,}/g, "$1-***")
    .replace(/[A-Za-z0-9_-]{40,}/g, "<token-redigido>");
}
