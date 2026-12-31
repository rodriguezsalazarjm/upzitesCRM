/**
 * Vender un infoproducto SIN IA, de punta a punta contra la base de pruebas:
 * lead pregunta -> responde con lo cargado -> "sí" -> enlace de pago -> pago
 * aprobado -> acceso digital entregado. Nada sale a la red: los mensajes quedan
 * en cola y el outbox no se procesa.
 *
 * Uso, desde apps/crm: pnpm exec tsx scripts/smoke-rules-agent.ts
 */
import './fixtures/test-environment';
import { AgentKind, ConsentChannel, ConversationMode, MessageDirection, MessageSenderType, PaymentStatus, PlanCode, WhatsAppChannelStatus, WorkspaceRole } from '../generated/prisma/client';
import { ModelProviderError, type ModelProvider } from '../src/lib/agents/provider';
import { FallbackProvider } from '../src/lib/agents/rules-provider';
import { runAgent } from '../src/lib/agents/runner';
import { assignCompSubscription } from '../src/lib/billing/subscription-admin';
import { processOrderPayment } from '../src/lib/commerce/payment-webhook';
import { grantConsent } from '../src/lib/domain/consent';
import { encryptSecret } from '../src/lib/crypto';
import { crossTenantPrisma, prisma } from '../src/lib/prisma';
import { saveProductSalesBrain } from '../src/lib/product-sales-brain/service';
import { createCustomerWorkspace } from '../src/lib/subscription';

process.env.OPENAI_API_KEY = '';
process.env.PLATFORM_EMAIL_FROM = '';
const stamp = Date.now();
let failures = 0;
let total = 0;
function check(name: string, ok: boolean, detail: unknown = '') {
  total += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FALLA'}  ${name}${ok ? '' : ` — ${JSON.stringify(detail)}`}`);
}

