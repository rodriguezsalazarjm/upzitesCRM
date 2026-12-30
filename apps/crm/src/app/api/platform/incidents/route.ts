import { NextResponse } from 'next/server';
import { z } from 'zod';
import { parseBody } from '@/lib/http';
import { platformGuard } from '@/lib/platform/access';
import { acknowledgeIncident, runMonitor } from '@/lib/platform/monitoring';

export const dynamic = 'force-dynamic';

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('scan') }),
  z.object({ action: z.literal('acknowledge'), id: z.string().min(1) }),
]);

/** P36: revisar ahora, o marcar una incidencia como vista. */
export async function POST(request: Request) {
  const guard = await platformGuard();
  if (!guard.ok) return guard.response;
  const parsed = await parseBody(request, schema);
  if (!parsed.ok) return parsed.response;

  if (parsed.data.action === 'scan') return NextResponse.json({ data: await runMonitor() });
  if (!(await acknowledgeIncident(parsed.data.id, guard.actor.id))) {
    return NextResponse.json({ message: 'Esa incidencia ya estaba vista o resuelta.' }, { status: 409 });
  }
  return NextResponse.json({ data: { acknowledged: true } });
}
