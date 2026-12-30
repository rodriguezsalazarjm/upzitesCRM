import { assertProductionEnv } from '@/lib/env';

export async function register() {
  // Solo en el runtime de Node y no durante el build (donde Vercel aun podria
  // no exponer todas las vars): validamos al iniciar el server productivo.
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  assertProductionEnv();
}

/** P36: Next avisa aqui de cada error no controlado del servidor. */
export async function onRequestError(
  error: unknown,
  request: { method: string },
  context: { routePath: string },
) {
  // El import va dentro del `if`: asi Next lo elimina del paquete edge, que no
  // puede cargar Prisma. Con un `return` anticipado lo empaqueta y falla.
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { recordServerError } = await import('@/lib/platform/server-errors');
    await recordServerError({ error, method: request.method, route: context.routePath });
  }
}
