# Estado de UPZITES Flow — 12 de diciembre de 2026

Auditoría de estabilización de `apps/crm` sobre `origin/master` (`86d449f`, 21-nov).
El detalle por bloque vive en [MASTER_EXECUTION_STATUS.md](MASTER_EXECUTION_STATUS.md); este
documento resume qué está listo, qué falta y qué se corrigió hoy.

> Nota: la carpeta `C:\Compartido\UPZITES\Dev web&apps\upzites` estaba en `release-hardening`
> (31-oct), 75 commits por detrás de `master`, con una copia vieja de D1 sin commitear. La
> rama `feat/flow-meta-d1` que salió de ahí está obsoleta.

---

## 1. Verificación de hoy (rama `fix/flow-stabilization`)

| Chequeo | Resultado |
|---|---|
| TypeScript (`tsc --noEmit`) | 0 errores |
| Pruebas unitarias | **423/423** (en `master`: 420/423) |
| Migraciones en `crm_pruebas` (PostgreSQL 18 local, aislada con marcador) | 57/57 |
| Integración: 28 suites de `run-smoke.ts` + `smoke-meta-oauth` | **1.594/1.594** (en `master`: 1.592/1.594) |
| Producción: migraciones | **57/57 aplicadas** (20-nov, ventana P35). No hay nada pendiente |
| Producción: `crm.upzites.com/api/system/health` | **503, `database: error`** (12-dic ~15:50 UTC) |

## 2. Correcciones

1. **Respuestas privadas a comentarios (Instagram y Messenger)** usaban
   `POST /{comment-id}/private_replies`, que la documentación oficial de Meta no recoge. Ahora
   usan `POST /{ig-id | page-id}/messages` con `recipient.comment_id`, como indican las páginas
   *Instagram Platform › Private Replies* y *Messenger Platform › Private Replies*.
   Sin probar contra Meta real (P28).
2. **Tres pruebas unitarias** (`instagram/inbound`, `instagram/webhook-subscription`,
   `social/tiktok-publish`) fallaban sin `DATABASE_URL`. Usan ahora la misma convención que
   `social/ai-content.test.ts`: URL de mentira e import dinámico.
3. **Cuatro pruebas de integración desactualizadas** respecto de cambios intencionales:
   - `smoke-fase-c-channels`: respondía un comentario con DM ordinario (Meta no lo permite; la
     guarda de ventana de 24 h lo bloquea). Ahora usa respuesta privada, como `catalog.ts`.
   - `smoke-meta-oauth`: simulaba la ruta antigua; ahora verifica `recipient.comment_id`.
   - `smoke-fase2`: usaba `message_template_status_update` como evento "no soportado", pero P26
     lo procesa. El ejemplo pasa a `phone_number_quality_update`.
   - `smoke-p0e` O2 (el fallo "desde antes de P32" de NEXT_SESSION): esperaba que las tareas de
     OWNER/ADMIN no contaran en el progreso de un MEMBER; P18 decidió que sí cuentan. La
     comprobación sigue la regla vigente.

## 3. Qué está listo (CONCLUIDO en MASTER_EXECUTION_STATUS)

Núcleo SaaS multi-workspace (P0), release readiness, tutoriales contextuales, checklist de
activación, calendario editorial, Visual Feed Planner, Content Library, asistente del feed,
Quote Studio, incidencias de pago. Producción tiene el esquema completo.

## 4. Qué está construido pero sin validar con el mundo real

Product Sales Studio, seguimiento comercial, Campaign Routing, CTWA/atribución, OAuth de
Instagram/Messenger (D1), Instagram estilo ManyChat, Flow Builder, plantillas de automatización,
experiencia por rubro, personalización de interfaz, funnel/atribución.

## 5. Qué falta (bloqueos externos, por impacto)

| Bloqueo | Desbloquea | Quién |
|---|---|---|
| **Producción caída**: actualizar la contraseña nueva en Vercel y redesplegar | Todo | Tú |
| Meta Tech Provider + app con Instagram Login + webhook público + App Review | WhatsApp Manager, Instagram, onboarding, CTWA, Meta Ads | Tú (trámite) + agente |
| Mercado Pago TEST con cuenta empresarial (túnel HTTPS) | Bump/upsell, funnel real, negocios reales | Tú |
| OpenAI con saldo | IA de ventas, IA de contenido | Tú |
| Resend + dominio verificado | Email transaccional, cotizaciones por email | Tú |
| Buckets de Supabase `deliverables` y `knowledge` | Entrega digital, base de conocimiento | Agente con tu acceso |
| App OAuth de Google (gmail.modify) y Microsoft Entra | Email Client Lite | Tú |
| TikTok for Developers (Login Kit + Content Posting) | TikTok | Tú |
| Plantilla de WhatsApp aprobada real | Plantillas fuera de 24 h | Tú |

## 6. Qué falta desarrollar

- P36 observabilidad (siguiente bloque del plan).
- "Probar flujo" en seco en el Flow Builder.
- Agenda/citas para rubros de servicios; tutoriales por rubro aún genéricos.
- Reembolso desde el CRM (hoy se hace en Mercado Pago).
- Pendientes de septiembre: enviar adjuntos desde la bandeja, cobro automático de excedentes,
  exportar/borrar datos por titular, rotación de la clave de cifrado, archivos > 25 MB, avisos de
  caducidad de credenciales, prueba de restauración de backup.
