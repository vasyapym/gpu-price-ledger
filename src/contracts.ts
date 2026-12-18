import { z } from 'zod';

const isoDateTime = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), { message: 'invalid ISO datetime' });

export const conditionSchema = z.enum(['new', 'used', 'refurbished', 'unknown']);
export const termsSchema = z.enum(['regular', 'member', 'coupon', 'credit', 'unknown']);
export const stockSchema = z.enum(['in_stock', 'out', 'preorder', 'unknown']);
export const taxSchema = z.enum(['included', 'excluded', 'unknown']);

export const catalogFixtureSchema = z.object({
  version: z.string().min(1),
  families: z.array(
    z.object({
      slug: z.string().min(1),
      vendor: z.string().min(1),
      model: z.string().min(1),
    }),
  ),
  configs: z.array(
    z.object({
      slug: z.string().min(1),
      familySlug: z.string().min(1),
      vramMiB: z.number().int().positive(),
      memoryType: z.string().min(1),
      form: z.enum(['desktop', 'mobile']),
    }),
  ),
  boards: z.array(
    z.object({
      slug: z.string().min(1),
      configSlug: z.string().min(1),
      brand: z.string().min(1),
      variant: z.string().min(1),
      revision: z.string(),
      identifiers: z.array(
        z.object({
          kind: z.enum(['mpn', 'gtin', 'sku']),
          namespace: z.string().min(1),
          value: z.string().min(1),
        }),
      ),
    }),
  ),
});

export type CatalogFixture = z.infer<typeof catalogFixtureSchema>;

const offerSchema = z.object({
  itemKey: z.string().min(1),
  listingKey: z.string().min(1),
  sellerKey: z.string().min(1),
  sellerName: z.string().min(1),
  url: z.string().url(),
  title: z.string().min(1),
  brand: z.string().min(1),
  mpn: z.string().min(1),
  condition: conditionSchema,
  terms: termsSchema,
  stock: stockSchema,
  price: z.string().min(1),
  currency: z.string().regex(/^[A-Z]{3}$/),
  tax: taxSchema,
  shipping: z.string().min(1).nullable(),
  locator: z.string().min(1),
});

export const syntheticFeedSchema = z.object({
  synthetic: z.literal(true),
  capturedAt: isoDateTime,
  verifiedAt: isoDateTime,
  scheduledFor: isoDateTime,
  adapterBuild: z.string().min(1),
  rulesVersion: z.string().min(1),
  catalogVersion: z.string().min(1),
  source: z.object({
    key: z.string().min(1),
    storeName: z.string().min(1),
    homepage: z.string().url(),
    enabled: z.boolean(),
    policyVersion: z.number().int().positive(),
    rights: z.string().min(1),
    trustClass: z.enum(['A', 'B', 'C']),
  }),
  market: z.object({
    key: z.string().min(1),
    country: z.string().regex(/^[A-Z]{2}$/),
    region: z.string().min(1).nullable(),
    displayName: z.string().min(1),
    tz: z.string().min(1),
  }),
  scope: z.object({
    locale: z.string().min(1),
    channel: z.string().min(1),
    assortment: z.string().min(1),
    boundaryVersion: z.number().int().positive(),
  }),
  offers: z.array(offerSchema).min(1),
});

export type SyntheticFeed = z.infer<typeof syntheticFeedSchema>;

const watchlistItemSchema = z.object({
  mpn: z.string().min(1),
  productId: z.string().min(1),
  url: z.string().url(),
});

const watchlistSourceSchema = z.object({
  sourceKey: z.string().min(1),
  storeName: z.string().min(1),
  homepage: z.string().url(),
  enabled: z.boolean(),
  policyVersion: z.number().int().positive(),
  rights: z.string().min(1),
  trustClass: z.enum(['A', 'B', 'C']),
  locale: z.string().min(1),
  channel: z.string().min(1),
  assortment: z.string().min(1),
  boundaryVersion: z.number().int().positive(),
  region: z.string().min(1).nullable(),
  requestHeaders: z.record(z.string(), z.string()).optional(),
  items: z.array(watchlistItemSchema).min(1),
});

export const watchlistSchema = z.object({
  version: z.string().min(1),
  market: z.object({
    key: z.string().min(1),
    country: z.string().regex(/^[A-Z]{2}$/),
    region: z.string().min(1).nullable(),
    displayName: z.string().min(1),
    tz: z.string().min(1),
  }),
  sources: z.record(z.string(), watchlistSourceSchema),
});

export type WatchlistFixture = z.infer<typeof watchlistSchema>;
export type WatchlistSourceFixture = z.infer<typeof watchlistSourceSchema>;
