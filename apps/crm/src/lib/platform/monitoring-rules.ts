/**
 * Reglas del monitoreo de plataforma (P36). Puras: reciben lo que se leyo de la
 * base y dicen que problemas hay. Sin Prisma, para poder probarlas solas.
 */

import { INCIDENT_KIND } from '../commerce/payment-incident-kinds';

export type Severity = 'WARNING' | 'CRITICAL';
export type Area = 'worker' | 'server' | 'webhooks' | 'payments' | 'deliveries' | 'messages' | 'email' | 'channels' | 'automations' | 'ai' | 'social';

export const AREA_LABEL: Record<Area, string> = {
  worker: 'Tareas automáticas',
  server: 'Errores del servidor',
  webhooks: 'Webhooks',
  payments: 'Pagos',
  deliveries: 'Entregas',
  messages: 'Mensajes salientes',
  email: 'Email',
  channels: 'Canales',
  automations: 'Automatizaciones',
  ai: 'Agentes IA',
  social: 'Publicaciones',
};

/** El cron corre cada minuto: diez sin terminar un trabajo es una caida. */
export const WORKER_STALE_SECONDS = 600;
/** Ventana de los fallos puntuales: sin casos nuevos en 24 h, se dan por resueltos. */
export const WINDOW_HOURS = 24;
/** Los errores del servidor se miran en la ultima hora. */
export const SERVER_ERROR_CRITICAL = 5;
const MANY = 5;

export type Finding = {
  key: string;
  area: Area;
  severity: Severity;
  title: string;
  detail: string | null;
  count: number;
  workspaceId: string | null;
};

type ByWorkspace = { workspaceId: string | null; count: number };

export type Snapshot = {
  worker: { lastDoneAgeSeconds: number | null; oldestPendingAgeSeconds: number };
  deadJobs: { type: string; count: number }[];
  serverErrors: { count: number; routes: string[] };
  webhooksFailed: { provider: string; count: number }[];
  paymentIncidents: { workspaceId: string; kind: keyof typeof INCIDENT_KIND; count: number }[];
  deliveriesFailed: ByWorkspace[];
  outboxFailed: ByWorkspace[];
  emailsFailed: ByWorkspace[];
  platformEmailsFailed: number;
  channelsDown: { id: string; workspaceId: string; label: string; reason: string | null }[];
  tokensExpiring: { id: string; workspaceId: string; label: string; days: number }[];
  mailboxesDown: ByWorkspace[];
  flowRunsFailed: ByWorkspace[];
  agentRunsFailed: ByWorkspace[];
  socialFailed: ByWorkspace[];
};

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const minutes = (seconds: number) => {
  const total = Math.round(seconds / 60);
  return total >= 120 ? `${Math.round(total / 60)} horas` : `${total} minutos`;
};

