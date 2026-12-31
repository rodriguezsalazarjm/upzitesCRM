import {
  ActivityType,
  ConsentChannel,
  ConsentStatus,
  ConversationMode,
  ConversationStatus,
  MessageDirection,
  MessageSenderType,
  MessageStatus,
  WebhookEventStatus,
  AutomationTrigger,
  JobType,
  Prisma,
} from '../../../generated/prisma/client';
import { isMediaKind } from '../media/policy';
import { enqueue } from '../jobs/queue';
import { recordUsage } from '../billing/usage';
import { prisma } from '../prisma';
import { noteInboundContact } from '../entitlements/inbound';
import { cancelForContact } from '../domain';
import { safely, stopFollowUpsOnReply } from '../followups/stop';
import { emitDomainEvent } from '../automation/emit';
import { scheduleAgentRun } from '../agents/dispatch';
import { CHOOSABLE_PRODUCT, chosenProduct, lastReplyIn } from '../channels/agent-settings';
import { findProductByRef } from './product-link';
import { recordAudit } from '../domain/audit';
import { startFlowRun } from '../automations/engine';
import { triggerMatchesEvent } from '../automations/triggers';
import { flowGraphSchema } from '../automations/schema';
import { parseReferral } from './campaign-routing';
import { findCampaignRoute, loadChannelContext, recordChannelError } from './channel-runtime';
import { queuePushSafely } from '../push/events';
import {
  dedupeKeyFor,
  normalizeWebhookPayload,
  toE164,
  type NormalizedEvent,
  type NormalizedInboundMessage,
  type NormalizedStatusUpdate,
} from './normalize';
import { applyTemplateStatusUpdate } from './templates';

export const PROVIDER = 'whatsapp';

/** Ventana de atencion al cliente de WhatsApp: 24 horas desde el ultimo entrante. */
const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

export type IngestResult = {
  eventId: string;
  duplicate: boolean;
  events: number;
};

/**
 * Paso 1 del webhook: persistir el evento crudo de forma idempotente.
 *
 * El webhook no debe procesar nada aqui — solo guardar y responder 200 rapido.
 * Si el evento ya existe (Meta reintenta), se devuelve `duplicate: true` y no
 * se vuelve a encolar.
 */
export async function ingestWebhookEvent(rawBody: string, parsed: unknown): Promise<IngestResult> {
  const events = normalizeWebhookPayload(parsed);
  const dedupeKey = dedupeKeyFor(events, rawBody);

  const existing = await prisma.webhookEvent.findUnique({
    where: { provider_dedupeKey: { provider: PROVIDER, dedupeKey } },
    select: { id: true },
  });

  if (existing) {
    return { eventId: existing.id, duplicate: true, events: events.length };
  }

  try {
    const created = await prisma.webhookEvent.create({
      data: {
        provider: PROVIDER,
        dedupeKey,
        externalId: events[0]?.kind === 'message' ? events[0].externalMessageId : null,
        payload: parsed as never,
        status: events.length > 0 ? WebhookEventStatus.PENDING : WebhookEventStatus.IGNORED,
      },
    });
    return { eventId: created.id, duplicate: false, events: events.length };
  } catch {
    // Carrera con otra entrega del mismo evento: el unique gano en la otra
    // request. Se trata como duplicado, que es lo que es.
    const raced = await prisma.webhookEvent.findUnique({
      where: { provider_dedupeKey: { provider: PROVIDER, dedupeKey } },
      select: { id: true },
    });
    if (raced) return { eventId: raced.id, duplicate: true, events: events.length };
    throw new Error('No se pudo persistir el evento de webhook.');
  }
}

/**
 * Paso 2: procesar un evento ya persistido.
 *
 * Lo invoca el consumidor de la cola (JobType.PROCESS_WEBHOOK_EVENT), no el
 * webhook: la respuesta 200 a Meta no depende de que esto termine.
 */
