/**
 * Punto 36 — Monitoreo de plataforma contra la base de pruebas: provoca fallos
 * reales en dos negocios y comprueba que se detectan, avisan y resuelven solos.
 * El email usa un proveedor simulado.
 *
 * Uso, desde apps/crm: pnpm test:smoke:monitoring
 */
import './fixtures/test-environment';
import { crossTenantPrisma } from '../src/lib/prisma';
import { acknowledgeIncident, collectSnapshot, getMonitoringOverview, notifyCriticalIncidents, openIncidentCounts, pruneMonitoring, runMonitor, runScheduledMonitor } from '../src/lib/platform/monitoring';
import { recordServerError } from '../src/lib/platform/server-errors';
import type { SendEmailInput } from '../src/lib/email/provider';
import { GET as healthRoute } from '../src/app/api/system/health/route';
import { POST as runJobsRoute } from '../src/app/api/internal/run-jobs/route';
import { POST as incidentsRoute } from '../src/app/api/platform/incidents/route';
import { asUser } from './fixtures/request-context';

let failures = 0;
function check(name: string, ok: boolean, detail: unknown = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FALLA'}  ${name}${ok || detail === '' ? '' : ` — ${JSON.stringify(detail)}`}`);
}

const stamp = Date.now();
const MIN = 60_000;
const at = (minutes: number) => new Date(stamp + minutes * MIN);
const keysOpen = async () => new Set((await crossTenantPrisma.platformIncident.findMany({ where: { resolvedAt: null } })).map((i) => i.key));