export function evaluateSnapshot(s: Snapshot): Finding[] {
  const found: Finding[] = [];
  const add = (key: string, area: Area, severity: Severity, title: string, count = 1, detail: string | null = null, workspaceId: string | null = null) =>
    found.push({ key, area, severity, title, detail, count, workspaceId });
  const perWorkspace = (rows: ByWorkspace[], area: Area, key: string, one: string, many: string, severity: (count: number) => Severity, detail: string) => {
    for (const row of rows) {
      if (row.count > 0) add(`${key}:${row.workspaceId ?? 'system'}`, area, severity(row.count), plural(row.count, one, many), row.count, detail, row.workspaceId);
    }
  };
  const escalates = (count: number): Severity => (count >= MANY ? 'CRITICAL' : 'WARNING');

  const { lastDoneAgeSeconds: idle, oldestPendingAgeSeconds: oldest } = s.worker;
  if (idle !== null && idle > WORKER_STALE_SECONDS) {
    add('worker:stopped', 'worker', 'CRITICAL', `Sin tareas terminadas hace ${minutes(idle)}`, 1, 'El cron de Supabase o /api/internal/run-jobs no está funcionando. No salen mensajes, seguimientos ni respuestas de IA.');
  }
  if (oldest > WORKER_STALE_SECONDS) {
    add('worker:stalled', 'worker', 'CRITICAL', `Hay tareas esperando hace ${minutes(oldest)}`, 1, 'La cola avanza más lento de lo que se llena.');
  }
  for (const job of s.deadJobs) {
    add(`worker:dead:${job.type}`, 'worker', escalates(job.count), `${plural(job.count, 'tarea agotó', 'tareas agotaron')} sus reintentos: ${job.type}`, job.count, 'El motivo de cada una está en Ops.');
  }

  if (s.serverErrors.count > 0) {
    add(
      'server:errors',
      'server',
      s.serverErrors.count >= SERVER_ERROR_CRITICAL ? 'CRITICAL' : 'WARNING',
      `${plural(s.serverErrors.count, 'error', 'errores')} del servidor en la última hora`,
      s.serverErrors.count,
      s.serverErrors.routes.length ? `En ${s.serverErrors.routes.slice(0, 3).join(', ')}.` : null,
    );
  }

  for (const hook of s.webhooksFailed) {
    add(`webhooks:${hook.provider}`, 'webhooks', escalates(hook.count), `${plural(hook.count, 'evento sin procesar', 'eventos sin procesar')} de ${hook.provider}`, hook.count, 'Llegaron, pero Flow no pudo procesarlos.');
  }

  // Un reembolso es una gestion; lo demas es dinero cobrado sin pedido correcto.
  const payments = new Map<string, { count: number; critical: boolean; kinds: Set<string> }>();
  for (const row of s.paymentIncidents) {
    const entry = payments.get(row.workspaceId) ?? { count: 0, critical: false, kinds: new Set<string>() };
    entry.count += row.count;
    entry.critical ||= row.kind !== 'REFUND';
    entry.kinds.add(INCIDENT_KIND[row.kind].label);
    payments.set(row.workspaceId, entry);
  }
  for (const [workspaceId, entry] of payments) {
    add(`payments:${workspaceId}`, 'payments', entry.critical ? 'CRITICAL' : 'WARNING', plural(entry.count, 'incidencia de pago abierta', 'incidencias de pago abiertas'), entry.count, `${[...entry.kinds].sort().join(', ')}. Se cierran en Pedidos → Incidencias.`, workspaceId);
  }

  perWorkspace(s.deliveriesFailed, 'deliveries', 'deliveries', 'entrega digital falló', 'entregas digitales fallaron', () => 'CRITICAL', 'El comprador pagó y no recibió su producto.');
  perWorkspace(s.outboxFailed, 'messages', 'messages', 'mensaje no salió', 'mensajes no salieron', escalates, 'El canal rechazó el envío y se agotaron los reintentos.');
  perWorkspace(s.emailsFailed, 'email', 'email', 'email falló o rebotó', 'emails fallaron o rebotaron', escalates, 'Incluye rechazos del proveedor, rebotes y quejas de spam.');
  if (s.platformEmailsFailed > 0) {
    add('email:platform', 'email', escalates(s.platformEmailsFailed), `${plural(s.platformEmailsFailed, 'email de plataforma falló', 'emails de plataforma fallaron')}`, s.platformEmailsFailed, 'Invitaciones, contraseñas o avisos. Revisa Email.');
  }

  for (const channel of s.channelsDown) {
    add(`channels:down:${channel.id}`, 'channels', 'CRITICAL', `${channel.label} dejó de funcionar`, 1, channel.reason ?? 'Hay que volver a conectarlo.', channel.workspaceId);
  }
  for (const channel of s.tokensExpiring) {
    add(`channels:expiring:${channel.id}`, 'channels', 'WARNING', channel.days <= 0 ? `${channel.label}: el acceso venció` : `${channel.label}: el acceso vence en ${plural(channel.days, 'día', 'días')}`, 1, 'Renueva el token antes de que dejen de salir los mensajes.', channel.workspaceId);
  }
  perWorkspace(s.mailboxesDown, 'channels', 'channels:mailbox', 'buzón de correo desconectado', 'buzones de correo desconectados', () => 'WARNING', 'Su dueño tiene que volver a conectarlo.');

  perWorkspace(s.flowRunsFailed, 'automations', 'automations', 'automatización falló', 'automatizaciones fallaron', escalates, 'El paso que falló está en el historial del flujo.');
  perWorkspace(s.agentRunsFailed, 'ai', 'ai', 'respuesta de IA falló', 'respuestas de IA fallaron', escalates, 'El lead pudo quedarse sin respuesta.');
  perWorkspace(s.socialFailed, 'social', 'social', 'publicación falló', 'publicaciones fallaron', () => 'WARNING', 'El motivo está en Social.');

  return found;
}

/** Quita del mensaje lo que pueda identificar a alguien o ser un secreto. */
export function sanitizeErrorMessage(raw: string) {
  const lines = raw.split('\n').map((line) => line.trim()).filter(Boolean);
  // Prisma pone el motivo en la ultima linea y antes un trozo del codigo.
  const message = raw.trimStart().startsWith('Invalid `') ? (lines.at(-1) ?? '') : lines.join(' ');
  return (
    message
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[url]')
      .replace(/[^\s@"'<>()]+@[^\s@"'<>()]+/g, '[email]')
      .replace(/\bbearer\s+\S+/gi, '[token]')
      .replace(/\b(?=[\w-]*\d)[\w-]{20,}\b/g, '[id]')
      .replace(/\+?\d[\d\s-]{6,}\d/g, '[número]')
      .slice(0, 300) || 'Error sin mensaje'
  );
}
