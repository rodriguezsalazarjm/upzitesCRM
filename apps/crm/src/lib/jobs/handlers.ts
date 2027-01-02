import {
  AutomationTrigger,
  JobStatus,
  JobType,
  ScheduledActionStatus,
  ScheduledActionType,
  WebhookEventStatus,
} from '../../../generated/prisma/client';
import { crossTenantPrisma, prisma } from '../prisma';
import { recalculateContactScore } from '../domain';
import { processWebhookEvent } from '../whatsapp/inbound';
import { processOutbox } from '../whatsapp/outbound';
import { runAutomationsForEvent } from '../automation/engine';
import { scheduleAgentRun } from '../agents/dispatch';
import { CONVERSATION_BUSY, runAgent } from '../agents/runner';
import { processShopifyEvent } from '../shopify/webhooks';
import { syncShopifyCatalog, getShopifyConnection } from '../shopify/sync';
import { createShopifyClient } from '../shopify/client';
import { emitDomainEvent } from '../automation/emit';
import type { DomainEvent } from '../automation/types';
import { sendEmail } from '../email/send';
import { sendCampaignBatch } from '../marketing/campaigns';
import { advanceEnrollment, processDueEnrollments, scanJourneyEntries } from '../marketing/journeys';
import { scanFollowUpEntries } from '../followups/triggers';
import { refreshSegmentCount } from '../marketing/segments';
import { scanWorkspaceHealth } from '../billing/alerts';
import { reconcileSafely } from '../entitlements/reconcile';
import { getWorkspaceEntitlements } from '../entitlements';
import { pruneRateLimitWindows } from '../ops/rate-limit';
import { ageStaleScores, expireOverdueQuotes } from '../ops/maintenance';
import { pruneMonitoring } from '../platform/monitoring';
import { enqueue } from './queue';
import { sendPushJob } from '../push/send';
import { downloadWhatsAppMedia } from '../whatsapp/media';
import { purgeExpiredMedia, purgeOrphanMedia, requeueBlockedMedia } from '../media/maintenance';
import { processChannelEvent } from '../channels/process';
import { advanceFlowRun } from '../automations/engine';
import { publishDueSocialPosts } from '../social/publisher';
import { syncDueMailboxes } from '../mail/service';

/**
 * Handlers de la cola. Cada uno debe ser idempotente: la cola garantiza
 * "al menos una vez", no "exactamente una vez", y un reintento tras un fallo
 * de red no puede duplicar efectos.
 */
export type JobHandler = (payload: Record<string, unknown>, workspaceId: string | null) => Promise<unknown>;

