import { JobStatus, PlatformRole } from '../../../generated/prisma/enums';
import { queueStats } from '../jobs/queue';
import { crossTenantPrisma } from '../prisma';
import { AREA_LABEL, evaluateSnapshot, WINDOW_HOURS, type Area, type Finding, type Snapshot } from './monitoring-rules';
import { platformEmailConfigured, sendPlatformEmail, type PlatformEmailSender } from './transactional-email';

/**
 * Monitoreo de plataforma (P36): junta los fallos de todos los negocios en
 * incidencias que se abren, se actualizan y se resuelven solas, y avisa por
 * email de las criticas. Cross-tenant por definicion: quien muestre el detalle
 * DEBE haber pasado por `currentPlatformActor()` o `platformGuard()`.
 */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Segundos desde el ultimo trabajo terminado; null si nunca corrio ninguno. */
export async function workerLastDoneAgeSeconds(now = new Date()) {
  // Por `runAt` y no por `processedAt`: usa el indice (status, runAt).
  const last = await crossTenantPrisma.job.findFirst({
    where: { status: JobStatus.DONE },
    orderBy: { runAt: 'desc' },
    select: { runAt: true, processedAt: true },
  });
  return last ? Math.max(0, Math.round((now.getTime() - (last.processedAt ?? last.runAt).getTime()) / 1000)) : null;
}

