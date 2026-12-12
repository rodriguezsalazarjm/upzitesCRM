# Estado de UPZITES Flow — 12 de diciembre de 2026

Auditoría de estabilización de `apps/crm` (UPZITES Flow, crm.upzites.com).
Complementa a [CIERRE-BETA.md](CIERRE-BETA.md) (15-sep) con lo que cambió desde entonces
y con lo que se verificó hoy en este equipo.

---

## 1. Qué se verificó hoy

| Chequeo | Resultado |
|---|---|
| Instalación limpia (`pnpm@11.3.0 install --frozen-lockfile`) | OK |
| `prisma generate` | OK (Prisma 7.8.0) |
| TypeScript (`tsc --noEmit`) | **0 errores** |
| ESLint | **0 errores**, 8 avisos menores (variables sin usar en scripts de QA) |
| `next build` de producción | **OK**, todas las rutas compilan |
| Pruebas unitarias (20 archivos) | **125/125** tras la corrección 2.1 (antes 120/121) |
| Suite de integración (`test:smoke:all`, 15 suites) | **No ejecutada**: este equipo no tiene PostgreSQL ni Docker para la base aislada `crm_pruebas` |
| Proveedores reales (Meta, OpenAI, Mercado Pago, Resend, Shopify) | No se tocaron |

Nota: el equipo tiene Node 26; Prisma avisa que soporta 20.19+, 22.12+ y 24+. Todo funcionó,
pero Vercel debería seguir en Node 22/24.

## 2. Correcciones aplicadas hoy

1. **Prueba de Instagram rota** — `src/lib/instagram/webhook-subscription.ts` importaba Prisma
   al cargar el módulo, por lo que la prueba fallaba sin `DATABASE_URL` aunque inyecta un
   sustituto. Ahora Prisma se carga solo si no se inyecta. 5/5 pruebas pasan.
2. **Respuestas privadas a comentarios usaban un endpoint no documentado** —
   `instagram/client.ts` y `messenger/client.ts` llamaban a `POST /{comment-id}/private_replies`.
   La documentación oficial de Meta (Instagram Platform › Private Replies y Messenger Platform ›
   Private Replies, consultadas hoy) indica `POST /{ig-id | page-id}/messages` con
   `recipient.comment_id`. Se cambió a ese formato. **Sin probar contra Meta real.**

Ambas están en el trabajo sin commitear (ver §4).

## 3. Qué está listo

Construido y probado localmente (con proveedores simulados, según CIERRE-BETA y la suite de
septiembre: 780/780 integración):

- **Núcleo CRM**: contactos, oportunidades, actividades, pedidos, productos, fuentes, insights,
  dashboard, multi-workspace con roles.
- **WhatsApp + Inbox**: recepción/envío, toma de control humana, inbox móvil, recepción de
  archivos (foto/audio/PDF), deduplicación de eventos de Meta.
- **Automatizaciones**: cola, scheduler, reglas y constructor visual de flujos.
- **Agentes IA**: herramientas y base de conocimiento (migración `c2_knowledge`).
- **Comercio**: Mercado Pago (checkout + OAuth de cuenta del cliente), Shopify, infoproductos
  y entrega, cotizador con aprobaciones.
- **Recuperación, email y campañas** (Resend).
- **SaaS**: onboarding por modalidad de negocio, planes, medición de consumo, pantalla de
  suscripción vencida.
- **PWA y notificaciones push** (web lista; falta teléfono real).
- **Operación**: health, interruptores de emergencia, runbooks, despliegue automático a
  crm.upzites.com.

## 4. Qué está a medias (sin commitear)

**Conexión real de Instagram y Messenger (Fase D1)**, ~1.300 líneas nuevas:

- OAuth de Instagram (Business Login for Instagram) y de Messenger (Facebook Login + selector
  de Página), con `state` firmado, nonce en cookie, control de rol y de workspace.
- Suscripción y verificación de webhooks, desconexión, estado, renovación de token de Instagram.
- Respuestas públicas y privadas a comentarios, y bloqueo de DM fuera de la ventana de 24 h.
- Tarjetas en `/integraciones`.

Revisión: el diseño de seguridad está bien (tokens cifrados, no se reasigna una cuenta de otro
workspace, la Página se elige explícitamente). Compila, pasa lint y pruebas unitarias.
**Falta**: commitear, correr `scripts/smoke-meta-oauth.ts` contra base local, y probar con una
cuenta real en modo desarrollo de la app de Meta.

Observación: los DM de Instagram ahora salen por `graph.instagram.com` (correcto para
Instagram Login). Una cuenta conectada por Facebook Login necesitaría `graph.facebook.com`;
hoy ese camino no existe en el onboarding, así que no rompe nada, pero el cliente no lo
distingue.

También hay archivos sin seguimiento que no son de Flow: `upzites-brief/`, `upzites-preview/`,
`docs/harvey-control/`, dos PDF en `apps/web/public/`, `.agents/`, `skills-lock.json`.

## 5. Qué falta para lanzar (por orden de riesgo)

| # | Pendiente | Tipo | Quién |
|---|---|---|---|
| 1 | **10 migraciones sin aplicar en producción** (las 4 de septiembre + Mercado Pago ×2, multichannel gateway, flow job types, custom fields, c2 knowledge). Están empaquetadas en `pending-production-migrations.zip`. Migrar antes de desplegar | Operación | Tú autorizas, agente ejecuta |
| 2 | **Pagos nunca probados con el proveedor real** (Mercado Pago producción) | Prueba | Tú (credenciales del negocio) |
| 3 | **Agente IA nunca respondió con el modelo real** (OpenAI sin saldo) | Gasto | Tú |
| 4 | **Nunca se probó restaurar un backup** de Supabase | Operación | Agente con tu acceso |
| 5 | Número definitivo de WhatsApp (hoy número de prueba) | Decisión comercial | Tú |
| 6 | Instagram/Messenger: terminar D1 y pasar **App Review de Meta** (Advanced Access) | Desarrollo + trámite | Agente + tú |
| 7 | Privacidad: exportación y borrado por titular, textos legales, acuerdos con proveedores | Desarrollo + legal | Abogado + agente |
| 8 | Recorrido visual con dos workspaces y prueba en el Samsung (PWA, push, archivos) | QA | Tú + agente |
| 9 | Entrega real de push (claves VAPID) y bucket de Supabase Storage | Configuración | Agente con tu acceso |

## 6. Qué falta desarrollar (funcionalidad)

- **Enviar adjuntos desde la bandeja** (hoy solo se reciben).
- **Cobro automático de excedentes** del plan (hoy se miden y se cobran a mano).
- **Exportar / borrar datos por titular** (derecho de acceso y supresión).
- **Rotación de `INTEGRATION_ENCRYPTION_KEY`** sin reconectar integraciones.
- **Archivos grandes por streaming** (tope actual 25 MB por cargarlos en memoria).
- **TikTok Business Messaging**: solo contrato y modo demo; requiere acceso de TikTok.
- **Avisos de caducidad de credenciales** (token de WhatsApp de 60 días, etc.).

## 7. Siguiente paso recomendado

1. Commitear el trabajo de Meta D1 + las dos correcciones de hoy en una rama.
2. Levantar PostgreSQL local (o Docker) y correr `test:db:deploy` + `test:smoke:all` + `smoke-meta-oauth`.
3. Con tu autorización: aplicar las 10 migraciones en Supabase producción y desplegar.
