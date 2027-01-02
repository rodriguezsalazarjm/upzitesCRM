/**
 * Messenger -> WhatsApp, de punta a punta contra la base de pruebas: el cliente
 * escribe a la Pagina, el agente responde, al confirmar recibe el enlace de
 * WhatsApp, y al llegar ahi Flow reconoce el producto y envia el pago.
 * La red esta simulada: ningun mensaje sale.
 *
 * Uso, desde apps/crm: pnpm exec tsx scripts/smoke-messenger-agent.ts
 */
import './fixtures/test-environment';
import { AgentKind, PlanCode, WhatsAppChannelStatus } from '../generated/prisma/client';
import { runAgent } from '../src/lib/agents/runner';
import { assignCompSubscription } from '../src/lib/billing/subscription-admin';
import { pickProduct } from '../src/lib/channels/agent-settings';
import { processChannelEvent } from '../src/lib/channels/process';
import { loadPublicProduct, startProductCheckout } from '../src/lib/commerce/product-checkout';
import { productCheckoutUrl } from '../src/lib/commerce/product-link';
import { duplicateStudioProduct, getStudioProduct, saveStudioProduct } from '../src/lib/commerce/product-studio/service';
import { encryptSecret } from '../src/lib/crypto';
import { ingestMessengerWebhook } from '../src/lib/messenger/inbound';
import { crossTenantPrisma, prisma } from '../src/lib/prisma';
import { createCustomerWorkspace } from '../src/lib/subscription';
import { runInboundJobs } from '../src/lib/jobs/runner';
import { createHmac } from 'node:crypto';
import { POST as instagramWebhook } from '../src/app/api/webhooks/instagram/route';
import { getOnboardingState } from '../src/lib/onboarding/steps';
import { listChannels } from '../src/lib/whatsapp/channel-manager';
import { ingestWebhookEvent, processWebhookEvent } from '../src/lib/whatsapp/inbound';
import { GET as getSettings, POST as saveSettings } from '../src/app/api/integrations/channel-agent/route';
import { asUser } from './fixtures/request-context';

process.env.OPENAI_API_KEY = '';
process.env.PLATFORM_EMAIL_FROM = '';
const sent: string[] = [];
globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
  if (!/^https:\/\/graph\.(facebook|instagram)\.com\//.test(String(url))) throw new Error('Red bloqueada en la prueba.');
  sent.push((JSON.parse(String(init?.body)) as { message: { text: string } }).message.text);
  return Response.json({ message_id: `mid-${sent.length}` });
}) as typeof fetch;

const stamp = Date.now();
let failures = 0;
let total = 0;
function check(name: string, ok: boolean, detail: unknown = '') {
  total += 1;
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FALLA'}  ${name}${ok ? '' : ` — ${JSON.stringify(detail)}`}`);
}

