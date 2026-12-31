import { z } from 'zod';
import type { Channel } from '../../../generated/prisma/client';
import { bestMatch, terms } from '../agents/rules-provider';
import { prisma } from '../prisma';

/**
 * Atencion automatica de Instagram y Messenger: quien responde, sobre que
 * producto y donde se cierra la venta. Vive en `ChannelAccount.metadata.agent`.
 * Apagada por defecto: conectar una cuenta no la pone a responder sola.
 */
export const channelAgentSchema = z
  .object({
    enabled: z.boolean(),
    productId: z.string().min(1).nullable(),
    /** WHATSAPP: al confirmar, se envia al cliente al numero conectado. CHECKOUT: enlace de pago ahi mismo. */
    closeOn: z.enum(['WHATSAPP', 'CHECKOUT']),
  })
  .strict();
export type ChannelAgentSettings = z.infer<typeof channelAgentSchema>;

export function readChannelAgent(metadata: unknown): ChannelAgentSettings {
  const parsed = channelAgentSchema.safeParse((metadata as { agent?: unknown } | null)?.agent);
  return parsed.success ? parsed.data : { enabled: false, productId: null, closeOn: 'WHATSAPP' };
}

/** Reconectar una cuenta reescribe su metadata: la configuracion del agente se conserva. */
export async function metadataKeepingAgent<T extends object>(workspaceId: string, channel: Channel, externalAccountId: string, metadata: T) {
  const previous = await prisma.channelAccount.findFirst({ where: { workspaceId, channel, externalAccountId }, select: { metadata: true } });
  const agent = (previous?.metadata as { agent?: unknown } | null)?.agent;
  return agent ? { ...metadata, agent: readChannelAgent(previous?.metadata) } : metadata;
}

/**
 * Producto del que habla el cliente. Cambia el actual solo si nombra otro
 * completo; si no, el que ya venia, el mas parecido, el elegido para la cuenta
 * o el unico que hay.
 */
export function pickProduct(products: { id: string; name: string }[], text: string, currentId: string | null, defaultId: string | null): string | null {
  const asked = terms(text);
  const named = products
    .map((product) => ({ id: product.id, words: [...terms(product.name)] }))
    .filter((product) => product.words.length > 0 && product.words.every((word) => asked.has(word)))
    .sort((a, b) => b.words.length - a.words.length)[0];
  if (named) return named.id;
  const active = (id: string | null) => (id && products.some((product) => product.id === id) ? id : null);
  return (
    active(currentId) ??
    bestMatch(products.map((product) => ({ id: product.id, question: product.name })), text)?.id ??
    active(defaultId) ??
    (products.length === 1 ? products[0].id : null)
  );
}
