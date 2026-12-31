const plain = (text: string) => text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim();

/**
 * El cliente confirma que quiere comprar. Lo exige el servidor antes de crear
 * un checkout, lo pida quien lo pida.
 *
 * Se compara sin tildes: en JavaScript `\b` no reconoce la "í" como letra, y un
 * "sí" solo —la confirmacion mas comun— quedaba rechazado.
 */
export function isPurchaseConfirmation(text: string) {
  return /^(si|confirmo|confirmar|(lo |la )?quiero comprar(lo|la)?|comprar(lo|la)?|lo compro|la compro|lo quiero|la quiero)\b/.test(plain(text));
}

/** Igual, pero sin tomar por confirmacion un "si no me gusta, ¿lo devuelvo?". */
export function isClearPurchaseConfirmation(text: string) {
  const value = plain(text);
  if (value.includes('?') || !isPurchaseConfirmation(value)) return false;
  return !/^si\b/.test(value) || /^si[\s,.!]*((por favor|porfa|dale|gracias|claro|ok|confirmo|quiero|lo quiero|la quiero|lo compro|la compro|quiero comprar(lo|la)?|comprar(lo|la)?|envia(lo|melo)?|manda(lo|melo)?|el (link|enlace))[\s,.!]*)*$/.test(value);
}