const handlers: Record<JobType, JobHandler> = {
  [JobType.SEND_PUSH]: sendPushJob,

  /**
   * Descarga un archivo recibido por WhatsApp. Va por la cola y no por el
   * webhook porque sale a internet y puede pesar megabytes: el webhook tiene
   * que responder 200 antes de eso.
   */
  [JobType.DOWNLOAD_WHATSAPP_MEDIA]: async (payload) => {
    const mediaAssetId = String(payload.mediaAssetId ?? '');
    if (!mediaAssetId) throw new Error('DOWNLOAD_WHATSAPP_MEDIA requiere mediaAssetId.');
    return downloadWhatsAppMedia(mediaAssetId);
  },

  [JobType.PROCESS_WEBHOOK_EVENT]: async (payload) => {
    const eventId = String(payload.eventId ?? '');
    if (!eventId) throw new Error('PROCESS_WEBHOOK_EVENT requiere eventId.');
    return processWebhookEvent(eventId);
  },

  [JobType.PROCESS_OUTBOX]: async () => processOutbox(50),

  [JobType.EVALUATE_TRIGGER]: async (payload) => {
    const event = payload as unknown as DomainEvent;
    if (!event?.workspaceId || !event?.trigger) throw new Error('EVALUATE_TRIGGER requiere workspaceId y trigger.');
    const results = await runAutomationsForEvent(event);
    return { rules: results.length, executed: results.filter((r) => r.actionsRun > 0).length };
  },

  [JobType.RUN_AUTOMATION_RULE]: async (payload) => {
    const event = payload as unknown as DomainEvent;
    return runAutomationsForEvent(event);
  },

  /**
   * Ejecuta una accion programada vencida. Hoy las acciones de seguimiento se
   * materializan como disparadores del motor; la Fase 4 les enchufa el agente.
   */
  [JobType.RUN_SCHEDULED_ACTION]: async (payload) => {
    const actionId = String(payload.actionId ?? '');
    if (!actionId) throw new Error('RUN_SCHEDULED_ACTION requiere actionId.');

    // Solo se toma si sigue PENDING: si algo la cancelo entre medio, no corre.
    const claimed = await prisma.scheduledAction.updateMany({
      where: { id: actionId, status: ScheduledActionStatus.PENDING },
      data: { status: ScheduledActionStatus.PROCESSING, attempts: { increment: 1 } },
    });

    if (claimed.count === 0) return { skipped: true, reason: 'ya no esta pendiente' };

    const action = await prisma.scheduledAction.findUniqueOrThrow({ where: { id: actionId } });

    try {
      await emitDomainEvent({
        workspaceId: action.workspaceId,
        trigger:
          action.type === ScheduledActionType.CHECKOUT_RECOVERY
            ? AutomationTrigger.CHECKOUT_STARTED
            : AutomationTrigger.NO_ACTIVITY,
        dedupeKey: `scheduled-action:${action.id}`,
        contactId: action.contactId,
        context: { scheduledAction: { id: action.id, type: action.type, payload: action.payload } },
      });

      await prisma.scheduledAction.update({
        where: { id: action.id },
        data: { status: ScheduledActionStatus.DONE, processedAt: new Date() },
      });

      return { actionId: action.id, dispatched: true };
    } catch (error) {
      await prisma.scheduledAction.update({
        where: { id: action.id },
        data: {
          status: ScheduledActionStatus.PENDING,
          lastError: error instanceof Error ? error.message : String(error),
        },
      });
      throw error;
    }
  },

  /** Barrido periodico: promueve a la cola las acciones ya vencidas. */
  [JobType.SCAN_SCHEDULED_ACTIONS]: async () => {
    const due = await crossTenantPrisma.scheduledAction.findMany({
      where: { status: ScheduledActionStatus.PENDING, runAt: { lte: new Date() } },
      orderBy: { runAt: 'asc' },
      take: 200,
      select: { id: true, workspaceId: true },
    });

    for (const action of due) {
      await enqueue({
        type: JobType.RUN_SCHEDULED_ACTION,
        workspaceId: action.workspaceId,
        payload: { actionId: action.id },
        dedupeKey: `scheduled-action:${action.id}`,
      });
    }

    return { promoted: due.length };
  },

  /**
   * Detecta silencio comercial y emite el disparador NO_ACTIVITY.
   *
   * La ventana concreta la deciden las condiciones de cada regla; aqui solo se
   * acota a contactos vivos con al menos 24 h sin actividad, para no recorrer
   * toda la base en cada barrido.
   */
  [JobType.SCAN_SILENCE]: async () => {
    const threshold = new Date(Date.now() - 24 * 3_600_000);

    const contacts = await crossTenantPrisma.contact.findMany({
      where: {
        lifecycleStatus: { in: ['LEAD', 'QUALIFIED'] },
        OR: [{ lastActivityAt: null }, { lastActivityAt: { lt: threshold } }],
      },
      orderBy: { lastActivityAt: 'asc' },
      take: 200,
      select: { id: true, workspaceId: true, lastActivityAt: true },
    });

    for (const contact of contacts) {
      // Un dedupeKey por dia evita que el barrido dispare la misma regla en
      // cada corrida mientras el contacto siga en silencio.
      const day = new Date().toISOString().slice(0, 10);
      await emitDomainEvent({
        workspaceId: contact.workspaceId,
        trigger: AutomationTrigger.NO_ACTIVITY,
        dedupeKey: `silence:${contact.id}:${day}`,
        contactId: contact.id,
      });
    }

    return { scanned: contacts.length };
  },

  /**
   * Ejecuta el agente sobre una conversacion.
   *
   * Se encola con debounce: si el cliente manda tres mensajes seguidos, la
   * ventana se corre y el agente responde una sola vez viendo los tres.
   */
  [JobType.RUN_AGENT]: async (payload, workspaceId) => {
    const conversationId = String(payload.conversationId ?? '');
    if (!conversationId || !workspaceId) {
      throw new Error('RUN_AGENT requiere conversationId y workspaceId.');
    }

    const trigger = typeof payload.trigger === 'string' ? payload.trigger : undefined;
    const result = await runAgent({ workspaceId, conversationId, trigger });
    // El cliente escribio mientras el agente contestaba lo anterior: se vuelve
    // a intentar en unos segundos en vez de dejar ese mensaje sin respuesta.
    if (result.skippedReason === CONVERSATION_BUSY) await scheduleAgentRun({ workspaceId, conversationId, trigger });
    return result;
  },

  [JobType.PROCESS_SHOPIFY_EVENT]: async (payload) => {
    const eventId = String(payload.eventId ?? '');
    if (!eventId) throw new Error('PROCESS_SHOPIFY_EVENT requiere eventId.');
    return processShopifyEvent(eventId);
  },

  /** Sincroniza el catalogo de una tienda. Lo dispara el cron o el usuario. */
  [JobType.SYNC_SHOPIFY_CATALOG]: async (_payload, workspaceId) => {
    if (!workspaceId) throw new Error('SYNC_SHOPIFY_CATALOG requiere workspaceId.');

    const connection = await getShopifyConnection(workspaceId);
    if (!connection || connection.status !== 'CONNECTED') {
      return { skipped: true, reason: 'sin conexion Shopify activa' };
    }

    // P0-C: defensa en runtime. Tras un downgrade la conexion se conserva (no
    // se desconecta ni se borran credenciales), pero no sincroniza.
    if (!(await getWorkspaceEntitlements(workspaceId)).can('integrations.shopify')) {
      return { skipped: true, reason: 'el plan no incluye Shopify' };
    }

    return syncShopifyCatalog({
      workspaceId,
      connectionId: connection.id,
      fetcher: createShopifyClient(connection),
    });
  },

  [JobType.RECALCULATE_SCORE]: async (payload, workspaceId) => {
    const contactId = String(payload.contactId ?? '');
    if (!contactId || !workspaceId) throw new Error('RECALCULATE_SCORE requiere contactId y workspaceId.');
    return recalculateContactScore({ workspaceId, contactId });
  },

  /**
   * Un email suelto: lo usa un journey que necesita reintentar y cualquier
   * envio pedido desde la interfaz.
   */
  [JobType.SEND_EMAIL]: async (payload, workspaceId) => {
    const contactId = String(payload.contactId ?? '');
    if (!contactId || !workspaceId) throw new Error('SEND_EMAIL requiere contactId y workspaceId.');

    return sendEmail({
      workspaceId,
      contactId,
      templateKey: typeof payload.templateKey === 'string' ? payload.templateKey : undefined,
      subject: typeof payload.subject === 'string' ? payload.subject : undefined,
      bodyHtml: typeof payload.bodyHtml === 'string' ? payload.bodyHtml : undefined,
      bodyText: typeof payload.bodyText === 'string' ? payload.bodyText : undefined,
      campaignId: typeof payload.campaignId === 'string' ? payload.campaignId : null,
      journeyId: typeof payload.journeyId === 'string' ? payload.journeyId : null,
    });
  },

  /**
   * Una tanda de campana. Si quedan destinatarios se vuelve a encolar sola:
   * asi una campana grande avanza sin monopolizar el worker ni pasarse del
   * tiempo maximo de una funcion.
   */
  [JobType.SEND_CAMPAIGN]: async (payload, workspaceId) => {
    const campaignId = String(payload.campaignId ?? '');
    if (!campaignId || !workspaceId) throw new Error('SEND_CAMPAIGN requiere campaignId y workspaceId.');

    const result = await sendCampaignBatch({ workspaceId, campaignId, limit: 50 });

    if (result.remaining > 0) {
      await enqueue({
        type: JobType.SEND_CAMPAIGN,
        workspaceId,
        payload: { campaignId },
        // La tanda va en el dedupeKey: sin eso el reencolado chocaria consigo
        // mismo y la campana se detendria despues de la primera tanda.
        dedupeKey: `campaign:${campaignId}:${result.remaining}`,
        priority: 100,
      });
    }

    return result;
  },

  /** Avanza las inscripciones vencidas. Es el latido de los journeys. */
  [JobType.PROCESS_JOURNEYS]: async () => processDueEnrollments(100),

  [JobType.RUN_JOURNEY_STEP]: async (payload) => {
    const enrollmentId = String(payload.enrollmentId ?? '');
    if (!enrollmentId) throw new Error('RUN_JOURNEY_STEP requiere enrollmentId.');

    return advanceEnrollment(enrollmentId);
  },

  /** Inscribe a quien califique en cada journey publicado. */
  // Punto 7: el mismo job barre los disparadores comerciales; no hay otro motor.
  [JobType.SCAN_JOURNEY_ENTRIES]: async () => ({ segments: await scanJourneyEntries(200), followUps: await scanFollowUpEntries(200) }),

  /**
   * Revisa la salud de los workspaces: integraciones caidas y cupos al limite.
   *
   * Se recorre workspace por workspace en vez de con una consulta global porque
   * cada uno tiene su plan y sus cupos, y el aviso tiene que ser suyo.
   */
  [JobType.SCAN_WORKSPACE_HEALTH]: async (_payload, workspaceId) => {
    const workspaces = workspaceId
      ? [{ id: workspaceId }]
      : await prisma.workspace.findMany({ select: { id: true }, take: 200 });

    let raised = 0;
    let resolved = 0;

    for (const workspace of workspaces) {
      // P0-C: el vencimiento (trial, COMP, fin de gracia) se deriva por fecha y
      // no emite evento. El barrido reconcilia los recursos con el plan
      // vigente; es idempotente, asi que correrlo en cada pasada no cambia nada
      // si el plan no cambio.
      await reconcileSafely(workspace.id);
      const result = await scanWorkspaceHealth(workspace.id);
      raised += result.raised;
      resolved += result.resolved;
    }

    return { workspaces: workspaces.length, raised, resolved };
  },

  /**
   * Mantenimiento diario.
   *
   * Junta en un solo trabajo lo que antes no llamaba nadie: podar trabajos
   * terminados, borrar ventanas de rate limiting viejas, vencer cotizaciones
   * pasadas de fecha y envejecer el scoring de los contactos en silencio.
   *
   * Ir juntos importa menos que existir: cada uno era deuda documentada que
   * dependia de que alguien se acordara de encolarlo a mano.
   */
  [JobType.MAINTENANCE]: async () => {
    const prunedJobs = await pruneFinishedJobs(7);
    const prunedWindows = await pruneRateLimitWindows(24);
    const expiredQuotes = await expireOverdueQuotes();
    const agedScores = await ageStaleScores();
    const media = await purgeExpiredMedia();
    const orphanMedia = await purgeOrphanMedia();
    const blockedMedia = await requeueBlockedMedia();
    const prunedWebhookEvents = await pruneWebhookEvents();
    const prunedMonitoring = await pruneMonitoring();

    return {
      prunedJobs,
      prunedWindows,
      prunedWebhookEvents,
      prunedMonitoring,
      expiredQuotes,
      agedScores,
      media,
      orphanMedia,
      blockedMedia,
    };
  },

  [JobType.PROCESS_CHANNEL_EVENT]: async (payload) => {
    const eventId = String(payload.eventId ?? '');
    if (!eventId) throw new Error('PROCESS_CHANNEL_EVENT requiere eventId.');
    return processChannelEvent(eventId);
  },

  [JobType.RUN_FLOW_STEP]: async (payload) => {
    const runId = String(payload.runId ?? '');
    if (!runId) throw new Error('RUN_FLOW_STEP requiere runId.');
    return advanceFlowRun(runId);
  },

  // P19: publica los posts programados que ya vencieron (y sus reintentos).
  [JobType.PUBLISH_SOCIAL_POSTS]: async () => publishDueSocialPosts(),

  // P38: trae el correo nuevo de los buzones conectados.
  [JobType.SYNC_MAILBOXES]: async () => syncDueMailboxes(),

  [JobType.REFRESH_SEGMENT_COUNTS]: async (_payload, workspaceId) => {
    const segments = await crossTenantPrisma.segment.findMany({
      where: { isActive: true, ...(workspaceId ? { workspaceId } : {}) },
      select: { id: true, workspaceId: true },
      take: 200,
    });

    for (const segment of segments) {
      await refreshSegmentCount(segment.workspaceId, segment.id);
    }

    return { refreshed: segments.length };
  },
};

