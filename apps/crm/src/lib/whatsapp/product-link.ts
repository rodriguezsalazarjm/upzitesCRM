import { prisma } from '../prisma';

/**
 * Enlace de WhatsApp de un producto: abre el chat con "Quiero comprar X" ya
 * escrito. La referencia le dice a Flow que producto es aunque el cliente
 * llegue desde Messenger, Instagram o una publicacion de Marketplace.
 */
const REF_LENGTH = 8;

export function buildProductWhatsAppUrl(phone: string, product: { id: string; name: string }) {
  // Sin signos de pregunta: una pregunta no cuenta como confirmacion de compra.
  const name = product.name.replace(/[¿?]/g, '').trim();
  const message = `Quiero comprar ${name}. Ref: ${product.id.slice(-REF_LENGTH)}`;
  return `https://wa.me/${phone.replace(/\D/g, '')}?text=${encodeURIComponent(message)}`;
}

export function productRefFrom(text: string | null | undefined) {
  return text?.match(/\bRef: ?([a-z0-9]{8})\b/i)?.[1].toLowerCase() ?? null;
}

export async function findProductByRef(workspaceId: string, text: string | null | undefined) {
  const ref = productRefFrom(text);
  if (!ref) return null;
  const found = await prisma.product.findMany({ where: { workspaceId, status: 'ACTIVE', id: { endsWith: ref } }, select: { id: true }, take: 2 });
  return found.length === 1 ? found[0].id : null;
}

/** Numero real al que mandar clientes. El de prueba de Meta (+1 555) no recibe a cualquiera. */
export async function salesWhatsAppNumber(workspaceId: string) {
  const channels = await prisma.whatsAppChannel.findMany({
    where: { workspaceId, status: 'CONNECTED', planLimitedAt: null },
    orderBy: { createdAt: 'asc' },
    select: { displayPhoneNumber: true },
  });
  return channels.map((channel) => channel.displayPhoneNumber.replace(/\D/g, '')).find((phone) => phone.length >= 8 && !phone.startsWith('1555')) ?? null;
}
