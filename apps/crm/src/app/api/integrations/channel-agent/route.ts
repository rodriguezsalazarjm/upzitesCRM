import { NextResponse } from 'next/server';
import { requireCurrentUser } from '@/lib/auth';
import { channelAgentSchema, readChannelAgent } from '@/lib/channels/agent-settings';
import { canManageChannels } from '@/lib/conversations';
import { recordAudit } from '@/lib/domain/audit';
import { prisma } from '@/lib/prisma';
import { buildProductWhatsAppUrl, salesWhatsAppNumber } from '@/lib/whatsapp/product-link';

export const dynamic = 'force-dynamic';

const accountOf = (workspaceId: string, id: string | null) =>
  prisma.channelAccount.findFirst({ where: { id: id ?? '', workspaceId, channel: { in: ['INSTAGRAM', 'MESSENGER'] } }, select: { id: true, metadata: true } });
const activeProducts = (workspaceId: string) => prisma.product.findMany({ where: { workspaceId, status: 'ACTIVE' }, orderBy: { name: 'asc' }, select: { id: true, name: true } });

export async function GET(request: Request) {
  const user = await requireCurrentUser();
  const account = await accountOf(user.workspace.id, new URL(request.url).searchParams.get('channelAccountId'));
  if (!account) return NextResponse.json({ message: 'Cuenta no encontrada.' }, { status: 404 });
  const [products, phone] = await Promise.all([activeProducts(user.workspace.id), salesWhatsAppNumber(user.workspace.id)]);
  return NextResponse.json({
    data: readChannelAgent(account.metadata),
    products: products.map((product) => ({ ...product, whatsappUrl: phone ? buildProductWhatsAppUrl(phone, product) : null })),
    whatsappReady: phone !== null,
  });
}

export async function POST(request: Request) {
  const user = await requireCurrentUser();
  if (!canManageChannels(user.role)) return NextResponse.json({ message: 'Solo el owner o un admin puede cambiar esto.' }, { status: 403 });
  const { channelAccountId, ...rest } = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const parsed = channelAgentSchema.safeParse(rest);
  if (!parsed.success) return NextResponse.json({ message: 'Revisa los datos.' }, { status: 400 });
  const account = await accountOf(user.workspace.id, typeof channelAccountId === 'string' ? channelAccountId : null);
  if (!account) return NextResponse.json({ message: 'Cuenta no encontrada.' }, { status: 404 });

  const { enabled, productId, closeOn } = parsed.data;
  if (productId && !(await activeProducts(user.workspace.id)).some((product) => product.id === productId)) {
    return NextResponse.json({ message: 'Ese producto no está publicado.' }, { status: 400 });
  }
  if (enabled && closeOn === 'WHATSAPP' && !(await salesWhatsAppNumber(user.workspace.id))) {
    return NextResponse.json({ message: 'Primero conecta un número real de WhatsApp, o elige cerrar con el enlace de pago.' }, { status: 400 });
  }
  await prisma.channelAccount.updateMany({
    where: { id: account.id, workspaceId: user.workspace.id },
    data: { metadata: { ...((account.metadata as object | null) ?? {}), agent: parsed.data } },
  });
  await recordAudit({ workspaceId: user.workspace.id, actorId: user.id, action: 'channel.agent_updated', entity: 'ChannelAccount', entityId: account.id, metadata: parsed.data });
  return NextResponse.json({ ok: true });
}