const created = await createCustomerWorkspace({ companyName: `rules-${stamp}`, ownerName: 'Owner', email: `rules-${stamp}@rules.test`, password: 'contrasena-de-prueba-1234' });
const workspaceId = created.workspace.id;
try {
  await assignCompSubscription({ workspaceId, planCode: PlanCode.SCALE, via: 'cli', reason: 'smoke rules' });
  await prisma.workspaceActivation.upsert({ where: { workspaceId }, create: { workspaceId, status: 'ACTIVE', activatedAt: new Date() }, update: { status: 'ACTIVE', activatedAt: new Date() } });
  const product = await prisma.product.create({ data: { workspaceId, name: '5 minutos con Dios', description: 'Guía de oración de 30 días.', type: 'DIGITAL', status: 'ACTIVE', currency: 'CLP', variants: { create: { name: 'Completo', priceMinor: 9990, isDefault: true } }, assets: { create: { workspaceId, kind: 'LINK', format: 'LINK', name: 'Acceso', target: 'https://example.test/app' } } } });
  await saveProductSalesBrain({ userId: created.user.id, workspaceId, role: WorkspaceRole.OWNER }, product.id, {
    productWhat: '', idealFor: '', problems: '', benefits: '', differentiators: '', targetAudience: '', buyerPersona: '', socialProof: '', guarantee: '10 días de garantía.', policies: '', salesTone: '', prohibitedClaims: '', askWhen: '', offerWhen: '', checkoutWhen: '', insistWhen: '', stopWhen: '', handoffWhen: '', specialInstructions: '',
    faqs: [{ question: '¿Cómo recibo el producto?', answer: 'Te llega por correo al pagar.' }, { question: '¿Hay descuento?', answer: 'Hoy tienes 10% de descuento en el Premium.' }],
    objections: [{ objection: 'Está caro', response: 'Es un pago único, sin suscripción.' }],
  });
  const definition = await prisma.agentDefinition.findFirstOrThrow({ where: { workspaceId, key: AgentKind.SALES }, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } });
  await prisma.agentVersion.update({ where: { id: definition.versions[0].id }, data: { status: 'PUBLISHED' } });
  const channel = await prisma.whatsAppChannel.create({ data: { workspaceId, wabaId: `w-${stamp}`, phoneNumberId: `p-${stamp}`, displayPhoneNumber: '+56900000000', status: WhatsAppChannelStatus.CONNECTED, accessTokenEncrypted: encryptSecret('token'), lastHealthCheckAt: new Date(), webhookSubscribedAt: new Date() } });
  const contact = await prisma.contact.create({ data: { workspaceId, firstName: 'Ana', lastName: 'Prueba', email: `ana-${stamp}@rules.test`, phone: `+569${String(stamp).slice(-8)}` } });
  await grantConsent({ workspaceId, contactId: contact.id, channel: ConsentChannel.WHATSAPP, source: 'smoke-rules' });
  const conversation = await prisma.conversation.create({ data: { workspaceId, channelId: channel.id, contactId: contact.id, productId: product.id, mode: ConversationMode.AI_ACTIVE, customerServiceWindowEndsAt: new Date(Date.now() + 86_400_000) } });

  async function lead(text: string, provider?: ModelProvider) {
    await prisma.message.create({ data: { workspaceId, conversationId: conversation.id, direction: MessageDirection.INBOUND, senderType: MessageSenderType.CONTACT, type: 'TEXT', text, status: 'DELIVERED' } });
    return runAgent({ workspaceId, conversationId: conversation.id, provider });
  }
  const lastSent = async () => (await prisma.message.findFirst({ where: { conversationId: conversation.id, direction: MessageDirection.OUTBOUND }, orderBy: { createdAt: 'desc' } }))?.text ?? '';

  const hello = await lead('Hola, me interesa');
  check('Saluda y presenta el producto con su precio', /5 minutos con Dios[\s\S]*\$9\.990/.test(hello.reply ?? ''), hello);
  check('La respuesta queda en cola para el cliente', (await lastSent()) === hello.reply);
  const how = await lead('¿cómo lo recibo?');
  check('Responde la pregunta frecuente correcta', /^Te llega por correo/.test(how.reply ?? ''), how);
  const offer = await lead('¿tienen descuento?');
  check('Un descuento cargado por el negocio sí se envía', /^Hoy tienes 10%/.test(offer.reply ?? ''), offer);
  const yes = await lead('Sí');
  check('Un "Sí" crea y envía el enlace de pago', yes.toolCalls?.[0]?.ok === true && /https?:\/\/\S+/.test(yes.reply ?? ''), yes);

  const order = await prisma.customerOrder.findFirstOrThrow({ where: { workspaceId, conversationId: conversation.id } });
  check('El pedido lleva el precio del catálogo', order.total === 9990 && order.currency === 'CLP', order.total);
  await processOrderPayment({ orderId: order.id, externalPaymentId: `rules-${stamp}`, status: PaymentStatus.APPROVED, rawStatus: 'approved', amount: order.total, currency: 'CLP', baseUrl: 'http://localhost', workspaceId, externalReference: order.id });
  const delivery = await prisma.digitalDelivery.findFirst({ where: { workspaceId, orderId: order.id } });
  check('Al aprobarse el pago se genera el acceso', Boolean(delivery), delivery);

  const broke: ModelProvider = { name: 'openai', complete: async () => { throw new ModelProviderError('sin saldo', true, 'insufficient_quota'); } };
  const fallback = await lead('¿tiene garantía?', new FallbackProvider(broke));
  check('Sin saldo en OpenAI responde igual', /^10 días de garantía/.test(fallback.reply ?? ''), fallback);
  const credits = await prisma.usageRecord.aggregate({ where: { workspaceId, metric: 'ai_credits' }, _sum: { quantity: true } });
  check('No consume créditos de IA', (credits._sum.quantity ?? 0) === 0, credits);

  const unknown = await lead('¿sirve para un grupo de catequesis?');
  const after = await prisma.conversation.findUniqueOrThrow({ where: { id: conversation.id } });
  check('Lo que no sabe pasa a una persona', unknown.escalated === true && after.mode === ConversationMode.HUMAN_ACTIVE, { unknown, mode: after.mode });
} finally {
  await crossTenantPrisma.platformAuditLog.deleteMany({ where: { OR: [{ targetWorkspaceId: workspaceId }, { actorUserId: created.user.id }] } });
  await crossTenantPrisma.workspace.deleteMany({ where: { id: workspaceId } });
  await crossTenantPrisma.user.deleteMany({ where: { id: created.user.id } });
}
console.log(`\n== Resultado: ${total - failures}/${total} pruebas OK ==`);
await prisma.$disconnect();
if (failures > 0) process.exit(1);
