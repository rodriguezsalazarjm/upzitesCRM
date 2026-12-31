import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildProductSalesContext } from '../product-sales-brain/context';
import { buildInstructions } from './guardrails';
import { ModelProviderError, ScriptedProvider, type ModelMessage, type ModelProvider } from './provider';
import { isClearPurchaseConfirmation, isPurchaseConfirmation } from './purchase-intent';
import { FallbackProvider, RulesProvider } from './rules-provider';

const instructions = buildInstructions({
  agentInstructions: 'Vende con calma.',
  workspaceName: 'Lab',
  contactName: 'Ana',
  workspaceKnowledge: '[STRUCTURED BUSINESS PROFILE]\nHorario: lunes 09:00–18:00\nFAQ global — P: ¿Emiten boleta?\nR: Sí, boleta electrónica.',
  productKnowledge: buildProductSalesContext({
    product: { id: 'p1', name: '5 minutos con Dios', description: 'Guía de oración de 30 días.', currency: 'CLP', status: 'ACTIVE', variants: [{ name: 'Principal', priceMinor: 9990, isActive: true, isDefault: true }] },
    brain: {
      id: 'b1', productId: 'p1', updatedAt: new Date(0), productWhat: null, idealFor: null, problems: null, benefits: null, differentiators: null, targetAudience: null, buyerPersona: null,
      faqs: [{ question: '¿Cómo recibo el producto?', answer: 'Te llega por correo al pagar.' }, { question: '¿Necesito descargar una aplicación?', answer: 'No, se abre en el navegador.' }],
      objections: [{ objection: 'Está muy caro', response: 'Es un pago único, sin suscripción.' }],
      socialProof: null, guarantee: '10 días de garantía.', policies: null, salesTone: null, prohibitedClaims: null, askWhen: null, offerWhen: null, checkoutWhen: null, insistWhen: null, stopWhen: null, handoffWhen: null, specialInstructions: null,
    },
  }),
});
const tools = ['createCheckoutLink', 'assign_to_human'].map((name) => ({ name, description: '', parameters: {} }));
const ask = (content: string, extra: ModelMessage[] = [], only = tools) => new RulesProvider().complete({ model: 'x', instructions, tools: only, messages: [...extra, { role: 'user', content }] });

test('responde con lo que cargó el negocio, no con la primera pregunta frecuente', async () => {
  assert.match((await ask('¿cómo lo recibo?')).text!, /^Te llega por correo/);
  assert.match((await ask('hay que descargar algo?')).text!, /^No, se abre/);
  assert.match((await ask('cuánto cuesta?')).text!, /5 minutos con Dios: \$9\.990/);
  assert.match((await ask('lo encuentro caro')).text!, /^Es un pago único/);
  assert.match((await ask('tiene garantía?')).text!, /^10 días/);
  assert.match((await ask('emiten boleta')).text!, /^Sí, boleta/);
  assert.match((await ask('en qué horario atienden')).text!, /^Horario: lunes/);
});

