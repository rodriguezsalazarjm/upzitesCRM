import { after } from 'next/server';
import { runInboundJobs } from './runner';

/**
 * Procesa lo recien encolado justo despues de responder el webhook: el
 * proveedor recibe su 200 sin esperar y el cliente su respuesta en segundos.
 * Es solo un acelerador. El trabajo ya esta guardado, asi que si esto falla (o
 * no hay un request de Next, como en las pruebas) lo toma el cron.
 */
export function processInboundSoon() {
  try {
    after(async () => {
      try {
        await runInboundJobs();
      } catch (error) {
        console.error('inbound_kick_failed', { error: error instanceof Error ? error.message : String(error) });
      }
    });
  } catch {
    // Fuera de un request de Next, `after` lanza.
  }
}
