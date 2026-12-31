/**
 * Probar al agente crea numeros internos (`wabaId` "simulador") para tener una
 * conversacion de laboratorio. No son numeros del cliente: no se listan, no
 * ocupan cupo y no cuentan como su WhatsApp en la puesta en marcha.
 */
export const REAL_CHANNEL = { wabaId: { not: 'simulador' } } as const;
