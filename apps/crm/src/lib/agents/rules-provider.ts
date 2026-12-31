import { ModelProviderError, OpenAIProvider, type CompleteInput, type ModelProvider, type ModelResponse } from './provider';
import { isClearPurchaseConfirmation } from './purchase-intent';

/**
 * Vendedor sin IA: responde SOLO con lo que el negocio cargo (precio, preguntas
 * frecuentes, garantia, objeciones, perfil) y crea el enlace de pago cuando el
 * cliente confirma. No cuesta nada y no redacta datos propios.
 *
 * Lo que no sabe lo deriva a una persona. Es a proposito: una respuesta
 * equivocada a quien esta por comprar cuesta mas que hacerlo esperar.
 */

const STOPWORDS = new Set(
  'para como este esta esto estos estas tiene tienen puedo puede quiero cuando donde sobre desde hasta pero porque cual cuales algo mucho gracias hola buenas favor saber producto productos con los las una unos del que por mas'.split(' '),
);

const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** Palabras con significado, recortadas para que "recibo" y "recibir" coincidan. */
export function terms(text: string) {
  return new Set(plain(text).split(/[^a-z0-9]+/).filter((word) => word.length > 3 && !STOPWORDS.has(word)).map((word) => word.slice(0, 5)));
}

/** Aparecen en preguntas de cualquier tema: por si solas no prueban que se hable de lo mismo. */
const WEAK_TERMS = new Set(['cuant', 'sirve', 'servi', 'neces', 'tengo', 'hacer', 'hago', 'info', 'infor']);
const hasStrong = (set: Iterable<string>) => [...set].some((term) => !WEAK_TERMS.has(term));

/** La pregunta guardada que mejor calza, o null si ninguna calza de verdad. */
export function bestMatch<T extends { question: string }>(items: T[], message: string, ignore: ReadonlySet<string> = new Set()): T | null {
  // `ignore`: el nombre del producto no dice que se pregunta ("cocina" en "Cocina una vez").
  const asked = new Set([...terms(message)].filter((term) => !ignore.has(term)));
  let best: { item: T; shared: number; ratio: number } | null = null;
  for (const item of items) {
    const known = terms(item.question);
    if (known.size === 0) continue;
    const common = [...known].filter((term) => asked.has(term));
    if (!hasStrong(common) && (hasStrong(known) || hasStrong(asked))) continue;
    const shared = common.length;
    const ratio = shared / Math.max(1, Math.min(known.size, asked.size));
    if (shared === 0 || ratio < 0.5) continue;
    if (!best || shared > best.shared || (shared === best.shared && ratio > best.ratio)) best = { item, shared, ratio };
  }
  return best?.item ?? null;
}

const PRICE = /\b(precio|precios|cuanto|valor|vale|costo|cuesta|sale)\b/;
const PRICE_TERMS = terms('precio precios cuanto valor vale costo cuesta sale seria plata');

/** "¿Cuanto cuesta?" sin otro tema. "¿Cuanto cuesta el envio?" no lo es: eso lo responde una pregunta cargada. */
function asksOnlyPrice(message: string, productName: string | null) {
  if (!PRICE.test(plain(message))) return false;
  const name = terms(productName ?? '');
  return [...terms(message)].every((term) => PRICE_TERMS.has(term) || name.has(term));
}