export async function collectSnapshot(now = new Date()): Promise<Snapshot> {
  const db = crossTenantPrisma;
  const since = new Date(now.getTime() - WINDOW_HOURS * HOUR);
  const lastHour = new Date(now.getTime() - HOUR);
  const count = { _count: { _all: true } } as const;
  const rows = (groups: { workspaceId: string | null; _count: { _all: number } }[]) => groups.map((g) => ({ workspaceId: g.workspaceId, count: g._count._all }));

  // En tandas: el pooler tiene pocas conexiones y esto corre junto al worker.
  const [lastDoneAgeSeconds, oldest, deadJobs, serverErrors] = await Promise.all([
    workerLastDoneAgeSeconds(now),
    db.job.findFirst({ where: { status: 'PENDING', runAt: { lte: now } }, orderBy: { runAt: 'asc' }, select: { runAt: true } }),
    db.job.groupBy({ by: ['type'], where: { status: 'DEAD', processedAt: { gte: since } }, ...count }),
    db.platformServerError.findMany({ where: { lastSeenAt: { gte: lastHour } }, orderBy: { count: 'desc' }, select: { route: true, count: true } }),
  ]);
  const [webhooks, payments, deliveries, outbox] = await Promise.all([
    db.webhookEvent.groupBy({ by: ['provider'], where: { status: 'FAILED', createdAt: { gte: since } }, ...count }),
    // Las de pago no caducan: siguen abiertas hasta que alguien las cierra.
    db.paymentIncident.groupBy({ by: ['workspaceId', 'kind'], where: { status: 'OPEN' }, ...count }),
    db.digitalDelivery.groupBy({ by: ['workspaceId'], where: { status: 'FAILED', updatedAt: { gte: since } }, ...count }),
    db.outboxEvent.groupBy({ by: ['workspaceId'], where: { status: 'FAILED', updatedAt: { gte: since } }, ...count }),
  ]);
  const badEmail = { in: ['FAILED', 'BOUNCED', 'COMPLAINED'] as ('FAILED' | 'BOUNCED' | 'COMPLAINED')[] };
  const [emails, platformEmailsFailed, whatsapp, accounts] = await Promise.all([
    db.emailMessage.groupBy({ by: ['workspaceId'], where: { status: badEmail, updatedAt: { gte: since } }, ...count }),
    db.platformEmailMessage.count({ where: { status: badEmail, updatedAt: { gte: since } } }),
    db.whatsAppChannel.findMany({
      // Un numero pausado por el plan no esta caido.
      where: { planLimitedAt: null, OR: [{ status: 'NEEDS_ATTENTION' }, { status: 'CONNECTED', tokenExpiresAt: { lte: new Date(now.getTime() + 7 * DAY) } }] },
      select: { id: true, workspaceId: true, displayPhoneNumber: true, status: true, tokenExpiresAt: true, lastErrorMessage: true },
    }),
    db.channelAccount.findMany({
      where: { planLimitedAt: null, status: { in: ['NEEDS_ATTENTION', 'REAUTH_REQUIRED'] } },
      select: { id: true, workspaceId: true, channel: true, displayName: true, lastError: true },
    }),
  ]);
  const [stores, integrations, mailboxes] = await Promise.all([
    db.commerceConnection.findMany({ where: { status: 'ERROR' }, select: { id: true, workspaceId: true, provider: true } }),
    // WhatsApp ya se revisa por numero.
    db.integration.findMany({ where: { status: 'NEEDS_ATTENTION', provider: { not: 'WHATSAPP' } }, select: { id: true, workspaceId: true, name: true } }),
    db.mailboxAccount.groupBy({ by: ['workspaceId'], where: { status: { in: ['ERROR', 'REVOKED'] } }, ...count }),
  ]);
  const [flowRuns, agentRuns, social] = await Promise.all([
    db.automationFlowRun.groupBy({ by: ['workspaceId'], where: { status: 'FAILED', updatedAt: { gte: since } }, ...count }),
    db.agentRun.groupBy({ by: ['workspaceId'], where: { status: { in: ['FAILED', 'ABORTED'] }, createdAt: { gte: since } }, ...count }),
    db.socialPost.groupBy({ by: ['workspaceId'], where: { status: 'FAILED', updatedAt: { gte: since } }, ...count }),
  ]);

  return {
    worker: { lastDoneAgeSeconds, oldestPendingAgeSeconds: oldest ? Math.round((now.getTime() - oldest.runAt.getTime()) / 1000) : 0 },
    deadJobs: deadJobs.map((g) => ({ type: g.type, count: g._count._all })),
    serverErrors: { count: serverErrors.reduce((sum, e) => sum + e.count, 0), routes: [...new Set(serverErrors.map((e) => e.route))] },
    webhooksFailed: webhooks.map((g) => ({ provider: g.provider, count: g._count._all })),
    paymentIncidents: payments.map((g) => ({ workspaceId: g.workspaceId, kind: g.kind, count: g._count._all })),
    deliveriesFailed: rows(deliveries),
    outboxFailed: rows(outbox),
    emailsFailed: rows(emails),
    platformEmailsFailed,
    channelsDown: [
      ...whatsapp.filter((c) => c.status === 'NEEDS_ATTENTION').map((c) => ({ id: c.id, workspaceId: c.workspaceId, label: `WhatsApp ${c.displayPhoneNumber}`, reason: c.lastErrorMessage })),
      ...accounts.map((a) => ({ id: a.id, workspaceId: a.workspaceId, label: `${a.channel} ${a.displayName ?? ''}`.trim(), reason: a.lastError })),
      ...stores.map((s) => ({ id: s.id, workspaceId: s.workspaceId, label: String(s.provider), reason: 'La sincronización del catálogo está fallando.' })),
      ...integrations.map((i) => ({ id: i.id, workspaceId: i.workspaceId, label: i.name, reason: null })),
    ],
    tokensExpiring: whatsapp.flatMap((c) =>
      c.status === 'CONNECTED' && c.tokenExpiresAt
        ? [{ id: c.id, workspaceId: c.workspaceId, label: `WhatsApp ${c.displayPhoneNumber}`, days: Math.ceil((c.tokenExpiresAt.getTime() - now.getTime()) / DAY) }]
        : [],
    ),
    mailboxesDown: rows(mailboxes),
    flowRunsFailed: rows(flowRuns),
    agentRunsFailed: rows(agentRuns),
    socialFailed: rows(social),
  };
}

