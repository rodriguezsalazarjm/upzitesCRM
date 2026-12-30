# P36 — Observabilidad

Objetivo: enterarse de los fallos críticos antes que el cliente. Nace de la caída del 12 al 30 de diciembre de 2026: la base rechazó la clave durante 18 días y nadie lo supo.

## Cómo funciona

1. **Desde dentro.** El cron de cada minuto (`/api/internal/run-jobs`) revisa la plataforma cada 5 minutos (`src/lib/platform/monitoring.ts`). Cada problema es una incidencia en `platform_incidents`: se abre, se actualiza y se resuelve sola. Si recae, se reabre y cuenta otra vez.
2. **Desde fuera.** `.github/workflows/flow-monitor.yml` consulta `/api/system/health` cada 15 minutos (GitHub puede atrasarlo). Es lo único que avisa si se cae la base, el cron o la app: la ejecución falla y GitHub manda un email. Avisa como mucho cada 6 horas.

El panel está en `/platform/salud` (PLATFORM_ADMIN y SUPER_ADMIN; 404 para el resto).

## Qué cubre

| Punto del plan | Qué se detecta |
| --- | --- |
| Health | Base, cola y último trabajo terminado. Responde 503 si el cron lleva más de 10 minutos detenido, aunque la cola esté vacía. |
| Error monitoring | Errores no controlados del servidor (`onRequestError`), agrupados por motivo y hora. Se ocultan emails, teléfonos, tokens y URLs. |
| Webhook failures | Eventos de Meta, Mercado Pago, etc. en FAILED. |
| Failed jobs | Tareas que agotaron sus reintentos, por tipo. |
| Payment exceptions | Incidencias de pago abiertas (P31) y entregas digitales fallidas. |
| Email failures | Emails de negocios y de plataforma fallidos, rebotados o marcados como spam. |
| Channel disconnects | WhatsApp, Instagram, Messenger, TikTok, tiendas y buzones caídos; tokens de WhatsApp que vencen en 7 días. |
| Automation failures | Automatizaciones, respuestas de IA, mensajes salientes y publicaciones fallidas. |
| Alertas internas | Email a los SUPER_ADMIN por cada crítica nueva. Necesita Resend. |
| Auditoría | Marcar una incidencia como vista queda en `/platform/audit`. |

Los fallos puntuales dejan de contar a las 24 horas; los pagos y canales siguen abiertos hasta que se arreglan. El mantenimiento diario borra errores de más de 30 días e incidencias resueltas de más de 90.

## Publicar

1. Aplicar `20261230120000_platform_observability` (solo agrega dos tablas y un valor de enum).
2. Llevar la rama a `master`: despliega Vercel y activa el workflow.
3. Comprobar `/api/system/health` (trae `worker` e `incidents`), `/platform/salud` y una ejecución manual de "Flow monitor".

Quien publique el workflow recibe los emails de fallo; hay que tener activas las notificaciones de Actions en GitHub.

## Pruebas

`pnpm test:platform` (reglas) y `pnpm test:smoke:monitoring` (26 comprobaciones con base de pruebas).

En `master` ya fallaban, y siguen igual: `smoke-fase2`, `smoke-fase-c-channels`, `smoke-p0b` y `smoke-p0e`.