export function handlerFor(type: JobType): JobHandler {
  const handler = handlers[type];
  if (!handler) throw new Error(`No hay handler para el tipo de trabajo ${type}.`);
  return handler;
}

/** Trabajos recurrentes que el cron debe encolar en cada tick. */
export async function enqueueRecurringJobs(now = new Date()) {
  // Un dedupeKey por minuto hace inofensivo que el cron se ejecute dos veces.
  const minute = now.toISOString().slice(0, 16);

  await enqueue({
    type: JobType.SCAN_SCHEDULED_ACTIONS,
    payload: {},
    dedupeKey: `scan-scheduled:${minute}`,
    priority: 10,
  });

  await enqueue({
    type: JobType.PROCESS_OUTBOX,
    payload: {},
    dedupeKey: `outbox:${minute}`,
    priority: 20,
  });

  // Los journeys se miran cada minuto: un paso de "dos horas" que se ejecuta
  // una hora tarde ya no es el mensaje que se penso.
  await enqueue({
    type: JobType.PROCESS_JOURNEYS,
    payload: {},
    dedupeKey: `journeys:${minute}`,
    priority: 30,
  });

  await enqueue({
    type: JobType.PUBLISH_SOCIAL_POSTS,
    payload: {},
    dedupeKey: `social:${minute}`,
    priority: 30,
  });

  // P38: correo cada 5 minutos (cada buzón, como mucho cada 4).
  const fiveMinutes = `${now.toISOString().slice(0, 15)}${Math.floor(now.getUTCMinutes() % 10 / 5)}`;
  await enqueue({ type: JobType.SYNC_MAILBOXES, payload: {}, dedupeKey: `mail-sync:${fiveMinutes}`, priority: 50 });

  // El barrido de silencio es caro: basta una vez por hora.
  const hour = now.toISOString().slice(0, 13);
  await enqueue({
    type: JobType.SCAN_SILENCE,
    payload: {},
    dedupeKey: `scan-silence:${hour}`,
    priority: 200,
  });

  // Las entradas a journeys tambien: recorren toda la base de contactos.
  await enqueue({
    type: JobType.SCAN_JOURNEY_ENTRIES,
    payload: {},
    dedupeKey: `journey-entries:${hour}`,
    priority: 210,
  });

  // Los recuentos de segmento son informativos: una vez al dia alcanza.
  const day = now.toISOString().slice(0, 10);
  await enqueue({
    type: JobType.REFRESH_SEGMENT_COUNTS,
    payload: {},
    dedupeKey: `segment-counts:${day}`,
    priority: 300,
  });

  // La salud se revisa cada hora: una integracion caida que se descubre al dia
  // siguiente ya costo un dia de conversaciones sin responder.
  await enqueue({
    type: JobType.SCAN_WORKSPACE_HEALTH,
    payload: {},
    dedupeKey: `health:${hour}`,
    priority: 250,
  });

  // D30: la sincronizacion de Shopify no se agendaba sola. Habia que apretar un
  // boton, y si nadie lo apretaba el catalogo quedaba viejo **en silencio**: el
  // agente ofrecia productos que ya no existen a precios que ya no son.
  //
  // Cada cuatro horas es un compromiso: mas seguido gasta cuota de la API de
  // Shopify sin que el catalogo cambie tanto; menos seguido deja al agente
  // trabajando con datos de ayer.
  const bloque = Math.floor(now.getUTCHours() / 4);
  const conexiones = await crossTenantPrisma.commerceConnection.findMany({
    where: { provider: 'SHOPIFY', status: 'CONNECTED' },
    select: { workspaceId: true },
    take: 200,
  });

  for (const conexion of conexiones) {
    await enqueue({
      type: JobType.SYNC_SHOPIFY_CATALOG,
      workspaceId: conexion.workspaceId,
      payload: {},
      dedupeKey: `shopify-sync:${conexion.workspaceId}:${day}-${bloque}`,
      priority: 220,
    });
  }

  // Mantenimiento: lo ultimo de la cola, porque nada depende de el.
  await enqueue({
    type: JobType.MAINTENANCE,
    payload: {},
    dedupeKey: `maintenance:${day}`,
    priority: 400,
  });
}

