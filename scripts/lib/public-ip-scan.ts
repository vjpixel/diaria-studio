/**
 * public-ip-scan.ts (#16383)
 *
 * Acha IP público em `test/` e `scripts/`. Exemplo de IP usa as faixas de
 * documentação (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24, 2001:db8::/32)
 * ou privadas. A lista abaixo é só de exceções: IP público de terceiro ou
 * enchimento óbvio. Endereço nosso (de máquina ou rede) NUNCA entra nela.
 */
import { isIP } from "node:net";
import { isForbiddenIp } from "./safe-fetch.ts";

/** Públicos aceitos: resolvedores, provedores de terceiros e enchimento. */
export const PUBLIC_IP_EXCEPTIONS = new Set([
  // enchimento em teste
  "1.2.3.4", "1.2.3.5", "1.2.3.6", "2.2.2.2", "3.3.3.3", "4.4.4.4", "5.5.5.5", "5.6.7.8", "7.7.7.7", "9.9.9.9",
  // resolvedores públicos
  "1.1.1.1", "8.8.8.8", "8.8.4.4", "2606:4700:4700::1111",
  // vizinhos das faixas reservadas (teste de fronteira do safe-fetch)
  "100.63.255.255", "100.128.0.1", "172.32.0.1", "198.17.0.1", "198.20.0.1",
  // terceiros: example.com, CDN, GitHub, Google e o IP de envio da Brevo
  "93.184.216.34", "104.16.243.55", "104.21.39.165", "4.228.31.149", "209.85.220.41", "77.32.148.101",
  // registro AAAA público do apex (scripts/lib/apex-cutover.ts)
  "2001:12ff:0:2::95",
]);

// `Chrome/131.0.0.0` e `pacote==4.11.0.86` são versão, não endereço.
const IPV4 = /(?<![\w.]|==|[A-Za-z]\/)\d{1,3}(?:\.\d{1,3}){3}(?![\w]|\.\d)/g;
// Só unicast global (2000::/3); o resto de IPv6 não é público.
const IPV6 = /(?<![\w:.])[23][0-9a-fA-F]{3}:[0-9a-fA-F:]+[0-9a-fA-F](?![\w:])/g;

export type IpFinding = { file: string; line: number; ip: string };

export function isScannedForIps(file: string): boolean {
  return /^(test|scripts)\//.test(file);
}

/** Pure: IPs públicos fora das exceções no conteúdo de um arquivo. */
export function findPublicIps(file: string, content: string): IpFinding[] {
  if (!isScannedForIps(file)) return [];
  const out: IpFinding[] = [];
  content.split("\n").forEach((text, i) => {
    for (const re of [IPV4, IPV6]) {
      for (const [ip] of text.matchAll(re)) {
        if (isIP(ip) && !isForbiddenIp(ip) && !PUBLIC_IP_EXCEPTIONS.has(ip.toLowerCase())) {
          out.push({ file, line: i + 1, ip });
        }
      }
    }
  });
  return out;
}
