/**
 * Conferência do header `Host` para servidor HTTP local (#16367): o bind em
 * loopback não barra página de outro domínio que resolva para 127.0.0.1 (DNS
 * rebinding), e o `Host` é o que a denuncia.
 */

export const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** `host[:porta]` -> `{ host: "host[:porta]" normalizado, hostname }`, ou `null`. */
export function parseAuthority(value: string): { host: string; hostname: string } | null {
  if (!value || /[\s/\\?#@,]/.test(value)) return null;
  try {
    const url = new URL(`http://${value}`);
    return { host: url.host, hostname: url.hostname.replace(/\.$/, "") };
  } catch {
    return null;
  }
}

/** `true` só quando o header `Host` aponta para loopback, em qualquer porta. */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  const target = parseAuthority(host ?? "");
  return target !== null && LOOPBACK_HOSTS.has(target.hostname);
}