async function main() {
  // La suite necesita una base sin fallos previos: solo corre en la aislada.
  await crossTenantPrisma.platformIncident.deleteMany();
  await crossTenantPrisma.platformServerError.deleteMany();
  const [a, b] = await Promise.all(['A', 'B'].map((n) => crossTenantPrisma.workspace.create({ data: { name: `Monitor ${n} ${stamp}`, slug: `monitor-${n.toLowerCase()}-${stamp}` } })));
  const admin = await crossTenantPrisma.user.create({ data: { name: 'Admin', email: `monitor-admin-${stamp}@example.test`, passwordHash: 'x', platformRole: 'SUPER_ADMIN' } });
  const owner = await crossTenantPrisma.user.create({ data: { name: 'Owner', email: `monitor-owner-${stamp}@example.test`, passwordHash: 'x' } });
  await crossTenantPrisma.workspaceMembership.create({ data: { workspaceId: a.id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' } });

  try {
    const heartbeat = await crossTenantPrisma.job.create({ data: { type: 'PROCESS_OUTBOX', payload: {}, status: 'DONE', runAt: at(0), processedAt: at(0) } });
    const baseline = await runMonitor(at(0));
    check('1. Sin fallos no abre incidencias', baseline.open === 0, [...(await keysOpen())]);

    // --- Un fallo de cada tipo -------------------------------------------------
    await crossTenantPrisma.job.create({ data: { type: 'SEND_CAMPAIGN', payload: {}, workspaceId: a.id, status: 'DEAD', processedAt: at(0), lastError: 'x' } });
    await crossTenantPrisma.webhookEvent.create({ data: { provider: 'WHATSAPP', dedupeKey: `m-${stamp}`, payload: {}, status: 'FAILED' } });
    const payment = await crossTenantPrisma.paymentIncident.create({ data: { workspaceId: a.id, kind: 'AMOUNT_MISMATCH', externalPaymentId: `p-${stamp}`, evidence: {} } });
    const channel = await crossTenantPrisma.whatsAppChannel.create({ data: { workspaceId: a.id, wabaId: 'w', phoneNumberId: `ph-${stamp}`, displayPhoneNumber: '+56 9 0000 0000', status: 'NEEDS_ATTENTION', lastErrorMessage: 'Token vencido' } });
    await crossTenantPrisma.whatsAppChannel.create({ data: { workspaceId: b.id, wabaId: 'w', phoneNumberId: `ph2-${stamp}`, displayPhoneNumber: '+56 9 1111 1111', status: 'CONNECTED', tokenExpiresAt: at(3 * 1440 - 1) } });
    await crossTenantPrisma.whatsAppChannel.create({ data: { workspaceId: b.id, wabaId: 'w', phoneNumberId: `ph3-${stamp}`, displayPhoneNumber: '+56 9 2222 2222', status: 'NEEDS_ATTENTION', planLimitedAt: at(0) } });
    await crossTenantPrisma.emailMessage.createMany({ data: Array.from({ length: 5 }, () => ({ workspaceId: b.id, toEmail: 'x@example.test', fromEmail: 'y@example.test', subject: 's', bodyHtml: '', bodyText: '', status: 'BOUNCED' as const })) });
    await crossTenantPrisma.outboxEvent.create({ data: { workspaceId: a.id, type: 'WHATSAPP_MESSAGE', payload: {}, idempotencyKey: `o-${stamp}`, status: 'FAILED' } });
    const flow = await crossTenantPrisma.automationFlow.create({ data: { workspaceId: a.id, name: 'Flujo' } });
    const version = await crossTenantPrisma.automationFlowVersion.create({ data: { flowId: flow.id, version: 1, trigger: {}, nodes: [], edges: [] } });
    await crossTenantPrisma.automationFlowRun.create({ data: { workspaceId: a.id, flowId: flow.id, flowVersionId: version.id, status: 'FAILED', error: 'x' } });
    for (let i = 0; i < 5; i += 1) await recordServerError({ error: new Error('Fallo con ana@cliente.cl'), route: '/api/prueba', method: 'POST' }, at(0));

    const scan = await runMonitor(at(1));
    const open = await keysOpen();
    const expected = ['worker:dead:SEND_CAMPAIGN', 'webhooks:WHATSAPP', `payments:${a.id}`, `channels:down:${channel.id}`, `email:${b.id}`, `messages:${a.id}`, `automations:${a.id}`, 'server:errors'];
    for (const key of expected) check(`2. Detecta ${key.split(':').slice(0, 2).join(':').replace(a.id, 'A').replace(b.id, 'B')}`, open.has(key), [...open]);
    check('3. Avisa del token por vencer', [...open].some((k) => k.startsWith('channels:expiring:')));
    check('4. Un canal pausado por el plan no es una caida; nada de mas', open.size === expected.length + 1 && scan.opened === open.size, [...open]);

    const errors = await crossTenantPrisma.platformServerError.findMany();
    check('5. Errores del servidor agrupados y sin datos personales', errors.length === 1 && errors[0].count === 5 && !errors[0].message.includes('ana@'), errors);

    // --- Avisos ---------------------------------------------------------------
    const mails: SendEmailInput[] = [];
    let accept = false;
    const sender = async (input: SendEmailInput) => {
      if (!accept) return { ok: false as const, error: 'caido', retryable: true };
      mails.push(input);
      return { ok: true as const, providerMessageId: `mon-${stamp}-${mails.length}` };
    };
    check('6. Sin Resend no falla', (await notifyCriticalIncidents(at(1))).sent === 0);
    await notifyCriticalIncidents(at(1), sender as never);
    accept = true;
    await notifyCriticalIncidents(at(2), sender as never);
    const toAdmin = mails.filter((m) => m.to === admin.email);
    check('7. Si el proveedor falla se reintenta: un email al SUPER_ADMIN con las criticas', toAdmin.length === 1 && toAdmin[0].text.includes('pago') && toAdmin[0].text.includes(a.name), mails);
    check('8. El dueño de un negocio no recibe nada', !mails.some((m) => m.to === owner.email));
    const before = mails.length;
    await runMonitor(at(3));
    await notifyCriticalIncidents(at(3), sender as never);
    check('9. El mismo problema no se avisa dos veces', mails.length === before);

    // --- Vista, resolucion y reapertura ----------------------------------------
    const incident = await crossTenantPrisma.platformIncident.findUniqueOrThrow({ where: { key: `channels:down:${channel.id}` } });
    const counts = await openIncidentCounts();
    check('10. Marcar como vista audita y baja el contador', (await acknowledgeIncident(incident.id, admin.id)) && (await openIncidentCounts())!.critical === counts!.critical - 1);
    check('11. Queda en la auditoria de plataforma', (await crossTenantPrisma.platformAuditLog.count({ where: { actorUserId: admin.id, action: 'incident.acknowledged' } })) === 1);
    check('12. Verla dos veces no repite', !(await acknowledgeIncident(incident.id, admin.id)));

    await crossTenantPrisma.whatsAppChannel.update({ where: { id: channel.id }, data: { status: 'CONNECTED' } });
    await crossTenantPrisma.paymentIncident.update({ where: { id: payment.id }, data: { status: 'RESOLVED' } });
    await runMonitor(at(4));
    const after = await keysOpen();
    check('13. Se resuelven solas al arreglarse', !after.has(incident.key) && !after.has(`payments:${a.id}`), [...after]);
    await crossTenantPrisma.whatsAppChannel.update({ where: { id: channel.id }, data: { status: 'NEEDS_ATTENTION' } });
    await runMonitor(at(5));
    const reopened = await crossTenantPrisma.platformIncident.findUniqueOrThrow({ where: { id: incident.id } });
    check('14. Si recae se reabre, cuenta y vuelve a avisar', !reopened.resolvedAt && reopened.occurrences === 2 && !reopened.acknowledgedAt && !reopened.notifiedAt, reopened);
    await runMonitor(at(25 * 60));
    const later = await keysOpen();
    check('15. Los fallos puntuales caducan en 24 h; el canal caido no', !later.has('webhooks:WHATSAPP') && !later.has('worker:dead:SEND_CAMPAIGN') && later.has(incident.key), [...later]);

    await Promise.all([runMonitor(at(6)), runMonitor(at(6)), runMonitor(at(6))]);
    check('16. Barridos simultaneos no duplican', (await crossTenantPrisma.platformIncident.count({ where: { key: incident.key } })) === 1);

    const overview = await getMonitoringOverview();
    check('17. El panel trae el nombre del negocio', overview.open.some((i) => i.workspaceName === a.name));

    // --- Rutas ------------------------------------------------------------------
    const post = (body: unknown) => incidentsRoute(new Request('http://localhost/api/platform/incidents', { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }));
    check('18. El OWNER de un negocio recibe 404', (await asUser({ id: owner.id, workspaceId: a.id }, () => post({ action: 'scan' }))).status === 404);
    check('19. El SUPER_ADMIN puede revisar ahora', (await asUser({ id: admin.id, workspaceId: a.id }, () => post({ action: 'scan' }))).status === 200);
    check('20. Una accion invalida es 400', (await asUser({ id: admin.id, workspaceId: a.id }, () => post({ action: 'borrar' }))).status === 400);

    await crossTenantPrisma.job.update({ where: { id: heartbeat.id }, data: { runAt: new Date(), processedAt: new Date() } });
    const up = await healthRoute();
    const upBody = await up.json();
    check('21. Health 200 con el worker al dia, sin nombres ni detalles', up.status === 200 && upBody.incidents.critical > 0 && !JSON.stringify(upBody).includes('Monitor A'), upBody);
    await crossTenantPrisma.job.updateMany({ where: { status: 'DONE' }, data: { runAt: at(-60), processedAt: at(-60) } });
    await crossTenantPrisma.job.deleteMany({ where: { status: 'PENDING' } });
    const down = await healthRoute();
    check('22. Health 503 si el cron se detuvo aunque la cola este vacia', down.status === 503 && (await down.json()).worker.stale === true);
    check('23. El barrido tambien lo marca', (await collectSnapshot()).worker.lastDoneAgeSeconds! > 3000);

    const fifth = new Date(stamp);
    fifth.setUTCMinutes(5);
    const sixth = new Date(fifth.getTime() + MIN);
    check('24. Barre cada 5 minutos', (await runScheduledMonitor(fifth)) !== null && (await runScheduledMonitor(sixth)) === null);
    process.env.INTERNAL_WORKER_SECRET = 'prueba';
    const cron = await runJobsRoute(new Request('http://localhost/api/internal/run-jobs?limit=20', { method: 'POST', headers: { 'x-internal-secret': 'prueba' } }));
    check('25. El cron sigue funcionando con el monitor', cron.status === 200 && 'monitor' in (await cron.json()));

    await crossTenantPrisma.platformServerError.updateMany({ data: { lastSeenAt: at(-31 * 1440) } });
    await pruneMonitoring();
    check('26. La limpieza borra los errores de mas de 30 dias', (await crossTenantPrisma.platformServerError.count()) === 0);

  } finally {
    await crossTenantPrisma.workspace.deleteMany({ where: { id: { in: [a.id, b.id] } } });
    await crossTenantPrisma.webhookEvent.deleteMany({ where: { dedupeKey: `m-${stamp}` } });
    await crossTenantPrisma.platformAuditLog.deleteMany({ where: { actorUserId: admin.id } });
    await crossTenantPrisma.platformEmailMessage.deleteMany({ where: { kind: 'ALERT' } });
    await crossTenantPrisma.user.deleteMany({ where: { id: { in: [admin.id, owner.id] } } });
    await crossTenantPrisma.platformIncident.deleteMany();
    await crossTenantPrisma.platformServerError.deleteMany();
    await crossTenantPrisma.$disconnect();
  }
}

main()
  .then(() => {
    console.log(failures ? `\n${failures} comprobaciones fallaron.` : '\nTodo en orden.');
    process.exit(failures ? 1 : 0);
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
