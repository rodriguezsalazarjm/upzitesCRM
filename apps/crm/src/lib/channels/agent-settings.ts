import { z } from 'zod';
import type { Channel } from '../../../generated/prisma/client';
import { bestMatch, CATALOG_QUESTION, terms } from '../agents/rules-provider';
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

export type ChoosableProduct = { id: string; name: string; description?: string | null; salesBrain?: { productWhat: string | null; idealFor: string | null } | null };
export const CHOOSABLE_PRODUCT = { id: true, name: true, description: true, salesBrain: { select: { productWhat: true, idealFor: true } } } as const;

const phrase = (text: string) => ` ${text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(' ')} `;

/** Producto que el cliente eligio sin dudas: lo nombro, o respondio a la lista que se le envio. */
export function chosenProduct(products: ChoosableProduct[], text: string, lastReply: string | null = null): string | null {
  const said = phrase(text);
  const asked = terms(text);
  const named = products
    .map((product) => {
      // "Cocina una vez, come toda la semana" se nombra por su primera parte.
      const short = phrase(product.name.split(/[,:(|·–—]/)[0]);
      const words = [...terms(product.name)];
      const full = words.length > 0 && words.every((word) => asked.has(word));
      return { id: product.id, weight: full || (short.trim().includes(' ') && said.includes(short)) ? words.length : 0 };
    })
    .filter((product) => product.weight > 0)
    .sort((a, b) => b.weight - a.weight)[0];
  if (named) return named.id;
  if (!lastReply?.startsWith(CATALOG_QUESTION)) return null;

  const number = text.trim().match(/^(?:(?:el|la|opcion|opción|numero|número|n°)\s+)*(\d{1,2})[.)!]*$/i)?.[1];
  if (number) {
    const line = lastReply.split('\n').find((item) => item.startsWith(`${number}. `));
    return products.find((product) => line?.startsWith(`${number}. ${product.name} — `))?.id ?? null;
  }
  // "el de parejas": gana el que mas calza; si empatan no se adivina.
  const scored = products
    .map((product) => {
      const known = terms([product.name, product.description, product.salesBrain?.productWhat, product.salesBrain?.idealFor].filter(Boolean).join(' '));
      return { id: product.id, score: [...asked].filter((word) => known.has(word)).length };
    })
    .sort((a, b) => b.score - a.score);
  return scored[0]?.score > 0 && scored[0].score !== scored[1]?.score ? scored[0].id : null;
}

/** Lo ultimo que se le escribio al cliente en esta conversacion. */
export async function lastReplyIn(workspaceId: string, conversationId: string) {
  const message = await prisma.message.findFirst({ where: { workspaceId, conversationId, direction: 'OUTBOUND' }, orderBy: { createdAt: 'desc' }, select: { text: true } });
  return message?.text ?? null;
}

/**
 * Producto del que habla el cliente. Cambia el actual solo si nombra otro
 * completo; si no, el que ya venia, el mas parecido, el elegido para la cuenta
 * o el unico que hay.
 */
export function pickProduct(products: ChoosableProduct[], text: string, currentId: string | null, defaultId: string | null, lastReply: string | null = null): string | null {
  const chosen = chosenProduct(products, text, lastReply);
  if (chosen) return chosen;
  const active = (id: string | null) => (id && products.some((product) => product.id === id) ? id : null);
  return (
    active(currentId) ??
    bestMatch(products.map((product) => ({ id: product.id, question: product.name })), text)?.id ??
    active(defaultId) ??
    (products.length === 1 ? products[0].id : null)
  );
}