export async function processWebhookEvent(eventId: string) {
  const event = await prisma.webhookEvent.findUnique({ where: { id: eventId } });
  if (
    !event ||
    (event.status !== WebhookEventStatus.PENDING && event.status !== WebhookEventStatus.FAILED)
  ) {
    return { processed: 0, skipped: true };
  }

  const claimed = await prisma.webhookEvent.updateMany({
    where: { id: event.id, status: event.status },
    data: { status: WebhookEventStatus.PROCESSING, attempts: { increment: 1 } },
  });
  if (claimed.count === 0) return { processed: 0, skipped: true };

  try {
    const events = normalizeWebhookPayload(event.payload);
    let processed = 0;

    for (const normalized of events) {
      const done = await applyEvent(normalized);
      if (done) processed += 1;
    }

    await prisma.webhookEvent.update({
      where: { id: event.id },
      data: { status: WebhookEventStatus.PROCESSED, processedAt: new Date(), error: null },
    });

    return { processed, skipped: false };
  } catch (error) {
    await prisma.webhookEvent.update({
      where: { id: event.id },
      data: {
        status: WebhookEventStatus.FAILED,
        error: error instanceof Error ? error.message : 'error desconocido',
      },
    });
    throw error;
  }
}

async function applyEvent(event: NormalizedEvent) {
  if (event.kind === 'template_status') return applyTemplateStatusUpdate(event);
  // Punto 8: lo que realmente llego de Meta para este numero. Es la unica
  // prueba de que el webhook funciona; tener la app suscrita no lo es.
  await prisma.whatsAppChannel.updateMany({
    where: { phoneNumberId: event.phoneNumberId },
    data: { lastWebhookAt: new Date() },
  });
  return event.kind === 'message' ? applyInboundMessage(event) : applyStatusUpdate(event);
}

/**
 * Resuelve el workspace por `phoneNumberId`.
 *
 * Regla de seguridad de la spec: NUNCA se toma el workspace de un campo del
 * payload. El unico vinculo confiable es el numero, que se registro al conectar
 * el canal.
 */
async function resolveChannel(phoneNumberId: string) {
  return prisma.whatsAppChannel.findUnique({
    where: { phoneNumberId },
    select: { id: true, workspaceId: true, status: true, planLimitedAt: true },
  });
}

