'use client';

import { useEffect, useState } from 'react';
import { Check, Copy, Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';

type Settings = { enabled: boolean; productId: string | null; closeOn: 'WHATSAPP' | 'CHECKOUT' };
type Loaded = { data: Settings; products: { id: string; name: string; whatsappUrl: string | null }[]; whatsappReady: boolean };

const field = 'h-10 w-full rounded-lg border border-line bg-white px-3 text-sm text-carbon';

/** Atencion automatica de una cuenta de Instagram o Messenger. */
export function ChannelAgentSettings({ channelAccountId, canManage }: { channelAccountId: string; canManage: boolean }) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [form, setForm] = useState<Settings | null>(null);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    let active = true;
    fetch(`/api/integrations/channel-agent?channelAccountId=${channelAccountId}`, { cache: 'no-store' })
      .then((response) => (response.ok ? (response.json() as Promise<Loaded>) : Promise.reject(new Error())))
      .then((value) => {
        if (!active) return;
        setLoaded(value);
        setForm(value.data);
      })
      .catch(() => active && setMessage({ ok: false, text: 'No se pudo cargar la atención automática.' }));
    return () => {
      active = false;
    };
  }, [channelAccountId]);

  if (!loaded || !form) return message ? <p className="text-xs text-red-700">{message.text}</p> : null;
  const id = `agent-${channelAccountId}`;
  const shareUrl = loaded.products.find((product) => product.id === form.productId)?.whatsappUrl ?? null;

  async function save() {
    setSaving(true);
    setMessage(null);
    const response = await fetch('/api/integrations/channel-agent', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channelAccountId, ...form }) }).catch(() => null);
    const body = (await response?.json().catch(() => ({}))) as { message?: string } | undefined;
    setMessage(response?.ok ? { ok: true, text: 'Guardado.' } : { ok: false, text: body?.message ?? 'No se pudo guardar.' });
    setSaving(false);
  }

  return (
    <fieldset disabled={!canManage || saving} className="space-y-3 border-t border-line pt-3">
      <label className="flex min-h-10 items-center gap-2 text-sm font-semibold text-carbon">
        <input type="checkbox" className="h-4 w-4" checked={form.enabled} onChange={(event) => setForm({ ...form, enabled: event.target.checked })} />
        Responder automáticamente los mensajes
      </label>
      <div className="space-y-1">
        <label htmlFor={`${id}-product`} className="text-xs text-ash">Producto principal</label>
        <select id={`${id}-product`} className={field} value={form.productId ?? ''} onChange={(event) => setForm({ ...form, productId: event.target.value || null })}>
          <option value="">Detectarlo automáticamente</option>
          {loaded.products.map((product) => <option key={product.id} value={product.id}>{product.name}</option>)}
        </select>
      </div>
      <div className="space-y-1">
        <label htmlFor={`${id}-close`} className="text-xs text-ash">Cuando el cliente confirma que quiere comprar</label>
        <select id={`${id}-close`} className={field} value={form.closeOn} onChange={(event) => setForm({ ...form, closeOn: event.target.value as Settings['closeOn'] })}>
          <option value="WHATSAPP">Enviarlo a mi WhatsApp para cerrar</option>
          <option value="CHECKOUT">Enviarle el enlace de pago aquí mismo</option>
        </select>
        {form.closeOn === 'WHATSAPP' && !loaded.whatsappReady && <p className="text-xs text-amber-800">Falta conectar un número real de WhatsApp.</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {canManage && <Button size="sm" onClick={save}>{saving && <Loader2 className="animate-spin" />}Guardar</Button>}
        {shareUrl && (
          <Button size="sm" variant="outline" onClick={() => navigator.clipboard.writeText(shareUrl).then(() => setCopied(true), () => setMessage({ ok: false, text: 'No se pudo copiar.' }))}>
            {copied ? <Check /> : <Copy />}{copied ? 'Copiado' : 'Copiar enlace de WhatsApp del producto'}
          </Button>
        )}
        {message && <p role="status" className={`text-xs ${message.ok ? 'text-emerald-700' : 'text-red-700'}`}>{message.text}</p>}
      </div>
    </fieldset>
  );
}