/** Abre, actualiza y resuelve incidencias segun lo encontrado. */
export async function syncIncidents(findings: Finding[], now = new Date()) {
  return crossTenantPrisma.$transaction(async (tx) => {
    // Dos barridos a la vez abririan (y avisarian) lo mismo dos veces.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('platform:monitor', 0))`;
    const keys = findings.map((f) => f.key);
    const existing = new Map((await tx.platformIncident.findMany({ where: { OR: [{ key: { in: keys } }, { resolvedAt: null }] } })).map((i) => [i.key, i]));
    let opened = 0;

    for (const finding of findings) {
      const { key, workspaceId, ...rest } = finding;
      const data = { ...rest, targetWorkspaceId: workspaceId, lastSeenAt: now };
      const current = existing.get(key);
      if (!current) {
        await tx.platformIncident.create({ data: { key, ...data, openedAt: now } });
        opened += 1;
      } else if (current.resolvedAt) {
        await tx.platformIncident.update({
          where: { key },
          data: { ...data, openedAt: now, resolvedAt: null, acknowledgedAt: null, acknowledgedById: null, notifiedAt: null, occurrences: { increment: 1 } },
        });
        opened += 1;
      } else {
        // Si empeora se vuelve a avisar, aunque ya se hubiera marcado como vista.
        const worse = current.severity !== 'CRITICAL' && finding.severity === 'CRITICAL';
        await tx.platformIncident.update({ where: { key }, data: { ...data, ...(worse ? { acknowledgedAt: null, acknowledgedById: null, notifiedAt: null } : {}) } });
      }
    }

    const resolved = await tx.platformIncident.updateMany({ where: { resolvedAt: null, key: { notIn: keys } }, data: { resolvedAt: now } });
    return { open: findings.length, opened, resolved: resolved.count };
  });
}

/**
 * Un solo email por barrido con las criticas aun no avisadas, a los
 * SUPER_ADMIN. `sender` solo para tests.
 */
export async function notifyCriticalIncidents(now = new Date(), sender?: PlatformEmailSender) {
  if (!sender && !platformEmailConfigured()) return { sent: 0, reason: 'NOT_CONFIGURED' as const };
  const pending = await crossTenantPrisma.platformIncident.findMany({
    where: { severity: 'CRITICAL', resolvedAt: null, acknowledgedAt: null, notifiedAt: null },
    orderBy: { openedAt: 'asc' },
  });
  if (pending.length === 0) return { sent: 0 };

  const ids = pending.map((i) => i.id);
  // Se marcan antes de enviar: si dos barridos coinciden, solo uno las toma.
  const claimed = await crossTenantPrisma.platformIncident.updateMany({ where: { id: { in: ids }, notifiedAt: null }, data: { notifiedAt: now } });
  if (claimed.count !== ids.length) return { sent: 0 };

  const [admins, names] = await Promise.all([
    crossTenantPrisma.user.findMany({ where: { platformRole: PlatformRole.SUPER_ADMIN }, select: { email: true } }),
    workspaceNames(pending.map((i) => i.targetWorkspaceId)),
  ]);
  const url = `${(process.env.NEXT_PUBLIC_CRM_BASE_URL ?? 'http://localhost:3001').replace(/\/+$/, '')}/platform/salud`;
  const lines = pending.map((i) => {
    const workspace = i.targetWorkspaceId ? names.get(i.targetWorkspaceId) : null;
    return `${AREA_LABEL[i.area as Area] ?? i.area}: ${i.title}${workspace ? ` (${workspace})` : ''}`;
  });
  const subject = pending.length === 1 ? `Upzites Flow: ${pending[0].title}` : `Upzites Flow: ${pending.length} incidencias críticas`;

  let sent = 0;
  for (const admin of admins) {
    const outcome = await sendPlatformEmail(
      {
        kind: 'ALERT',
        to: admin.email,
        subject,
        text: `${lines.map((line) => `- ${line}`).join('\n')}\n\nRevisar: ${url}\n`,
        html: `<ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul><p><a href="${escapeHtml(url)}">Revisar en Salud</a></p>`,
        idempotencyKey: `monitor:${now.getTime()}:${admin.email}`,
      },
      sender,
    ).catch(() => ({ sent: false as const }));
    if (outcome.sent) sent += 1;
  }
  // Nadie lo recibio: el proximo barrido lo intenta de nuevo.
  if (sent === 0) await crossTenantPrisma.platformIncident.updateMany({ where: { id: { in: ids } }, data: { notifiedAt: null } });
  return { sent };
}

const escapeHtml = (value: string) => value.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] as string);

export async function runMonitor(now = new Date()) {
  const result = await syncIncidents(evaluateSnapshot(await collectSnapshot(now)), now);
  return { ...result, notified: (await notifyCriticalIncidents(now)).sent };
}