async function applyInboundMessage(event: NormalizedInboundMessage) {
  const channel = await resolveChannel(event.phoneNumberId);
  // Un evento de prueba o un numero desconectado no puede abrir conversaciones.
  if (!channel || channel.status !== 'CONNECTED') return false;

  // Idempotencia a nivel de mensaje: si ya existe ese id externo, no se duplica
  // aunque el evento completo llegue con otra clave.
  const existing = await prisma.message.findUnique({
    where: { externalMessageId: event.externalMessageId },
    select: { id: true },
  });
  if (existing) return false;

  const phone = toE164(event.from);

  let isNewContact = false;
  let countsAsNewConversation = false;
  let conversationWorkspaceId = '';
  let conversationId = '';
  let mediaAssetPending = false;
  let mediaMessageId = '';
  let startedConversation = false;

  const contactId = await prisma.$transaction(async (tx) => {
    const before = await tx.contact.count({ where: { workspaceId: channel.workspaceId, phone } });
    const contact = await upsertContactByPhone(tx, {
      workspaceId: channel.workspaceId,
      phone,
      profileName: event.profileName,
    });
    isNewContact = before === 0;

    // Cada entrante renueva la evidencia que permite responder por WhatsApp,
    // incluso si el contacto ya existia por una importacion anterior.
    await tx.contactChannelConsent.upsert({
      where: { contactId_channel: { contactId: contact.id, channel: ConsentChannel.WHATSAPP } },
      create: {
        workspaceId: channel.workspaceId,
        contactId: contact.id,
        channel: ConsentChannel.WHATSAPP,
        status: ConsentStatus.GRANTED,
        source: 'inbound-message',
        evidence: { reason: 'el contacto inicio la conversacion' },
        grantedAt: event.timestamp,
      },
      update: {
        status: ConsentStatus.GRANTED,
        source: 'inbound-message',
        evidence: { reason: 'el contacto escribio nuevamente' },
        grantedAt: event.timestamp,
        revokedAt: null,
      },
    });

    const now = event.timestamp;

    // Fase 9: el plan mide conversaciones del periodo, no mensajes sueltos.
    // Una conversacion cuenta la PRIMERA vez que recibe un entrante en el mes;
    // que el mismo cliente siga escribiendo ese mes no vuelve a descontar. Es
    // como cobra Meta y es lo que el cliente entiende por "una conversacion".
    const previous = await tx.conversation.findUnique({
      where: { channelId_contactId: { channelId: channel.id, contactId: contact.id } },
      select: { lastInboundAt: true, status: true },
    });
    // Conversacion nueva o reabierta: es cuando se registra el contexto del
    // numero (no en cada mensaje).
    startedConversation = !previous || previous.status === ConversationStatus.CLOSED;

    const period = now.toISOString().slice(0, 7);
    countsAsNewConversation =
      !previous?.lastInboundAt || previous.lastInboundAt.toISOString().slice(0, 7) !== period;

    const conversation = await tx.conversation.upsert({
      where: { channelId_contactId: { channelId: channel.id, contactId: contact.id } },
      create: {
        workspaceId: channel.workspaceId,
        channelId: channel.id,
        contactId: contact.id,
        mode: ConversationMode.WAITING,
        status: ConversationStatus.OPEN,
        lastInboundAt: now,
        lastMessageAt: now,
        customerServiceWindowEndsAt: new Date(now.getTime() + SERVICE_WINDOW_MS),
        unreadCount: 1,
      },
      update: {
        // Un entrante reabre la conversacion cerrada en vez de crear otra.
        status: ConversationStatus.OPEN,
        closedAt: null,
        lastInboundAt: now,
        lastMessageAt: now,
        customerServiceWindowEndsAt: new Date(now.getTime() + SERVICE_WINDOW_MS),
        unreadCount: { increment: 1 },
      },
    });

    const message = await tx.message.create({
      data: {
        workspaceId: channel.workspaceId,
        conversationId: conversation.id,
        externalMessageId: event.externalMessageId,
        direction: MessageDirection.INBOUND,
        senderType: MessageSenderType.CONTACT,
        type: event.type,
        text: event.text,
        payload: event.payload as never,
        status: MessageStatus.DELIVERED,
        sentAt: now,
        deliveredAt: now,
      },
    });

    // El adjunto se anota junto al mensaje, en la misma transaccion: si el
    // mensaje existe, su archivo pendiente tambien. La descarga es otra cosa y
    // ocurre despues, en la cola.
    if (event.media && isMediaKind(event.type)) {
      await tx.mediaAsset.create({
        data: {
          workspaceId: channel.workspaceId,
          conversationId: conversation.id,
          messageId: message.id,
          provider: PROVIDER,
          externalMediaId: event.media.externalMediaId,
          kind: event.type,
          declaredMime: event.media.declaredMime ?? null,
          fileName: event.media.fileName ?? null,
        },
      });
      mediaAssetPending = true;
      mediaMessageId = message.id;
    }

    await tx.contact.update({
      where: { id: contact.id },
      data: { lastActivityAt: now },
    });
    await tx.whatsAppChannel.update({ where: { id: channel.id }, data: { lastInboundAt: now } });

    conversationWorkspaceId = channel.workspaceId;
    conversationId = conversation.id;

    return contact.id;
  });

  // El consumo del plan se registra fuera de la transaccion: si falla, el
  // mensaje ya quedo guardado, y perder un mensaje entrante por no haber podido
  // anotar una metrica seria un pesimo intercambio.
  if (countsAsNewConversation && conversationWorkspaceId) {
    await recordUsage({
      workspaceId: conversationWorkspaceId,
      provider: 'whatsapp',
      metric: 'conversations',
      quantity: 1,
      referenceType: 'Conversation',
      referenceId: conversationId,
    });
  }

  // La descarga se encola fuera de la transaccion: tarda, sale a internet y no
  // puede retener la fila del mensaje mientras tanto. El dedupe por mensaje
  // hace inofensiva una reentrega del mismo evento.
  if (mediaAssetPending) {
    const asset = await prisma.mediaAsset.findUnique({
      where: { messageId: mediaMessageId },
      select: { id: true },
    });

    if (asset) {
      await enqueue({
        type: JobType.DOWNLOAD_WHATSAPP_MEDIA,
        payload: { mediaAssetId: asset.id },
        workspaceId: channel.workspaceId,
        dedupeKey: `media:${asset.id}`,
        priority: 40,
      });
    }
  }

  // El contacto respondio: se cancelan sus seguimientos pendientes. Va fuera de
  // la transaccion porque es un efecto secundario: si falla, el mensaje ya esta
  // guardado y una accion de mas es preferible a perder el mensaje.
  await cancelForContact({
    workspaceId: channel.workspaceId,
    contactId,
    reason: 'el contacto respondio',
    types: ['FOLLOW_UP', 'CHECKOUT_RECOVERY'],
  });
  // Punto 7: tambien las secuencias de seguimiento, sin esperar al worker.
  await safely(() => stopFollowUpsOnReply({ workspaceId: channel.workspaceId, contactId, text: event.text }));

  const conversation = await prisma.conversation.findUnique({
    where: { channelId_contactId: { channelId: channel.id, contactId } },
    select: { id: true, assignedUserId: true, productId: true, mode: true, campaignRouteId: true },
  });

  // Punto 9: el referral del anuncio (si Meta lo mandó) se guarda tal cual y,
  // si una regla del workspace coincide, fija producto/agente/automatizacion.
  // Un clic nuevo en otro anuncio es una intencion nueva: la regla nueva manda.
  const attribution = parseReferral(event.payload);
  if (conversation && attribution) {
    const route = await findCampaignRoute(channel.workspaceId, attribution);
    await prisma.conversation.updateMany({
      where: { id: conversation.id, workspaceId: channel.workspaceId },
      data: {
        attribution: { ...attribution, receivedAt: event.timestamp.toISOString() },
        ...(route ? { campaignRouteId: route.id, ...(route.productId ? { productId: route.productId } : {}) } : {}),
      },
    });
    // Punto 10: first touch del contacto, solo la primera vez.
    await prisma.contact.updateMany({
      where: { id: contactId, workspaceId: channel.workspaceId, firstTouch: { equals: Prisma.DbNull } },
      data: { firstTouch: { ...attribution, channel: 'whatsapp', receivedAt: event.timestamp.toISOString() } },
    });
    if (route) {
      conversation.campaignRouteId = route.id;
      if (route.productId) conversation.productId = route.productId;
    }
    await recordAudit({
      workspaceId: channel.workspaceId,
      action: route ? 'whatsapp.campaign_routed' : 'whatsapp.campaign_unmatched',
      entity: 'Conversation',
      entityId: conversation.id,
      metadata: {
        adId: attribution.adId,
        sourceType: attribution.sourceType,
        routeId: route?.id ?? null,
        routeName: route?.name ?? null,
        level: route?.level ?? null,
        warnings: route?.productUnavailable ? ['el producto de la campaña no está activo'] : [],
      },
    });
  }

  // Enlace de WhatsApp de un producto (Messenger, Instagram, Marketplace): la
  // referencia escrita en el mensaje dice que producto quiere.
  // Sin referencia, vale que el cliente nombre otro producto o elija de la lista.
  let referredProductId = conversation ? await findProductByRef(channel.workspaceId, event.text) : null;
  if (conversation && !referredProductId && event.text) {
    const products = await prisma.product.findMany({ where: { workspaceId: channel.workspaceId, status: 'ACTIVE' }, select: CHOOSABLE_PRODUCT });
    if (products.length > 1) referredProductId = chosenProduct(products, event.text, await lastReplyIn(channel.workspaceId, conversation.id));
  }
  if (conversation && referredProductId && referredProductId !== conversation.productId) {
    await prisma.conversation.updateMany({ where: { id: conversation.id, workspaceId: channel.workspaceId }, data: { productId: referredProductId } });
    conversation.productId = referredProductId;
  }

  // Punto 8: contexto del numero (producto, agente, automatizacion, fallback).
  const context = conversation
    ? await loadChannelContext(channel.id, channel.workspaceId, conversation.productId, event.timestamp, conversation.campaignRouteId)
    : null;
  if (conversation && context?.productSource === 'CHANNEL_DEFAULT' && context.productId) {
    // Solo si sigue sin producto: una atribucion que llego entre medio manda.
    await prisma.conversation.updateMany({
      where: { id: conversation.id, workspaceId: channel.workspaceId, productId: null },
      data: { productId: context.productId },
    });
  }
  if (conversation && context && !context.aiAllowed && context.fallbackUserId && !conversation.assignedUserId) {
    await prisma.conversation.updateMany({
      where: { id: conversation.id, workspaceId: channel.workspaceId, assignedUserId: null },
      data: { assignedUserId: context.fallbackUserId },
    });
    conversation.assignedUserId = context.fallbackUserId;
  }
  if (conversation && context && (startedConversation || context.warnings.length > 0)) {
    await recordAudit({
      workspaceId: channel.workspaceId,
      action: context.aiAllowed ? 'whatsapp.context_resolved' : 'whatsapp.human_fallback',
      entity: 'WhatsAppChannel',
      entityId: channel.id,
      metadata: {
        conversationId: conversation.id,
        productId: context.productId,
        productSource: context.productSource,
        agentId: context.agentId,
        flowId: context.flowId,
        reason: context.humanReason,
        warnings: context.warnings,
      },
    });
  }

  if (conversation?.assignedUserId) {
    await queuePushSafely({
      workspaceId: channel.workspaceId,
      kind: 'INCOMING_MESSAGE',
      dedupeKey: `incoming:${event.externalMessageId}`,
      userId: conversation.assignedUserId,
      conversationId: conversation.id,
    });
  }

  // Si el contacto es nuevo, tambien es un lead nuevo.
  if (isNewContact) {
    await emitDomainEvent({
      workspaceId: channel.workspaceId,
      trigger: AutomationTrigger.LEAD_CREATED,
      dedupeKey: `contact:${contactId}`,
      contactId,
      conversationId: conversation?.id,
      context: { source: 'whatsapp' },
    });
  }

  await emitDomainEvent({
    workspaceId: channel.workspaceId,
    trigger: AutomationTrigger.MESSAGE_RECEIVED,
    dedupeKey: `message:${event.externalMessageId}`,
    contactId,
    conversationId: conversation?.id,
    context: { message: { text: event.text ?? '', type: event.type } },
  });

  // Punto 8: automatizacion predeterminada del numero. La clave del run es el
  // id del mensaje de Meta: una reentrega del webhook no la arranca dos veces.
  // Si arranca, ella conduce la respuesta y el agente no contesta encima.
  let flowStarted = false;
  if (conversation && context?.flowId && !channel.planLimitedAt) {
    flowStarted = await startDefaultFlow({
      workspaceId: channel.workspaceId,
      flowId: context.flowId,
      contactId,
      conversationId: conversation.id,
      externalMessageId: event.externalMessageId,
      text: event.text ?? null,
    });
  }

  // El agente responde con retraso deliberado: si el cliente escribe tres
  // mensajes seguidos, la ventana se corre y contesta una vez viendo los tres.
  if (conversation && context?.aiAllowed && !flowStarted) {
    await scheduleAgentRun({
      workspaceId: channel.workspaceId,
      conversationId: conversation.id,
      trigger: 'inbound_message',
    });
  } else if (conversation && context && !context.aiAllowed && conversation.mode !== ConversationMode.HUMAN_ACTIVE) {
    // La IA no atiende este numero ahora: la conversacion queda para una
    // persona, con aviso (al responsable si hay, si no al equipo).
    await queuePushSafely({
      workspaceId: channel.workspaceId,
      kind: 'HUMAN_ATTENTION',
      dedupeKey: `channel-fallback:${event.externalMessageId}`,
      userId: conversation.assignedUserId ?? undefined,
      conversationId: conversation.id,
    });
  }

  return true;
}

