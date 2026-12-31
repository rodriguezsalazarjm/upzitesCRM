import { z } from 'zod';

/**
 * Producto que se compra en OTRA web (la del negocio, UPZITES LAB, Hotmart...).
 *
 * Flow lo muestra, lo conversa y envia al comprador a esa pagina, pero no crea
 * pedido, no cobra y no entrega: la venta ocurre fuera y Flow no la confirma.
 * Vive en `Product.metadata.externalCheckoutUrl`.
 */
export const EXTERNAL_URL_MAX = 500;

/** Enlace https publico y sin credenciales, normalizado; null si no sirve. */
export function normalizeExternalCheckoutUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > EXTERNAL_URL_MAX) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
  // Un dominio real: ni IP, ni localhost, ni nombres internos.
  if (!/^(?=.{4,253}$)([a-z0-9-]+\.)+(?!local$|internal$|localhost$)[a-z][a-z0-9-]+$/.test(url.hostname)) return null;
  return url.href;
}

/** Vacio o null = se vende dentro de Flow. Ausente = no se toca lo guardado. */
export const externalCheckoutUrlSchema = z
  .string()
  .max(EXTERNAL_URL_MAX, 'El enlace es demasiado largo.')
  .nullable()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined) return undefined;
    if (!value?.trim()) return null;
    const url = normalizeExternalCheckoutUrl(value);
    if (!url) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Pega el enlace completo de tu página, empezando por https://.' });
      return z.NEVER;
    }
    return url;
  });

export function readExternalCheckoutUrl(metadata: unknown): string | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  return normalizeExternalCheckoutUrl((metadata as { externalCheckoutUrl?: unknown }).externalCheckoutUrl);
}
