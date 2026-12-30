import { NextResponse } from 'next/server';
import { isEncryptionConfigured } from '@/lib/crypto';
import { getSystemHealth } from '@/lib/platform/monitoring';
import { WORKER_STALE_SECONDS } from '@/lib/platform/monitoring-rules';

export const dynamic = 'force-dynamic';

/**
 * Salud del sistema. NO expone secretos ni datos personales (spec, seccion 16):
 * solo dice si cada pieza esta configurada, nunca con que valor.
 */
export async function GET() {
  const startedAt = Date.now();

  try {
    const { queue, failedOutbox, failedWebhooks, workerAgeSeconds, incidents } = await getSystemHealth();

    // Una cola atascada es un problema aunque la base responda: si el trabajo
    // mas viejo lleva mas de 10 minutos esperando, el cron no esta corriendo.
    const queueStalled = queue.oldestPendingAgeSeconds > 600;

    // P36: si el cron se detiene tampoco se encola nada, y la cola se ve vacia y
    // sana. Lo que delata la caida es cuando termino el ultimo trabajo.
    const workerStale = workerAgeSeconds !== null && workerAgeSeconds > WORKER_STALE_SECONDS;
    const ok = !queueStalled && !workerStale;

    return NextResponse.json(
      {
        ok,
        database: 'ok',
        latencyMs: Date.now() - startedAt,
        queue: { ...queue, stalled: queueStalled },
        worker: { lastDoneAgeSeconds: workerAgeSeconds, stale: workerStale },
        // Solo cantidades: el detalle vive en /platform/salud.
        incidents,
        outbox: { failed: failedOutbox },
        webhooks: { failed: failedWebhooks },
        config: {
          encryption: isEncryptionConfigured(),
          internalWorker: Boolean(process.env.INTERNAL_WORKER_SECRET),
          whatsapp: Boolean(process.env.META_APP_SECRET && process.env.WHATSAPP_VERIFY_TOKEN),
          mercadoPago: Boolean(process.env.MERCADO_PAGO_ACCESS_TOKEN && process.env.MERCADO_PAGO_WEBHOOK_SECRET),
        },
        checkedAt: new Date().toISOString(),
      },
      { status: ok ? 200 : 503 },
    );
  } catch {
    return NextResponse.json(
      {
        ok: false,
        database: 'error',
        latencyMs: Date.now() - startedAt,
        checkedAt: new Date().toISOString(),
      },
      { status: 503 },
    );
  }
}