/**
 * Arranca la automatizacion predeterminada del numero si su disparador (mensaje
 * recibido, con o sin palabras clave) coincide con este mensaje.
 */
async function startDefaultFlow(input: {
  workspaceId: string;
  flowId: string;
  contactId: string;
  conversationId: string;
  externalMessageId: string;
  text: string | null;
}) {
  const version = await prisma.automationFlowVersion.findFirst({
    where: { flowId: input.flowId, status: 'PUBLISHED', flow: { workspaceId: input.workspaceId } },
    orderBy: { version: 'desc' },
  });
  if (!version) return false;
  const graph = flowGraphSchema.safeParse({ trigger: version.trigger, nodes: version.nodes, edges: version.edges });
  if (!graph.success) return false;
  const eventId = `whatsapp:${input.externalMessageId}`;
  const matches = triggerMatchesEvent(graph.data.trigger, {
    eventId,
    workspaceId: input.workspaceId,
    channel: 'WHATSAPP',
    type: 'DM_RECEIVED',
    text: input.text,
    contactId: input.contactId,
    conversationId: input.conversationId,
  });
  if (!matches) return false;
  const result = await startFlowRun({
    workspaceId: input.workspaceId,
    flowId: input.flowId,
    flowVersionId: version.id,
    channel: 'WHATSAPP',
    contactId: input.contactId,
    conversationId: input.conversationId,
    triggerDedupeKey: eventId,
    state: { eventId },
  });
  return result.started || result.reason === 'ALREADY_STARTED';
}

