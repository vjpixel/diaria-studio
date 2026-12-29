/**
 * platform-config.ts — Schema Zod para platform.config.json (#632 Tier A)
 *
 * Bug-driver: #316 — gmailQuery referenciava label inexistente, inbox drain
 * abortava silenciosamente. Schema valida shape sem verificar existência do
 * label em runtime (isso requereria I/O extra); garante pelo menos que os
 * campos existem com tipos corretos.
 */

import { z } from "zod";
import { imageGeneratorConfigErrors } from "../image-backends.ts"; // #16125

const ScheduleSchema = z.object({
  d1: z.string(),
  d2: z.string(),
  d3: z.string(),
}).optional();

export const PlatformConfigSchema = z.object({
  // A chave de topo `newsletter` ("beehiiv") saiu no #14123: nenhum script a
  // lia (o envio é só Kit desde o #11225; leitura em
  // `publishing.newsletter.read_backend`/`subscriber_backend`). Config antiga
  // que ainda a traga passa pelo `.passthrough()` abaixo.
  publication_id: z.string().optional(),
  drive_sync: z.boolean().optional().default(true),
  drive_sync_conflict_tolerance_seconds: z.number().optional().default(10),
  // #16277: só assinatura ou local; API paga é recusada aqui e no resolvedor.
  image_generator: z.string().optional().default("codex").superRefine((val, ctx) => {
    for (const message of imageGeneratorConfigErrors({ image_generator: val })) {
      ctx.addIssue({ code: "custom", message });
    }
  }),
  // #17649: API paga só como último recurso; `_from` = AAMMDD da 1ª edição.
  image_generator_last_resort: z.string().optional().superRefine((val, ctx) => {
    for (const message of imageGeneratorConfigErrors({ image_generator_last_resort: val })) ctx.addIssue({ code: "custom", message });
  }),
  image_generator_last_resort_from: z.string().optional().superRefine((val, ctx) => {
    for (const message of imageGeneratorConfigErrors({ image_generator_last_resort_from: val })) ctx.addIssue({ code: "custom", message });
  }),
  // #16125: gerador por uso (eia | 2x1 | 4x5 | carrossel | video); uso ausente herda `image_generator`.
  // Validação pela mesma função do resolvedor, para as mensagens não divergirem.
  image_generator_by_use: z.record(z.string(), z.string()).optional().superRefine((val, ctx) => {
    if (!val) return;
    for (const message of imageGeneratorConfigErrors({ image_generator_by_use: val })) {
      ctx.addIssue({ code: "custom", message });
    }
  }),
  // #9088: backend Codex CLI (assinatura ChatGPT). Modelo SEMPRE explícito — a conta recusa o default do config global.
  codex: z.object({
    model: z.string().optional(),
    reasoning_effort: z.string().optional(),
    timeout_seconds: z.number().optional(),
    fallback: z.string().optional().superRefine((val, ctx) => {
      for (const message of imageGeneratorConfigErrors({ codex: { fallback: val } })) ctx.addIssue({ code: "custom", message });
    }),
  }).optional(),
  antigravity: z.object({
    model: z.string().min(1).optional(),
    timeout_seconds: z.number().positive().optional(),
    fallback: z.string().optional().superRefine((val, ctx) => {
      for (const message of imageGeneratorConfigErrors({ antigravity: { fallback: val } })) ctx.addIssue({ code: "custom", message });
    }),
  }).optional(),
  // Gemini: texto (tradução, monitor GEO) e imagem só como último recurso ou
  // à mão (#16277, #17649). `model` e `translate_model`.
  gemini: z.object({
    model: z.string().optional(),
  }).passthrough().optional(),

  inbox: z.object({
    enabled: z.boolean().optional().default(true),
    gmailQuery: z.string().optional(),
    address: z.string().email().optional(),
  }).optional(),

  publishing: z.object({
    newsletter: z.object({
      platform: z.string().optional(),
      template: z.string().optional(),
    }).optional(),
    social: z.object({
      linkedin: z.object({
        method: z.string().optional(),
        page_id: z.string().optional(),
        scheduled_posts_url: z.string().optional(),
        fallback_schedule: ScheduleSchema,
        day_offset: z.number().optional().default(0),
      }).optional(),
      facebook: z.object({
        method: z.string().optional(),
        fallback_schedule: ScheduleSchema,
        day_offset: z.number().optional().default(0),
      }).optional(),
      // #9568: slot "HH:MM" (BRT) do 4º post (USE MELHOR). null/ausente = feature
      // desligada. Formato validado em `use-melhor-post.ts` (fail-soft — valor
      // inválido desliga o 4º post, nunca derruba o parse do config).
      use_melhor_time: z.string().nullable().optional(),
    }).optional(),
  }).optional(),
}).passthrough();

export type PlatformConfig = z.infer<typeof PlatformConfigSchema>;

/** Parse + valida platform.config.json. Throws ZodError se shape inválido. */
export function parsePlatformConfig(raw: unknown): PlatformConfig {
  return PlatformConfigSchema.parse(raw);
}
