import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ActionForm } from '@/components/platform/action-form';
import { DataTable, Empty, PlatformPage, Section } from '@/components/platform/ui';
import { StatusBadge } from '@/components/ui/status-badge';
import { currentPlatformActor } from '@/lib/platform/access';
import { getMonitoringOverview } from '@/lib/platform/monitoring';
import { AREA_LABEL, WORKER_STALE_SECONDS, type Area } from '@/lib/platform/monitoring-rules';

export const dynamic = 'force-dynamic';

const when = (date: Date) => date.toLocaleString('es-CL', { timeZone: 'America/Santiago', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

/** P36: que esta fallando ahora en toda la plataforma. */
export default async function PlatformHealthPage() {
  // El layout no basta: Next renderiza la pagina en paralelo y su payload saldria en el 404.
  if (!(await currentPlatformActor())) notFound();
  const { open, resolved, errors, workerAgeSeconds, emailReady } = await getMonitoringOverview();
  const critical = open.filter((i) => i.severity === 'CRITICAL').length;
  const workerOk = workerAgeSeconds !== null && workerAgeSeconds <= WORKER_STALE_SECONDS;

  return (
    <PlatformPage
      title="Salud"
      subtitle={open.length === 0 ? 'Sin incidencias abiertas.' : `${open.length} ${open.length === 1 ? 'incidencia abierta' : 'incidencias abiertas'}, ${critical} ${critical === 1 ? 'crítica' : 'críticas'}.`}
      action={<ActionForm endpoint="/api/platform/incidents" body={{ action: 'scan' }} fields={[]} submitLabel="Revisar ahora" variant="outline" compact />}
    >
      <Section title="Vigilancia" description="Flow se revisa solo cada 5 minutos.">
        <ul className="space-y-2 text-sm">
          <li className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={workerOk ? 'success' : 'danger'}>{workerOk ? 'Activas' : 'Detenidas'}</StatusBadge>
            Tareas automáticas
            <span className="text-xs text-soft">
              {workerAgeSeconds === null ? 'Todavía no ha corrido ninguna.' : `Última hace ${workerAgeSeconds < 120 ? `${workerAgeSeconds} segundos` : `${Math.round(workerAgeSeconds / 60)} minutos`}.`}
            </span>
          </li>
          <li className="flex flex-wrap items-center gap-2">
            <StatusBadge tone={emailReady ? 'success' : 'warning'}>{emailReady ? 'Activos' : 'Sin configurar'}</StatusBadge>
            Avisos por email
            <span className="text-xs text-soft">
              {emailReady ? 'Las críticas llegan a los SUPER_ADMIN.' : <>Falta conectar Resend. <Link href="/platform/email" className="text-electric hover:underline">Ver qué falta</Link></>}
            </span>
          </li>
        </ul>
      </Section>

      <Section title="Abiertas" description="Se cierran solas cuando el problema pasa. Marcar como vista solo detiene los avisos.">
        {open.length === 0 ? (
          <Empty>Todo en orden.</Empty>
        ) : (
          <ul className="divide-y divide-line">
            {open.map((i) => (
              <li key={i.id} className="flex flex-wrap items-start justify-between gap-3 py-3" data-incident={i.key}>
                <div className="min-w-0 flex-1 basis-64">
                  <p className="flex flex-wrap items-center gap-2 text-sm font-semibold text-carbon">
                    <StatusBadge tone={i.severity === 'CRITICAL' ? 'danger' : 'warning'}>{i.severity === 'CRITICAL' ? 'Crítica' : 'Atención'}</StatusBadge>
                    {i.title}
                  </p>
                  {i.detail && <p className="mt-1 break-words text-xs text-graphite">{i.detail}</p>}
                  <p className="mt-1 text-xs text-soft">
                    {AREA_LABEL[i.area as Area] ?? i.area} · {i.targetWorkspaceId ? <Link className="hover:underline" href={`/platform/workspaces/${i.targetWorkspaceId}`}>{i.workspaceName ?? 'Workspace eliminado'}</Link> : 'Plataforma'} · desde {when(i.openedAt)}
                    {i.occurrences > 1 && ` · ${i.occurrences}.ª vez`}
                  </p>
                </div>
                {i.acknowledgedAt ? (
                  <span className="text-xs text-soft">Vista {when(i.acknowledgedAt)}</span>
                ) : (
                  <ActionForm endpoint="/api/platform/incidents" body={{ action: 'acknowledge', id: i.id }} fields={[]} submitLabel="Marcar como vista" variant="outline" compact />
                )}
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Errores del servidor (24 h)" description="Agrupados por motivo. Los datos personales se ocultan antes de guardarlos.">
        {errors.length === 0 ? (
          <Empty>Sin errores.</Empty>
        ) : (
          <DataTable head={['Último', 'Ruta', 'Veces', 'Mensaje']}>
            {errors.map((e) => (
              <tr key={e.id} className="align-top">
                <td className="whitespace-nowrap py-2 pr-4 text-xs text-soft">{when(e.lastSeenAt)}</td>
                <td className="py-2 pr-4 text-xs">{e.method} {e.route}</td>
                <td className="py-2 pr-4">{e.count}</td>
                <td className="max-w-[360px] break-words py-2 pr-4 text-xs text-graphite">{e.message}</td>
              </tr>
            ))}
          </DataTable>
        )}
      </Section>

      <Section title="Resueltas recientes">
        {resolved.length === 0 ? (
          <Empty>Sin historial todavía.</Empty>
        ) : (
          <DataTable head={['Resuelta', 'Área', 'Incidencia', 'Negocio', 'Abierta']}>
            {resolved.map((i) => (
              <tr key={i.id}>
                <td className="whitespace-nowrap py-2 pr-4 text-xs text-soft">{i.resolvedAt ? when(i.resolvedAt) : ''}</td>
                <td className="py-2 pr-4 text-xs">{AREA_LABEL[i.area as Area] ?? i.area}</td>
                <td className="py-2 pr-4">{i.title}</td>
                <td className="py-2 pr-4 text-xs">{i.workspaceName ?? 'Plataforma'}</td>
                <td className="whitespace-nowrap py-2 pr-4 text-xs text-soft">{when(i.openedAt)}</td>
              </tr>
            ))}
          </DataTable>
        )}
      </Section>
    </PlatformPage>
  );
}