type Tx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/**
 * Busca o crea el contacto a partir del telefono.
 *
 * No se usa `upsert` porque `phone` no es unico en el esquema: un workspace
 * puede tener dos contactos con el mismo telefono cargados a mano. Se toma el
 * mas antiguo para no fragmentar el historial.
 */
async function upsertContactByPhone(
  tx: Tx,
  input: { workspaceId: string; phone: string; profileName?: string },
) {
  const existing = await tx.contact.findFirst({
    where: { workspaceId: input.workspaceId, phone: input.phone },
    orderBy: { createdAt: 'asc' },
  });

  if (existing) return existing;

  const parts = (input.profileName ?? '').trim().split(/\s+/).filter(Boolean);
  const firstName = parts[0] ?? 'Contacto';
  const lastName = parts.slice(1).join(' ') || 'WhatsApp';

  const contact = await tx.contact.create({
    data: {
      workspaceId: input.workspaceId,
      firstName,
      lastName,
      phone: input.phone,
      source: 'WhatsApp',
      tags: ['whatsapp'],
      lastActivityAt: new Date(),
    },
  });
  // P0-C: un contacto entrante nunca se pierde por `contacts.max`; si queda
  // sobre el limite se audita (en la misma transaccion).
  await noteInboundContact({ workspaceId: input.workspaceId, contactId: contact.id, source: 'WHATSAPP' }, tx);

  await tx.activity.create({
    data: {
      workspaceId: input.workspaceId,
      contactId: contact.id,
      type: ActivityType.NOTE,
      title: 'Nuevo contacto desde WhatsApp',
      description: input.profileName ? `Perfil: ${input.profileName}` : undefined,
    },
  });

  return contact;
}

