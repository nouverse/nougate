/**
 * Grok's models are priced at xAI's own published rates, not at the family's older catch-all.
 *
 * The rates are xAI's models page as read on 2026-11-27 (docs.x.ai/docs/models). Grok Build's model is priced as Grok
 * 4.5, whose alias it is there; a model the page does not list keeps the family's rate it had before.
 */

import { describe, expect, test } from 'bun:test';
import { lookupPriceBook } from '@/core/metrics/price-book';

describe("Grok's prices", () => {
  test("are xAI's published rates for the models its page lists", () => {
    for (const model of ['grok-4.7', 'grok-4.7-latest', 'grok-4.6', 'grok-4.5', 'grok-build']) {
      expect({ model, price: lookupPriceBook(model) }).toEqual({ model, price: { input: 2, output: 6 } });
    }
    for (const model of ['grok-4.3', 'grok-4.20-reasoning']) {
      expect({ model, price: lookupPriceBook(model) }).toEqual({ model, price: { input: 1.25, output: 2.5 } });
    }
  });

  test('an older Grok the page no longer lists keeps the rate it had', () => {
    expect(lookupPriceBook('grok-3')).toEqual({ input: 3, output: 15 });
  });
});
