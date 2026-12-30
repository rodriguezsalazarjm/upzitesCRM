-- P36: incidencias de plataforma y errores del servidor.
-- Solo agrega: el codigo anterior convive con este esquema.

-- AlterEnum
ALTER TYPE "PlatformEmailKind" ADD VALUE 'ALERT';

-- CreateTable
CREATE TABLE "platform_incidents" (
    "id" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "area" TEXT NOT NULL,
    "severity" "AlertSeverity" NOT NULL,
    "title" TEXT NOT NULL,
    "detail" TEXT,
    "count" INTEGER NOT NULL DEFAULT 1,
    "target_workspace_id" TEXT,
    "occurrences" INTEGER NOT NULL DEFAULT 1,
    "opened_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolved_at" TIMESTAMP(3),
    "acknowledged_at" TIMESTAMP(3),
    "acknowledged_by" TEXT,
    "notified_at" TIMESTAMP(3),

    CONSTRAINT "platform_incidents_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "platform_server_errors" (
    "id" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "hour" TIMESTAMP(3) NOT NULL,
    "route" TEXT NOT NULL,
    "method" TEXT NOT NULL,
    "message" TEXT NOT NULL,
    "count" INTEGER NOT NULL DEFAULT 1,
    "first_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "platform_server_errors_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "platform_incidents_key_key" ON "platform_incidents"("key");

-- CreateIndex
CREATE INDEX "platform_incidents_resolved_at_severity_idx" ON "platform_incidents"("resolved_at", "severity");

-- CreateIndex
CREATE INDEX "platform_server_errors_last_seen_at_idx" ON "platform_server_errors"("last_seen_at");

-- CreateIndex
CREATE UNIQUE INDEX "platform_server_errors_fingerprint_hour_key" ON "platform_server_errors"("fingerprint", "hour");