async function applyStatusUpdate(event: NormalizedStatusUpdate) {
  const channel = await resolveChannel(event.phoneNumberId);
  if (!channel || channel.status !== 'CONNECTED') return false;

  const message = await prisma.message.findUnique({
    where: { externalMessageId: event.externalMessageId },
    select: { id: true, workspaceId: true, status: true },
  });

  // Solo se aceptan estados de mensajes del propio workspace del canal.
  if (!message || message.workspaceId !== channel.workspaceId) return false;

  // Los estados solo avanzan: un `sent` que llega tarde no pisa un `read`.
  const ORDER: Record<string, number> = {
    QUEUED: 0,
    SENDING: 1,
    SENT: 2,
    DELIVERED: 3,
    READ: 4,
    FAILED: 5,
    CANCELLED: 5,
  };
  if (event.status !== MessageStatus.FAILED && ORDER[event.status] <= ORDER[message.status]) {
    return false;
  }

  await prisma.message.update({
    where: { id: message.id },
    data: {
      status: event.status,
      sentAt: event.status === MessageStatus.SENT ? event.timestamp : undefined,
      deliveredAt: event.status === MessageStatus.DELIVERED ? event.timestamp : undefined,
      readAt: event.status === MessageStatus.READ ? event.timestamp : undefined,
      failedAt: event.status === MessageStatus.FAILED ? event.timestamp : undefined,
      errorCode: event.errorCode,
      errorMessage: event.errorMessage,
    },
  });

  if (event.status === MessageStatus.FAILED) {
    // Punto 8: el ultimo fallo de envio queda visible en el numero.
    await recordChannelError(channel, {
      code: event.errorCode ?? 'SEND_FAILED',
      message: event.errorMessage ?? 'WhatsApp no pudo entregar un mensaje.',
    });
    await recordAudit({
      workspaceId: channel.workspaceId,
      action: 'whatsapp.message_failed',
      entity: 'Message',
      entityId: message.id,
      metadata: { errorCode: event.errorCode ?? null, errorMessage: event.errorMessage ?? null },
    });

    await emitDomainEvent({
      workspaceId: channel.workspaceId,
      trigger: AutomationTrigger.MESSAGE_FAILED,
      dedupeKey: `message-failed:${event.externalMessageId}`,
      context: { message: { errorCode: event.errorCode ?? null } },
    });
    await queuePushSafely({
      workspaceId: channel.workspaceId,
      kind: 'OPERATIONAL_ISSUE',
      dedupeKey: `whatsapp-status-failed:${event.externalMessageId}`,
    });
  }

  return true;
}