/**
 * Limpieza de trabajos terminados para que la tabla no crezca sin limite.
 *
 * No se audita: el audit log es por workspace y esto es mantenimiento global.
 * Los trabajos DEAD nunca se borran, porque son justamente los que hay que mirar.
 */
/**
 * Borra los eventos de webhook ya procesados.
 *
 * El payload crudo de Meta lleva el telefono y el nombre de perfil de quien
 * escribio. Se guarda porque permite reprocesar y depurar, pero conservarlo
 * para siempre convierte una tabla tecnica en un archivo de datos personales
 * que nadie recuerda que existe: borrar un contacto no lo tocaba.
 *
 * Reprocesar un evento viejo ya no era posible de todos modos: la idempotencia
 * real esta en el `externalMessageId` unico de cada mensaje, y los estados solo
 * avanzan. Los fallidos se conservan: ahi el payload todavia sirve.
 */
export async function pruneWebhookEvents(olderThanDays = 30) {
  const threshold = new Date(Date.now() - olderThanDays * 24 * 3_600_000);
  const result = await prisma.webhookEvent.deleteMany({
    where: {
      status: { in: [WebhookEventStatus.PROCESSED, WebhookEventStatus.IGNORED] },
      createdAt: { lt: threshold },
    },
  });

  return result.count;
}

export async function pruneFinishedJobs(olderThanDays = 7) {
  const threshold = new Date(Date.now() - olderThanDays * 24 * 3_600_000);
  const result = await crossTenantPrisma.job.deleteMany({
    where: { status: JobStatus.DONE, processedAt: { lt: threshold } },
  });

  return result.count;
}