test('una palabra de relleno no basta para responder otra cosa', async () => {
  const faqs = [
    { question: '¿Cuánto demora la tarde de cocina?', answer: 'Depende de los platos.' },
    { question: 'No sé orar. ¿Me sirve?', answer: 'Sí, está pensado para eso.' },
    { question: '¿Cuánto cuesta el envío?', answer: 'No hay envío: es digital.' },
    { question: '¿Qué necesito?', answer: 'Solo tu teléfono.' },
  ];
  const custom = instructions.replace(/\[FAQ\]\n[\s\S]*?(?=\n\n\[)/, `[FAQ]\n${faqs.map((faq) => `P: ${faq.question}\nR: ${faq.answer}`).join('\n')}`);
  assert.notEqual(custom, instructions);
  const say = (content: string) => new RulesProvider().complete({ model: 'x', instructions: custom, tools, messages: [{ role: 'user', content }] });
  for (const text of ['cuánto cuesta?', '¿qué precio tiene?', 'cuánto cuesta 5 minutos con Dios']) assert.match((await say(text)).text!, /\$9\.990/, text);
  assert.match((await say('cuánto cuesta el envío?')).text!, /^No hay envío/);
  assert.match((await say('qué necesito?')).text!, /^Solo tu teléfono/);
  for (const text of ['sirve para bajar de peso?', 'necesito pesas?']) assert.equal((await say(text)).toolCalls[0]?.name, 'assign_to_human', text);
});

test('sin producto elegido: ofrece la lista, salvo que pidan algo puntual', async () => {
  const custom = '\n[AVAILABLE PRODUCTS]\n1. Guía — $9.990\n2. Juego — $12.990\n\n[FIN]\n';
  const say = (content: string) => new RulesProvider().complete({ model: 'x', instructions: custom, tools, messages: [{ role: 'user', content }] });
  for (const text of ['hola', 'Hola, buenas tardes', 'quiero más información', '¿qué precio tiene?', 'vi su anuncio', 'info']) assert.match((await say(text)).text ?? '', /1\. Guía[\s\S]+2\. Juego/, text);
  for (const text of ['Hola, necesito un logo para mi empresa', '¿hacen tiendas online?', 'quiero una página web para mi negocio']) assert.equal((await say(text)).toolCalls[0]?.name, 'assign_to_human', text);
});

test('saluda una vez presentando el producto', async () => {
  assert.match((await ask('Hola, me interesa')).text!, /Guía de oración de 30 días\.[\s\S]+\$9\.990[\s\S]+enlace de pago/);
  assert.equal((await ask('hola', [{ role: 'assistant', content: 'x' }])).toolCalls[0].name, 'assign_to_human');
});

test('un "sí" crea el enlace de pago y lo envía', async () => {
  for (const text of ['sí', 'Sí, por favor', 'si', 'lo quiero', 'Quiero comprarlo']) assert.equal((await ask(text)).toolCalls[0]?.name, 'createCheckoutLink', text);
  const sent = await new RulesProvider().complete({ model: 'x', instructions, tools, messages: [{ role: 'user', content: 'sí' }, { role: 'tool', toolCallId: '1', name: 'createCheckoutLink', content: JSON.stringify({ ok: true, data: { checkoutUrl: 'https://x.test/c/1', displayName: 'G', displayPrice: '$9.990' } }) }] });
  assert.match(sent.text!, /https:\/\/x\.test\/c\/1/);
});

test('lo que no sabe, los pagos y los problemas van a una persona', async () => {
  for (const text of ['¿sirve para un grupo de catequesis?', 'ya pagué', '[Imagen recibido, sin texto]', 'no me llegó']) assert.equal((await ask(text)).toolCalls[0]?.name, 'assign_to_human', text);
  await assert.rejects(ask('¿sirve para catequesis?', [], []), ModelProviderError);
});

test('confirmar una compra: acepta tildes y no se confunde con un condicional', () => {
  for (const text of ['sí', 'Sí, quiero', 'SI', 'confirmo', 'comprar']) assert.ok(isPurchaseConfirmation(text) && isClearPurchaseConfirmation(text), text);
  for (const text of ['si no me gusta, lo devuelvo', '¿si compro hoy llega?', 'siempre', 'no']) assert.ok(!isClearPurchaseConfirmation(text), text);
  assert.ok(!isPurchaseConfirmation('siempre') && !isPurchaseConfirmation('no'));
});

test('sin saldo en la IA sigue el vendedor sin IA', async () => {
  let calls = 0;
  const broke: ModelProvider = { name: 'openai', complete: async () => { calls += 1; throw new ModelProviderError('sin saldo', true, 'insufficient_quota'); } };
  const provider = new FallbackProvider(broke);
  const input = { model: 'x', instructions, tools, messages: [{ role: 'user' as const, content: 'precio?' }] };
  assert.match((await provider.complete(input)).text!, /\$9\.990/);
  await provider.complete(input);
  assert.equal(calls, 1);
  assert.equal(provider.name, 'rules');
  assert.equal(new FallbackProvider(new ScriptedProvider([])).name !== 'rules', true);
});