const drain = () => runInboundJobs({ workspaceId });
const created = await createCustomerWorkspace({ companyName: `msgr-${stamp}`, ownerName: 'Owner', email: `msgr-${stamp}@msgr.test`, password: 'contrasena-de-prueba-1234' });
const workspaceId = created.workspace.id;
const session = { id: created.user.id, workspaceId };
try {
  await assignCompSubscription({ workspaceId, planCode: PlanCode.SCALE, via: 'cli', reason: 'smoke messenger' });
  await prisma.workspaceActivation.upsert({ where: { workspaceId }, create: { workspaceId, status: 'ACTIVE', activatedAt: new Date() }, update: { status: 'ACTIVE', activatedAt: new Date() } });
  const makeProduct = (name: string, priceMinor: number) => prisma.product.create({ data: { workspaceId, name, description: `Sobre ${name}.`, type: 'DIGITAL', status: 'ACTIVE', currency: 'CLP', variants: { create: { name: 'Única', priceMinor, isDefault: true } }, assets: { create: { workspaceId, kind: 'LINK', format: 'LINK', name: 'Acceso', target: 'https://example.test/app' } } } });
  const devotional = await makeProduct('5 minutos con Dios', 9990);
  const recipes = await makeProduct('Recetario vegano', 4990);
  const definition = await prisma.agentDefinition.findFirstOrThrow({ where: { workspaceId, key: AgentKind.SALES }, include: { versions: { orderBy: { version: 'desc' }, take: 1 } } });
  await prisma.agentVersion.update({ where: { id: definition.versions[0].id }, data: { status: 'PUBLISHED' } });
  const page = `page-${stamp}`;
  const account = await prisma.channelAccount.create({ data: { workspaceId, channel: 'MESSENGER', connectionMethod: 'OAUTH', externalAccountId: page, displayName: 'Página', accessTokenEncrypted: encryptSecret('token'), status: 'CONNECTED', connectedAt: new Date() } });

  let sequence = 0;
  async function messenger(psid: string, text: string, extra: object = {}) {
    sequence += 1;
    const before = sent.length;
    await ingestMessengerWebhook({ object: 'page', entry: [{ id: page, messaging: [{ sender: { id: psid }, timestamp: stamp + sequence, message: { mid: `m${sequence}`, text, ...extra } }] }] });
    for (const event of await prisma.channelEvent.findMany({ where: { workspaceId, status: 'PENDING' }, select: { id: true } })) await processChannelEvent(event.id);
    const conversation = await prisma.conversation.findFirst({ where: { workspaceId, channelAccountId: account.id }, orderBy: { createdAt: 'desc' } });
    const job = conversation && (await prisma.job.findFirst({ where: { workspaceId, type: 'RUN_AGENT', status: 'PENDING', dedupeKey: `agent:${conversation.id}` } }));
    if (conversation && job) {
      await prisma.job.updateMany({ where: { id: job.id, workspaceId }, data: { status: 'DONE', dedupeKey: null } });
      await runAgent({ workspaceId, conversationId: conversation.id });
    }
    return { conversation, scheduled: Boolean(job), reply: sent.length > before ? sent[sent.length - 1] : null };
  }
  const save = (body: object) => asUser(session, () => saveSettings(new Request('http://localhost/x', { method: 'POST', body: JSON.stringify({ channelAccountId: account.id, ...body }) })));

  const off = await messenger('A', 'hola');
  check('Apagado por defecto: conectar la Página no la pone a responder', !off.scheduled && off.reply === null, off);
  const noNumber = await save({ enabled: true, productId: null, closeOn: 'WHATSAPP' });
  check('No deja cerrar por WhatsApp sin un número real', noNumber.status === 400, noNumber.status);

  const makeChannel = (phone: string, key: string) => prisma.whatsAppChannel.create({ data: { workspaceId, wabaId: `w-${key}-${stamp}`, phoneNumberId: `${key}${stamp}`, displayPhoneNumber: phone, status: WhatsAppChannelStatus.CONNECTED, accessTokenEncrypted: encryptSecret('token'), lastHealthCheckAt: new Date(), webhookSubscribedAt: new Date() } });
  await makeChannel('+1 555-159-4041', '1');
  check('El número de prueba de Meta no cuenta como real', (await save({ enabled: true, productId: null, closeOn: 'WHATSAPP' })).status === 400);
  const channel = await makeChannel('+56 9 1234 5678', '2');
  check('Con número real se activa', (await save({ enabled: true, productId: null, closeOn: 'WHATSAPP' })).status === 200);
  check('Rechaza un producto que no es del negocio', (await save({ enabled: true, productId: 'ajeno', closeOn: 'WHATSAPP' })).status === 400);
  const loaded = (await (await asUser(session, () => getSettings(new Request(`http://localhost/x?channelAccountId=${account.id}`)))).json()) as { data: { enabled: boolean }; products: { whatsappUrl: string }[] };
  check('La configuración queda guardada y ofrece el enlace por producto', loaded.data.enabled && loaded.products.length === 2 && loaded.products[0].whatsappUrl.startsWith('https://wa.me/56912345678?text='), loaded);

  const price = await messenger('B', 'Hola, ¿cuánto cuesta 5 minutos con Dios?');
  check('Detecta el producto y responde el precio por Messenger', price.conversation?.productId === devotional.id && /\$9\.990/.test(price.reply ?? '') && /WhatsApp/.test(price.reply ?? ''), price);
  const yes = await messenger('B', 'Sí');
  const link = yes.reply?.match(/https:\/\/wa\.me\/\S+/)?.[0] ?? '';
  const prefilled = link ? new URL(link).searchParams.get('text')! : '';
  check('Al confirmar envía el enlace de WhatsApp con el producto escrito', link.startsWith('https://wa.me/56912345678') && prefilled.startsWith('Quiero comprar 5 minutos con Dios. Ref: '), yes);
  check('En Messenger no se crea ningún pedido', (await prisma.customerOrder.count({ where: { workspaceId } })) === 0);

  const replies = sent.length;
  const echo = await messenger(page, 'respuesta propia');
  const echoFlag = await messenger('B', 'respuesta propia', { is_echo: true });
  await ingestMessengerWebhook({ object: 'page', entry: [{ id: page, messaging: [{ sender: { id: 'B' } }] }] });
  check('No se responde a sí mismo ni a avisos de lectura', !echo.scheduled && !echoFlag.scheduled && sent.length === replies && (await prisma.channelEvent.count({ where: { workspaceId, status: 'PENDING' } })) === 0);

  const payload = { object: 'whatsapp_business_account', entry: [{ id: channel.wabaId, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '56912345678', phone_number_id: channel.phoneNumberId }, contacts: [{ wa_id: '56987654321', profile: { name: 'Ana' } }], messages: [{ from: '56987654321', id: `wamid.${stamp}`, timestamp: String(Math.floor(stamp / 1000)), type: 'text', text: { body: prefilled } }] } }] }] };
  const ingested = await ingestWebhookEvent(JSON.stringify(payload), payload as never);
  if (ingested.events > 0) await processWebhookEvent(ingested.eventId);
  const whatsapp = await prisma.conversation.findFirst({ where: { workspaceId, channelId: channel.id } });
  check('WhatsApp reconoce el producto por la referencia', whatsapp?.productId === devotional.id, whatsapp);
  const closing = whatsapp ? await runAgent({ workspaceId, conversationId: whatsapp.id }) : null;
  check('Y envía de inmediato el enlace de pago', closing?.toolCalls?.[0]?.name === 'createCheckoutLink' && closing.toolCalls[0].ok && /https?:\/\//.test(closing.reply ?? ''), closing);

  await save({ enabled: true, productId: null, closeOn: 'CHECKOUT' });
  await messenger('C', 'me interesa el recetario vegano');
  const pay = await messenger('C', 'lo quiero');
  check('Con "enlace de pago" cierra en el mismo Messenger', pay.conversation?.productId === recipes.id && /https?:\/\//.test(pay.reply ?? '') && !/wa\.me/.test(pay.reply ?? ''), pay);

  // Producto que se vende en otra web (p. ej. UPZITES LAB): se envia ese enlace, sin pedido.
  const actor = { userId: created.user.id, workspaceId, role: 'OWNER' as const };
  const external = 'https://tienda.example.com/recetario?ref=chat';
  const editable = { name: 'Recetario vegano', description: 'Sobre Recetario vegano.', type: 'DIGITAL', currency: 'CLP', basePrice: 4990, variants: [] };
  await saveStudioProduct(actor, recipes.id, { ...editable, externalCheckoutUrl: external });
  const orders = await prisma.customerOrder.count({ where: { workspaceId } });
  const again = await messenger('C', 'sí');
  check('También a quien ya tenía un pedido pendiente aquí', Boolean(again.reply?.includes(external)), again);
  await messenger('D', 'me interesa el recetario vegano');
  const outside = await messenger('D', 'lo quiero');
  check('Con enlace externo envía esa página', outside.conversation?.productId === recipes.id && Boolean(outside.reply?.includes(external)), outside);
  const key = new URL(productCheckoutUrl(recipes.id)).searchParams.get('k');
  const publicView = await loadPublicProduct(recipes.id, key);
  const oldForm = await startProductCheckout(recipes.id, key, { name: 'Ana', email: 'ana@example.com' });
  check('El enlace antiguo de Flow lleva a la web externa y no cobra', !publicView.ok && publicView.reason === 'EXTERNAL' && !oldForm.ok, { publicView, oldForm });
  check('Ninguna venta externa crea pedidos en Flow', (await prisma.customerOrder.count({ where: { workspaceId } })) === orders);
  await saveStudioProduct(actor, recipes.id, editable);
  const kept = (await getStudioProduct(workspaceId, recipes.id)).externalCheckoutUrl;
  const copy = await duplicateStudioProduct(actor, recipes.id);
  const copied = (await getStudioProduct(workspaceId, copy.id)).externalCheckoutUrl;
  await saveStudioProduct(actor, recipes.id, { ...editable, externalCheckoutUrl: null });
  const cleared = await getStudioProduct(workspaceId, recipes.id);
  check('Se conserva al editar, se copia al duplicar y se puede quitar', kept === external && copied === external && cleared.externalCheckoutUrl === null && cleared.checkoutUrl !== external, { kept, copied, cleared: cleared.checkoutUrl });

  const list = [devotional, recipes];
  check('Cambia de producto solo si nombra otro completo', pickProduct(list, 'mejor el recetario vegano', devotional.id, null) === recipes.id && pickProduct(list, 'y el recetario?', devotional.id, null) === devotional.id && pickProduct(list, 'hola', null, null) === null);
  // Un negocio con varios productos en la misma cuenta: el cliente elige de la lista.
  const couples = await prisma.product.create({ data: { workspaceId, name: 'Entre Nosotros', description: 'Juego de cartas para parejas.', type: 'DIGITAL', status: 'ACTIVE', currency: 'CLP', variants: { create: { name: 'Única', priceMinor: 9990, isDefault: true } }, assets: { create: { workspaceId, kind: 'LINK', format: 'LINK', name: 'Acceso', target: 'https://example.test/app' } } } });
  const kitchen = await prisma.product.create({ data: { workspaceId, name: 'Cocina una vez, come toda la semana', description: 'Una tarde de cocina.', type: 'DIGITAL', status: 'ACTIVE', currency: 'CLP', metadata: { externalCheckoutUrl: 'https://cocina.example.com/' }, variants: { create: { name: 'Única', priceMinor: 12990, isDefault: true } } } });
  const menu = await messenger('E', 'hola');
  const lines = menu.reply?.split('\n').filter((line) => /^\d+\. /.test(line)) ?? [];
  check('Con varios productos ofrece la lista con precios', menu.conversation?.productId === null && lines.length === 4 && lines.every((line) => line.includes('$')), menu);
  const number = lines.find((line) => line.includes('Cocina una vez'))?.match(/^\d+/)?.[0] ?? '';
  const byNumber = await messenger('E', `el ${number}`);
  check('Elige por número y presenta ese producto', byNumber.conversation?.productId === kitchen.id && /Te cuento de Cocina una vez[\s\S]+\$12\.990/.test(byNumber.reply ?? ''), byNumber);
  const other = await messenger('E', 'qué otros productos tienen?');
  const byTopic = await messenger('E', 'el de parejas');
  check('Vuelve a mostrar la lista y elige por tema', /1\. /.test(other.reply ?? '') && byTopic.conversation?.productId === couples.id && /Te cuento de Entre Nosotros/.test(byTopic.reply ?? ''), { other, byTopic });
  const back = await messenger('E', 'mejor cocina una vez');
  check('Cambia al nombrar otro producto', back.conversation?.productId === kitchen.id && /Cocina una vez/.test(back.reply ?? ''), back);
  const bought = await messenger('E', 'sí, lo quiero');
  check('Y cierra con la página de ese producto', Boolean(bought.reply?.includes('https://cocina.example.com/')) && !/\$/.test(bought.reply ?? ''), bought);

  let inbound = 0;
  async function whatsappSays(text: string) {
    inbound += 1;
    const body = { object: 'whatsapp_business_account', entry: [{ id: channel.wabaId, changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '56912345678', phone_number_id: channel.phoneNumberId }, contacts: [{ wa_id: '56911112222', profile: { name: 'Eva' } }], messages: [{ from: '56911112222', id: `wamid.m${inbound}.${stamp}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: text } }] } }] }] };
    const event = await ingestWebhookEvent(JSON.stringify(body), body as never);
    if (event.events > 0) await processWebhookEvent(event.eventId);
    const conversation = await prisma.conversation.findFirstOrThrow({ where: { workspaceId, channelId: channel.id, contact: { firstName: 'Eva' } } });
    await prisma.job.updateMany({ where: { workspaceId, type: 'RUN_AGENT', dedupeKey: `agent:${conversation.id}` }, data: { status: 'DONE', dedupeKey: null } });
    const result = await runAgent({ workspaceId, conversationId: conversation.id });
    return { productId: conversation.productId, reply: result.reply ?? null, result };
  }
  const waMenu = await whatsappSays('Hola, quiero información');
  const waPick = await whatsappSays('entre nosotros');
  check('En WhatsApp también ofrece la lista y cambia de producto', /1\. /.test(waMenu.reply ?? '') && waPick.productId === couples.id && /Te cuento de Entre Nosotros/.test(waPick.reply ?? ''), { waMenu, waPick });
  // Instagram Login firma sus avisos con la clave de la app de Instagram, no con la de Meta.
  process.env.META_APP_SECRET = 'clave-meta';
  process.env.META_INSTAGRAM_APP_SECRET = 'clave-instagram';
  const igId = `ig-${stamp}`;
  const igAccount = await prisma.channelAccount.create({ data: { workspaceId, channel: 'INSTAGRAM', connectionMethod: 'OAUTH', externalAccountId: igId, displayName: 'ig', accessTokenEncrypted: encryptSecret('token'), accessTokenExpiresAt: new Date(Date.now() + 30 * 86_400_000), status: 'CONNECTED', connectedAt: new Date(), metadata: { agent: { enabled: true, productId: null, closeOn: 'CHECKOUT' } } } });
  const igPost = async (secret: string | null, sender: string, timestamp = Date.now()) => {
    const body = JSON.stringify({ object: 'instagram', entry: [{ id: igId, time: timestamp, messaging: [{ sender: { id: sender }, recipient: { id: igId }, timestamp, message: { mid: `${sender}-mid`, text: 'Hola, quiero información' } }] }] });
    const headers = new Headers(secret ? { 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` } : {});
    const status = (await instagramWebhook(new Request('http://localhost/api/webhooks/instagram', { method: 'POST', body, headers }))).status;
    for (const event of await prisma.channelEvent.findMany({ where: { workspaceId, status: 'PENDING' }, select: { id: true } })) await processChannelEvent(event.id);
    const conversation = await prisma.conversation.findFirst({ where: { workspaceId, channelAccountId: igAccount.id, contact: { channelIdentities: { some: { externalUserId: sender } } } } });
    const scheduled = Boolean(conversation && (await prisma.job.findFirst({ where: { workspaceId, type: 'RUN_AGENT', status: 'PENDING', dedupeKey: `agent:${conversation.id}` } })));
    return { status, conversation, scheduled };
  };
  const forged = await igPost('otra', 'X');
  const unsigned = await igPost(null, 'X');
  check('Instagram: rechaza avisos sin firma válida', forged.status === 401 && unsigned.status === 401 && !forged.conversation && !unsigned.conversation, { forged, unsigned });
  const igSigned = await igPost('clave-instagram', 'IG1');
  const before = sent.length;
  if (igSigned.conversation) await runAgent({ workspaceId, conversationId: igSigned.conversation.id });
  check('Instagram: con la clave de Instagram el mensaje entra y se responde', igSigned.status === 200 && igSigned.scheduled && sent.length === before + 1, { igSigned, sent: sent.slice(before) });
  check('Instagram: también acepta la clave de Meta', (await igPost('clave-meta', 'IG2')).scheduled);
  const late = await igPost('clave-instagram', 'IG3', Date.now() - 3 * 3_600_000);
  const remaining = (late.conversation?.customerServiceWindowEndsAt?.getTime() ?? 0) - Date.now();
  check('Instagram: un mensaje atrasado entra al Inbox pero no se contesta solo', late.status === 200 && Boolean(late.conversation) && !late.scheduled && remaining > 0 && remaining < 21.1 * 3_600_000, { late, remaining });

  // Por la cola real, como en produccion: la segunda respuesta tambien tiene que salir.
  let igSequence = 0;
  const igText = async (sender: string, text: string) => {
    igSequence += 1;
    const now = Date.now();
    const body = JSON.stringify({ object: 'instagram', entry: [{ id: igId, time: now, messaging: [{ sender: { id: sender }, recipient: { id: igId }, timestamp: now, message: { mid: `q${igSequence}`, text } }] }] });
    return instagramWebhook(new Request('http://localhost/api/webhooks/instagram', { method: 'POST', body, headers: { 'x-hub-signature-256': `sha256=${createHmac('sha256', 'clave-instagram').update(body).digest('hex')}` } }));
  };
  const throughQueue = async (sender: string, text: string) => {
    const from = sent.length;
    await igText(sender, text);
    await drain();
    return sent.slice(from);
  };
  await prisma.job.updateMany({ where: { workspaceId, status: 'PENDING' }, data: { status: 'DONE' } });
  const first = await throughQueue('Q1', 'Hola');
  const second = await throughQueue('Q1', '1');
  const third = await throughQueue('Q1', 'Sí, lo quiero');
  check('Por la cola: contesta el primer, el segundo y el tercer mensaje', first.length === 1 && second.length === 1 && third.length === 1 && /https?:\/\//.test(third[0] ?? ''), { first, second, third });

  const startedAt = Date.now();
  const quick = await throughQueue('Q2', 'Hola');
  const seconds = (Date.now() - startedAt) / 1000;
  check('Contesta en segundos, no en minutos', quick.length === 1 && seconds < 10, { quick, seconds });
  const burstFrom = sent.length;
  await igText('Q3', 'Hola');
  await igText('Q3', 'quiero más información');
  await Promise.all([drain(), drain(), drain()]);
  check('Dos mensajes seguidos y tres procesos a la vez: una sola respuesta', sent.length === burstFrom + 1, sent.slice(burstFrom));
  const busy = await prisma.conversation.findFirstOrThrow({ where: { workspaceId, channelAccountId: igAccount.id, contact: { channelIdentities: { some: { externalUserId: 'Q3' } } } } });
  await prisma.conversationAgentState.update({ where: { conversationId: busy.id }, data: { lockedBy: 'otro', lockedUntil: new Date(Date.now() + 2_500) } });
  const whileBusy = await throughQueue('Q3', '1');
  check('Si escribe mientras el agente está ocupado, igual se le contesta una vez', whileBusy.length === 1, whileBusy);
  await runAgent({ workspaceId, conversationId: busy.id, trigger: 'inbound_message' });
  check('Una ejecución repetida no contesta dos veces', sent.length === burstFrom + 2, sent.slice(burstFrom));

  // Puesta en marcha de quien solo vende en otra web, despues de usar el simulador.
  await prisma.workspaceProfile.upsert({ where: { workspaceId }, create: { workspaceId, businessType: 'ECOMMERCE', commerceSubtype: 'INFOPRODUCT' }, update: { businessType: 'ECOMMERCE', commerceSubtype: 'INFOPRODUCT' } });
  const stepsDone = async () => Object.fromEntries((await getOnboardingState(workspaceId)).steps.map((step) => [step.key, step.done]));
  const mixed = await stepsDone();
  check('Si algo se cobra en Flow, sigue pidiendo pagos y correo', !mixed.pagos && !mixed.email, mixed);
  await prisma.product.updateMany({ where: { workspaceId, id: { not: kitchen.id } }, data: { status: 'DRAFT' } });
  await prisma.whatsAppChannel.create({ data: { workspaceId, wabaId: 'simulador', phoneNumberId: `simulador:${workspaceId}`, displayPhoneNumber: 'simulador', status: WhatsAppChannelStatus.DISCONNECTED } });
  const outsideOnly = await stepsDone();
  check('Si todo se vende en otra web no pide entrega, pagos ni correo', outsideOnly.catalogo && outsideOnly.pagos && outsideOnly.email, outsideOnly);
  check('El simulador no tapa el WhatsApp real ni aparece como número', outsideOnly.whatsapp && !(await listChannels(workspaceId)).some((item) => item.displayPhoneNumber === 'simulador'), outsideOnly);
} finally {
  await crossTenantPrisma.platformAuditLog.deleteMany({ where: { OR: [{ targetWorkspaceId: workspaceId }, { actorUserId: created.user.id }] } });
  await crossTenantPrisma.workspace.deleteMany({ where: { id: workspaceId } });
  await crossTenantPrisma.user.deleteMany({ where: { id: created.user.id } });
}
console.log(`\n== Resultado: ${total - failures}/${total} pruebas OK ==`);
await prisma.$disconnect();
if (failures > 0) process.exit(1);