/** Lo llama el cron de cada minuto; barre cada cinco. Nunca tumba al worker. */
export async function runScheduledMonitor(now = new Date()) {
  if (now.getUTCMinutes() % 5 !== 0) return null;
  try {
    return await runMonitor(now);
  } catch (error) {
    console.error('platform_monitor_failed', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

/** Incidencias abiertas que nadie marco como vistas. null si no se pudo leer. */
export async function openIncidentCounts() {
  try {
    const groups = await crossTenantPrisma.platformIncident.groupBy({ by: ['severity'], where: { resolvedAt: null, acknowledgedAt: null }, _count: { _all: true } });
    const of = (severity: string) => groups.find((g) => g.severity === severity)?._count._all ?? 0;
    return { critical: of('CRITICAL'), warning: of('WARNING') };
  } catch {
    return null;
  }
}

/** Lo que publica `/api/system/health`: solo cantidades, sin datos de nadie. */
export async function getSystemHealth() {
  const [queue, failedOutbox, failedWebhooks, workerAgeSeconds, incidents] = await Promise.all([
    queueStats(),
    crossTenantPrisma.outboxEvent.count({ where: { status: 'FAILED' } }),
    crossTenantPrisma.webhookEvent.count({ where: { status: 'FAILED' } }),
    workerLastDoneAgeSeconds(),
    openIncidentCounts(),
  ]);
  return { queue, failedOutbox, failedWebhooks, workerAgeSeconds, incidents };
}

async function workspaceNames(ids: (string | null)[]) {
  const wanted = [...new Set(ids.filter((id): id is string => Boolean(id)))];
  if (wanted.length === 0) return new Map<string, string>();
  const found = await crossTenantPrisma.workspace.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true } });
  return new Map(found.map((w) => [w.id, w.name]));
}

export async function getMonitoringOverview() {
  const [open, resolved, errors, workerAgeSeconds] = await Promise.all([
    crossTenantPrisma.platformIncident.findMany({ where: { resolvedAt: null }, orderBy: [{ severity: 'desc' }, { openedAt: 'asc' }] }),
    crossTenantPrisma.platformIncident.findMany({ where: { resolvedAt: { not: null } }, orderBy: { resolvedAt: 'desc' }, take: 20 }),
    crossTenantPrisma.platformServerError.findMany({ where: { lastSeenAt: { gte: new Date(Date.now() - DAY) } }, orderBy: { lastSeenAt: 'desc' }, take: 20 }),
    workerLastDoneAgeSeconds(),
  ]);
  const names = await workspaceNames([...open, ...resolved].map((i) => i.targetWorkspaceId));
  const named = (rows: typeof open) => rows.map((i) => ({ ...i, workspaceName: i.targetWorkspaceId ? (names.get(i.targetWorkspaceId) ?? null) : null }));
  return { open: named(open), resolved: named(resolved), errors, workerAgeSeconds, emailReady: platformEmailConfigured() };
}

/** "Ya lo vi": deja de avisar, pero sigue abierta hasta que el problema pase. */
export async function acknowledgeIncident(id: string, actorUserId: string) {
  return crossTenantPrisma.$transaction(async (tx) => {
    const updated = await tx.platformIncident.updateMany({ where: { id, resolvedAt: null, acknowledgedAt: null }, data: { acknowledgedAt: new Date(), acknowledgedById: actorUserId } });
    if (updated.count === 0) return false;
    const incident = await tx.platformIncident.findUniqueOrThrow({ where: { id } });
    await tx.platformAuditLog.create({
      data: { actorUserId, action: 'incident.acknowledged', targetWorkspaceId: incident.targetWorkspaceId, metadata: { key: incident.key, title: incident.title } },
    });
    return true;
  });
}

export async function pruneMonitoring(now = new Date()) {
  const [errors, incidents] = await Promise.all([
    crossTenantPrisma.platformServerError.deleteMany({ where: { lastSeenAt: { lt: new Date(now.getTime() - 30 * DAY) } } }),
    crossTenantPrisma.platformIncident.deleteMany({ where: { resolvedAt: { lt: new Date(now.getTime() - 90 * DAY) } } }),
  ]);
  return errors.count + incidents.count;
}
