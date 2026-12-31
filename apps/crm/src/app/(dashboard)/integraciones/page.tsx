import Link from 'next/link';
import { ChevronRight } from 'lucide-react';
import { IntegrationCards } from '@/components/channels/integration-cards';
import { MessengerPageSelector } from '@/components/channels/messenger-page-selector';
import { MetaChannelCard } from '@/components/channels/meta-channel-card';
import { Header } from '@/components/layout/header';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Eyebrow } from '@/components/ui/eyebrow';
import { requireCurrentUser } from '@/lib/auth';
import { canManageChannels } from '@/lib/conversations';
import { MAIL_PROVIDERS, mailProvider } from '@/lib/mail/providers';
import { prisma } from '@/lib/prisma';
import { isLocalDemo } from '@/lib/testing/local-mode';
import type { MailProvider } from '../../../../generated/prisma/client';
import { MercadoPagoIntegrationCard } from './mercado-pago-integration-card';
import { WhatsAppChannelsSummary } from './whatsapp-channels-summary';

export const dynamic = 'force-dynamic';

function Section({ eyebrow, title, description }: { eyebrow: string; title: string; description: string }) {
  return (
    <div className="space-y-1 pt-2 lg:col-span-2">
      <Eyebrow>{eyebrow}</Eyebrow>
      <h2 className="text-lg font-bold tracking-tight">{title}</h2>
      <p className="text-sm text-ash">{description}</p>
    </div>
  );
}

/** El cliente conecta todo con un boton: aqui nunca se piden claves ni se habla de configuracion del servidor. */
export default async function IntegracionesPage({
  searchParams,
}: {
  searchParams: Promise<{ messenger?: string }>;
}) {
  const user = await requireCurrentUser();
  const demo = isLocalDemo();
  const { messenger } = await searchParams;
  const accounts = demo
    ? await prisma.channelAccount.findMany({ where: { workspaceId: user.workspace.id }, select: { id: true, channel: true, externalAccountId: true, displayName: true, status: true, metadata: true } })
    : [];
  const mail = (Object.keys(MAIL_PROVIDERS) as MailProvider[]).filter((provider) => mailProvider(provider)).map((provider) => MAIL_PROVIDERS[provider].label);

  return (
    <div className="flex h-full flex-col overflow-hidden">
      <Header title="Integraciones" subtitle="Conecta tus cuentas para vender y responder desde aquí" />
      <div className="grid flex-1 content-start gap-4 overflow-y-auto px-4 pb-8 pt-2 sm:px-8 lg:grid-cols-2">
        <Section eyebrow="Cobros" title="Recibe tus pagos" description="El dinero de tus ventas llega directo a tu cuenta." />
        <MercadoPagoIntegrationCard />
        <div className="hidden lg:block" />
        {demo ? (
          <IntegrationCards accounts={accounts} demo canManage={canManageChannels(user.role)} />
        ) : (
          <Section eyebrow="Mensajería" title="Conversa con tus clientes" description="Autoriza cada cuenta con un botón. Los mensajes llegan a tu Inbox." />
        )}
        <WhatsAppChannelsSummary workspaceId={user.workspace.id} />
        {!demo && (
          <>
            {messenger === 'elegir_pagina' && <MessengerPageSelector />}
            <MetaChannelCard channel="INSTAGRAM" label="Instagram" description="Responde mensajes y comentarios de tu cuenta profesional." />
            <MetaChannelCard channel="MESSENGER" label="Messenger" description="Responde los mensajes de tu Página de Facebook." />
            <MetaChannelCard channel="TIKTOK" label="TikTok" description="Publica videos en tu cuenta desde Social." />
          </>
        )}
        {mail.length > 0 && (
          <Card>
            <CardHeader className="pb-2"><CardTitle>Correo</CardTitle></CardHeader>
            <CardContent className="space-y-3 text-[13px] text-ash">
              <p>Lee y responde tu correo de {mail.join(' o ')} junto a tus conversaciones.</p>
              <Link href="/inbox/email" className="inline-flex items-center gap-1 text-xs font-semibold text-carbon hover:underline">
                Conectar correo <ChevronRight className="h-3.5 w-3.5" />
              </Link>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