/** Bloque `[TITULO]` de las instrucciones, hasta el siguiente bloque. */
function block(instructions: string, title: string) {
  const start = instructions.lastIndexOf(`\n[${title}]\n`);
  if (start < 0) return '';
  const rest = instructions.slice(start + title.length + 4);
  const end = rest.search(/\n\n\[[A-Z]/);
  return (end < 0 ? rest : rest.slice(0, end)).trim();
}

const pairs = (text: string, first: string, second: string) =>
  [...text.matchAll(new RegExp(`${first}: ([^\\n]+)\\n${second}: ([^\\n]+)`, 'g'))].map((match) => ({ question: match[1], answer: match[2] }));

const usage = { inputTokens: 0, outputTokens: 0 };
const say = (text: string): ModelResponse => ({ text, toolCalls: [], verbatim: true, ...usage });
const call = (name: string, args: Record<string, unknown> = {}): ModelResponse => ({ text: null, toolCalls: [{ id: `rules-${name}`, name, arguments: args }], ...usage });

/** Lo que dice quien llega sin pedir algo puntual. */
const GENERIC_TERMS = terms('buenos dias tardes noches hola informacion interesa interesado anuncio publicacion instagram facebook pagina link precio precios valor comprar venden ofrecen ayuda detalles todos catalogo prueba gratis');

/** Encabezado de la lista de productos: por el se reconoce que el cliente esta eligiendo. */
export const CATALOG_QUESTION = '¿Cuál te interesa? Responde con el número o el nombre:';

export class RulesProvider implements ModelProvider {
  readonly name = 'rules';

  async complete(input: CompleteInput): Promise<ModelResponse> {
    const tools = input.tools.map((tool) => tool.name);
    const handoff = (reason: string): ModelResponse => {
      const tool = ['assign_to_human', 'requestHumanHandoff'].find((name) => tools.includes(name));
      if (tool) return call(tool, { reason });
      // Sin la herramienta, el fallo hace que el runner derive y avise igual.
      throw new ModelProviderError(reason, false, 'RULES_NO_ANSWER');
    };

    const answered = input.messages.at(-1);
    if (answered?.role === 'tool') {
      if (answered.name === 'createWhatsAppHandoff') {
        const handedOff = JSON.parse(answered.content) as { ok: boolean; data?: { whatsappUrl?: string } };
        if (!handedOff.ok || !handedOff.data?.whatsappUrl) return handoff('El cliente quiere comprar y no hay un WhatsApp conectado para cerrar.');
        return say(`¡Excelente! Terminemos tu compra por WhatsApp. Toca el enlace y envía el mensaje que ya viene escrito:\n${handedOff.data.whatsappUrl}`);
      }
      if (answered.name !== 'createCheckoutLink') return handoff('Hace falta que una persona siga esta conversación.');
      const result = JSON.parse(answered.content) as { ok: boolean; data?: { checkoutUrl?: string; displayName?: string; displayPrice?: string; external?: boolean } };
      if (!result.ok || !result.data?.checkoutUrl) return handoff('El cliente quiere comprar y no se pudo crear el enlace de pago.');
      // En la otra web se elige la version (Completo, Premium): el precio ya se dijo y aqui podria no calzar.
      if (result.data.external) return say(`¡Perfecto! Completa tu compra de ${result.data.displayName} en esta página:\n${result.data.checkoutUrl}`);
      return say(`¡Perfecto! Aquí puedes pagar de forma segura:\n${result.data.checkoutUrl}\n\n${result.data.displayName}: ${result.data.displayPrice}`);
    }

    const last = [...input.messages].reverse().find((message) => message.role === 'user')?.content ?? '';
    const text = plain(last);
    const previous = [...input.messages].reverse().find((message) => message.role === 'assistant')?.content ?? '';
    const catalog = block(input.instructions, 'AVAILABLE PRODUCTS').split('\n').filter((line) => /^\d+\. /.test(line));
    const showCatalog = () => say(`${CATALOG_QUESTION}\n\n${catalog.join('\n')}`);
    const facts = block(input.instructions, 'PRODUCT FACTS');
    const productName = facts.match(/^Nombre: (.+)$/m)?.[1] ?? null;
    const prices = facts.split('\n').filter((line) => /^[^\n]+: (US)?\$\s?[\d.,]+$/.test(line));
    const closing = ['createWhatsAppHandoff', 'createCheckoutLink'].find((name) => tools.includes(name));
    const canBuy = Boolean(productName) && Boolean(closing) && /ACTIVE_PRODUCT_ID=/.test(input.instructions);
    const next = closing === 'createWhatsAppHandoff' ? 'cerramos tu compra por WhatsApp' : 'te envío el enlace de pago';
    const invite = canBuy ? `\n\n¿Lo quieres? Responde "sí" y ${next}.` : '';

    // Un adjunto o un "ya pagué" lo revisa una persona: el pago lo confirma el sistema, no el chat.
    if (/^\[.+ recibido, sin texto\]$/.test(last) || /\b(ya pague|pague|transferi|comprobante|reembolso|devolver|reclamo|no (me )?llego|no funciona|no puedo (entrar|abrir|descargar))\b/.test(text)) {
      return handoff('El cliente envió un archivo o habla de un pago, una entrega o un problema.');
    }
    if (/\b(no me interesa|no gracias|no me escrib\w+|no me contact\w+|no quiero)\b/.test(text)) {
      return say('Entendido, no te escribo más por esto. Si cambias de opinión, aquí estoy.');
    }
    if (catalog.length > 1 && /\b(otros? productos?|que mas (tienen|tienes|venden|vendes)|que (productos|cosas) (tienen|tienes|venden|vendes)|que (venden|vendes)|catalogo)\b/.test(text)) return showCatalog();

    const nameTerms = terms(productName ?? '');
    const asked = [...terms(last)];
    const present = () => {
      const what = facts.split('\n').slice(2).find((line) => !prices.includes(line));
      return say([`¡Hola! Te cuento de ${productName}.`, what, prices.join('\n')].filter(Boolean).join('\n\n') + invite);
    };
    // Eligio de la lista, o escribio solo el nombre: se presenta ese producto.
    const onlyName = asked.some((term) => nameTerms.has(term)) && asked.every((term) => nameTerms.has(term) || WEAK_TERMS.has(term)) && !PRICE.test(text);
    if (productName && prices.length && (previous.startsWith(CATALOG_QUESTION) || onlyName)) return present();

    if (canBuy && closing && isClearPurchaseConfirmation(last)) return call(closing);

    const objections = pairs(block(input.instructions, 'OBJECTIONS'), 'Objeción', 'Respuesta sugerida');
    const expensive = /\b(caro|cara|costoso|costosa|no me alcanza|muy alto)\b/;
    const objection = (expensive.test(text) && objections.find((item) => expensive.test(plain(item.question)))) || bestMatch(objections, last, nameTerms);
    if (objection) return say(objection.answer + invite);

    const guarantee = block(input.instructions, 'GUARANTEE');
    if (/\bgarantia\b/.test(text) && guarantee && !guarantee.startsWith('No configurada')) return say(guarantee + invite);

    if (prices.length && asksOnlyPrice(last, productName)) return say(prices.join('\n') + invite);

    const faq = bestMatch(pairs(block(input.instructions, 'FAQ'), 'P', 'R'), last, nameTerms) ?? bestMatch(pairs(input.instructions, 'FAQ global — P', 'R'), last);
    if (faq) return say(faq.answer + invite);

    if (prices.length && PRICE.test(text)) return say(prices.join('\n') + invite);

    const profile = block(input.instructions, 'STRUCTURED BUSINESS PROFILE');
    for (const [pattern, label] of [
      [/\b(horario|atienden|abren|cierran)\b/, 'Horario'],
      [/\b(ubicacion|direccion|donde (estan|quedan))\b/, 'Ubicación'],
      [/\b(medios? de pago|como pago|tarjeta|transferencia)\b/, 'Medios de pago'],
      [/\b(contacto|telefono|correo)\b/, 'Contacto'],
    ] as const) {
      const value = pattern.test(text) && profile.match(new RegExp(`^${label}: (.+)$`, 'm'))?.[1];
      if (value) return say(`${label}: ${value}`);
    }

    // Saludo o interes general: se presenta el producto una sola vez.
    const replies = input.messages.filter((message) => message.role === 'assistant').map((message) => message.content);
    const named = asked.some((term) => nameTerms.has(term));
    const presented = replies.map((reply) => reply.match(/Te cuento de (.+)\.$/m)?.[1]).filter(Boolean).at(-1);
    const switched = named && Boolean(presented) && presented !== productName;
    const introduced = replies.length > 0 && !(named && !replies.some((reply) => reply.includes(`Te cuento de ${productName}.`)));
    const opening = /^(hola|buenas|buenos dias|buen dia|info|informacion|me interesa|quiero (mas )?info)/.test(text) || /\b(mas informacion|me interesa|quiero saber)\b/.test(text);
    if (productName && prices.length && ((opening && !introduced) || switched)) return present();
    // Varios productos y ninguno elegido: se ofrece la lista una vez. Quien pide
    // algo puntual que nadie cargo ("necesito un logo") va con una persona.
    if (!productName && catalog.length > 1 && asked.every((term) => WEAK_TERMS.has(term) || GENERIC_TERMS.has(term)) && !previous.startsWith(CATALOG_QUESTION)) return showCatalog();
    return handoff('El vendedor automático no tiene una respuesta cargada para este mensaje.');
  }
}

/** Usa la IA si responde; si no hay saldo, clave o conexion, sigue el vendedor sin IA. */
export class FallbackProvider implements ModelProvider {
  private active: ModelProvider;
  constructor(primary: ModelProvider, private readonly backup: ModelProvider = new RulesProvider()) { this.active = primary; }
  get name() { return this.active.name; }

  async complete(input: CompleteInput) {
    if (this.active === this.backup) return this.backup.complete(input);
    try {
      return await this.active.complete(input);
    } catch (error) {
      if (!(error instanceof ModelProviderError)) throw error;
      console.warn(`[agents] IA no disponible (${error.code ?? 'sin codigo'}): responde el vendedor sin IA.`);
      this.active = this.backup;
      return this.backup.complete(input);
    }
  }
}

/** AGENT_PROVIDER=RULES apaga la IA de pago aunque exista la clave. */
export function defaultAgentProvider(): ModelProvider {
  if (process.env.AGENT_PROVIDER?.trim().toUpperCase() === 'RULES' || !OpenAIProvider.isConfigured()) return new RulesProvider();
  return new FallbackProvider(new OpenAIProvider());
}
