import { JobStatus, JobType } from '../../../generated/prisma/client';
import { crossTenantPrisma } from '../prisma';
import { claimJobs, completeJob, failJob, requeueStaleJobs, type ClaimedJob } from './queue';
import { enqueueRecurringJobs, handlerFor } from './handlers';

/**
 * Consumidor de la cola. Lo invoca el cron; tambien puede llamarse a mano desde
 * Ops. Procesa un lote acotado y devuelve el resultado para poder observarlo.
 */
export type RunResult = {
  claimed: number;
  done: number;
  retried: number;
  dead: number;
  requeuedStale: number;
  byType: Record<string, number>;
  errors: { jobId: string; type: string; error: string }[];
};

export type RunOptions = {
  limit?: number;
  /** Encola los trabajos recurrentes antes de procesar. Lo usa el cron. */
  withRecurring?: boolean;
  /** Corta el lote si se acerca el limite de tiempo de la funcion serverless. */
  budgetMs?: number;
  /** Acota la toma a un workspace (worker dedicado o prueba aislada). */
  workspaceId?: string;
};

export async function runJobs(options: RunOptions = {}): Promise<RunResult> {
  const limit = options.limit ?? 20;
  const budgetMs = options.budgetMs ?? 25_000;
  const startedAt = Date.now();

  const result: RunResult = {
    claimed: 0,
    done: 0,
    retried: 0,
    dead: 0,
    requeuedStale: 0,
    byType: {},
    errors: [],
  };

  // Rescata primero lo que quedo bloqueado por un worker caido.
  result.requeuedStale = await requeueStaleJobs();

  if (options.withRecurring) await enqueueRecurringJobs();

  const jobs = await claimJobs(limit, undefined, { workspaceId: options.workspaceId });
  result.claimed = jobs.length;

  for (const job of jobs) {
    if (Date.now() - startedAt > budgetMs) {
      // Se acabo el presupuesto: los que quedan siguen PROCESSING y el
      // rescate de trabajos vencidos los devolvera a PENDING.
      break;
    }

    await runSingleJob(job, result);
  }

  return result;
}

/** Lo que hay entre "el cliente escribio" y "se le contesto". */
const INBOUND_TYPES: JobType[] = [JobType.PROCESS_CHANNEL_EVENT, JobType.PROCESS_WEBHOOK_EVENT, JobType.RUN_FLOW_STEP, JobType.RUN_AGENT];

/** Espera maxima por un trabajo que vence enseguida (la pausa del agente es de 3 s). */
const INBOUND_LOOKAHEAD_MS = 5_000;

/**
 * Atiende los mensajes entrantes apenas llegan, sin esperar el turno del cron.
 *
 * Toma de a un trabajo: si la funcion se corta, a lo sumo uno queda a medias.
 * Convive con el cron y con otros webhooks porque `claimJobs` entrega cada
 * trabajo una sola vez. Lo que no alcance a salir aqui lo toma el cron.
 */
export async function runInboundJobs(options: { budgetMs?: number; workspaceId?: string } = {}) {
  const deadline = Date.now() + (options.budgetMs ?? 25_000);
  const scope = { workspaceId: options.workspaceId, types: INBOUND_TYPES };
  const result: RunResult = { claimed: 0, done: 0, retried: 0, dead: 0, requeuedStale: 0, byType: {}, errors: [] };

  while (Date.now() < deadline) {
    const [job] = await claimJobs(1, undefined, scope);
    if (job) {
      result.claimed += 1;
      await runSingleJob(job, result);
      continue;
    }
    const next = await crossTenantPrisma.job.findFirst({
      where: { status: JobStatus.PENDING, type: { in: INBOUND_TYPES }, runAt: { lte: new Date(Date.now() + INBOUND_LOOKAHEAD_MS) }, ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}) },
      orderBy: { runAt: 'asc' },
      select: { runAt: true },
    });
    if (!next || next.runAt.getTime() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, Math.max(next.runAt.getTime() - Date.now(), 0) + 100));
  }

  return result;
}

async function runSingleJob(job: ClaimedJob, result: RunResult) {
  result.byType[job.type] = (result.byType[job.type] ?? 0) + 1;

  try {
    const handler = handlerFor(job.type);
    await handler((job.payload ?? {}) as Record<string, unknown>, job.workspaceId);
    await completeJob(job.id);
    result.done += 1;
  } catch (error) {
    const outcome = await failJob(job, error);
    if (outcome.dead) {
      result.dead += 1;
    } else {
      result.retried += 1;
    }
    result.errors.push({ jobId: job.id, type: job.type, error: outcome.message });
  }
}
