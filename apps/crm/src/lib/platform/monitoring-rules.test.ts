import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateSnapshot, sanitizeErrorMessage, type Snapshot } from './monitoring-rules';

const healthy: Snapshot = {
  worker: { lastDoneAgeSeconds: 20, oldestPendingAgeSeconds: 0 },
  deadJobs: [],
  serverErrors: { count: 0, routes: [] },
  webhooksFailed: [],
  paymentIncidents: [],
  deliveriesFailed: [],
  outboxFailed: [],
  emailsFailed: [],
  platformEmailsFailed: 0,
  channelsDown: [],
  tokensExpiring: [],
  mailboxesDown: [],
  flowRunsFailed: [],
  agentRunsFailed: [],
  socialFailed: [],
};
const find = (patch: Partial<Snapshot>) => evaluateSnapshot({ ...healthy, ...patch });

test('una plataforma sana o recien instalada no tiene incidencias', () => {
  assert.deepEqual(evaluateSnapshot(healthy), []);
  assert.deepEqual(find({ worker: { lastDoneAgeSeconds: null, oldestPendingAgeSeconds: 0 } }), []);
});

test('un worker detenido es critico aunque la cola se vea vacia', () => {
  const [finding] = find({ worker: { lastDoneAgeSeconds: 18 * 86_400, oldestPendingAgeSeconds: 0 } });
  assert.equal(finding.key, 'worker:stopped');
  assert.equal(finding.severity, 'CRITICAL');
});

test('cada area del punto 36 produce su incidencia', () => {
  const one = [{ workspaceId: 'w1', count: 1 }];
  const areas = find({
    deadJobs: [{ type: 'SEND_EMAIL', count: 1 }],
    serverErrors: { count: 1, routes: ['/api/x'] },
    webhooksFailed: [{ provider: 'WHATSAPP', count: 1 }],
    paymentIncidents: [{ workspaceId: 'w1', kind: 'AMOUNT_MISMATCH', count: 1 }],
    deliveriesFailed: one,
    outboxFailed: one,
    emailsFailed: one,
    channelsDown: [{ id: 'c1', workspaceId: 'w1', label: 'WhatsApp', reason: null }],
    flowRunsFailed: one,
    agentRunsFailed: one,
    socialFailed: one,
  }).map((f) => f.area);
  assert.deepEqual([...areas].sort(), ['ai', 'automations', 'channels', 'deliveries', 'email', 'messages', 'payments', 'server', 'social', 'webhooks', 'worker']);
});

test('la gravedad sube con la cantidad y con el tipo de pago', () => {
  const severity = (patch: Partial<Snapshot>) => find(patch)[0].severity;
  assert.equal(severity({ outboxFailed: [{ workspaceId: 'w1', count: 4 }] }), 'WARNING');
  assert.equal(severity({ outboxFailed: [{ workspaceId: 'w1', count: 5 }] }), 'CRITICAL');
  assert.equal(severity({ paymentIncidents: [{ workspaceId: 'w1', kind: 'REFUND', count: 9 }] }), 'WARNING');
  assert.equal(severity({ paymentIncidents: [{ workspaceId: 'w1', kind: 'CHARGEBACK', count: 1 }] }), 'CRITICAL');
});

test('los pagos de un negocio van en una sola incidencia y no se mezclan negocios', () => {
  const found = find({
    paymentIncidents: [
      { workspaceId: 'w1', kind: 'REFUND', count: 1 },
      { workspaceId: 'w1', kind: 'ORPHAN_PAYMENT', count: 2 },
      { workspaceId: 'w2', kind: 'REFUND', count: 1 },
    ],
  });
  assert.deepEqual(found.map((f) => [f.key, f.count, f.severity]), [['payments:w1', 3, 'CRITICAL'], ['payments:w2', 1, 'WARNING']]);
});

test('el mensaje de error se guarda sin datos personales ni secretos', () => {
  const clean = sanitizeErrorMessage('Fallo ana@cliente.cl +56 9 1234 5678 Bearer abc.def postgresql://u:clave@host/db cmabc123def456ghi789jkl0');
  for (const secret of ['ana', '1234', 'abc.def', 'clave', 'cmabc']) assert.ok(!clean.includes(secret), `${secret} en ${clean}`);
  assert.match(sanitizeErrorMessage('\nInvalid `prisma.user.findMany()` invocation:\n  secreto\n\nCan\'t reach database server'), /^Can't reach database server$/);
  assert.equal(sanitizeErrorMessage(''), 'Error sin mensaje');
  assert.ok(sanitizeErrorMessage('x '.repeat(900)).length <= 300);
});
