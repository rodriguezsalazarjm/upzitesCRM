import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeExternalCheckoutUrl, readExternalCheckoutUrl } from './external-checkout';
import { productInputSchema } from './product-studio/rules';

test('solo acepta enlaces https publicos', () => {
  assert.equal(normalizeExternalCheckoutUrl(' https://tienda.example.com/p?x=1 '), 'https://tienda.example.com/p?x=1');
  for (const bad of ['http://tienda.example.com', 'javascript:alert(1)', 'https://user:pass@example.com', 'https://localhost/x', 'https://127.0.0.1/x', 'https://[::1]/x', 'https://caja.local', 'https://example.com:8443', 'tienda.example.com', '', null]) {
    assert.equal(normalizeExternalCheckoutUrl(bad), null, String(bad));
  }
});

test('metadata manipulada no se usa', () => {
  assert.equal(readExternalCheckoutUrl({ externalCheckoutUrl: 'javascript:alert(1)' }), null);
  assert.equal(readExternalCheckoutUrl(null), null);
  assert.equal(readExternalCheckoutUrl({ externalCheckoutUrl: 'https://example.com/a' }), 'https://example.com/a');
});

test('el editor distingue vacio (quitar) de ausente (no tocar)', () => {
  const base = { name: 'P', type: 'DIGITAL', currency: 'CLP', basePrice: 1000, variants: [] };
  assert.equal(productInputSchema.parse(base).externalCheckoutUrl, undefined);
  assert.equal(productInputSchema.parse({ ...base, externalCheckoutUrl: ' ' }).externalCheckoutUrl, null);
  assert.equal(productInputSchema.safeParse({ ...base, externalCheckoutUrl: 'http://x.com' }).success, false);
});
