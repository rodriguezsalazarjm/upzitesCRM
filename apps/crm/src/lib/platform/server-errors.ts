import { createHash } from 'node:crypto';
import { crossTenantPrisma } from '../prisma';
import { sanitizeErrorMessage } from './monitoring-rules';

/**
 * Registra un error no controlado del servidor (P36), agrupado por motivo y
 * hora. Nunca lanza: si la base es justo lo que fallo, queda en el log y el
 * monitor externo lo detecta por `/api/system/health`.
 */
export async function recordServerError(input: { error: unknown; route: string; method: string }, now = new Date()) {
  const name = input.error instanceof Error ? input.error.name : 'Error';
  const message = sanitizeErrorMessage(input.error instanceof Error ? input.error.message : String(input.error));
  const route = input.route.slice(0, 200);
  const fingerprint = createHash('sha256').update([route, input.method, name, message].join('|')).digest('hex').slice(0, 32);
  const hour = new Date(now);
  hour.setUTCMinutes(0, 0, 0);

  try {
    await crossTenantPrisma.platformServerError.upsert({
      where: { fingerprint_hour: { fingerprint, hour } },
      create: { fingerprint, hour, route, method: input.method, message, firstSeenAt: now, lastSeenAt: now },
      update: { count: { increment: 1 }, lastSeenAt: now },
    });
  } catch {
    console.error('server_error_record_failed', { route, name });
  }
}
