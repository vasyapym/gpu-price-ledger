import { mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { parseMoney } from '../src/domain/money.js';
import { normalizeMpn } from '../src/domain/identity.js';
import { loadReviewedConfig, resolveReviewedMarketKey, type ReviewedConfig, type ReviewedMarketKey } from '../src/domain/reviewed-config.js';
import {
  MANUAL_OFFERS_VERSION,
  MANUAL_OFFERS_REL_PATH,
  readManualOfferDocument,
  validateManualOfferRecord,
  validateManualOfferDocument,
  type ManualOfferRecord,
} from '../src/public-page/manual-offers.js';

function fail(message: string): never {
  console.error(`manual:offer: ${message}`);
  process.exit(2);
}

function parseArgs(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith('--')) fail(`unexpected argument: ${token}`);
    const name = token.slice(2);
    const value = args[index + 1];
    if (value === undefined || value.startsWith('--')) fail(`missing value for --${name}`);
    out[name] = value;
    index += 1;
  }
  return out;
}

function allowedOptions(options: Record<string, string>, allowed: readonly string[], required: readonly string[]): void {
  for (const name of Object.keys(options)) {
    if (!allowed.includes(name)) fail(`unknown option --${name}`);
  }
  for (const name of required) {
    if (!options[name]) fail(`missing required option --${name}`);
  }
}

function storeSlug(name: string): string {
  const base = name
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (base.length > 0) return base.slice(0, 40);
  return `store-${createHash('sha256').update(name).digest('hex').slice(0, 10)}`;
}

async function writeDocument(filePath: string, doc: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  await writeFile(filePath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

async function loadAllConfigs(root: string): Promise<Record<ReviewedMarketKey, ReviewedConfig>> {
  const [ru, us] = await Promise.all([
    loadReviewedConfig({ marketKey: 'ru-moscow', rootDir: root }),
    loadReviewedConfig({ marketKey: 'us-online', rootDir: root }),
  ]);
  return { 'ru-moscow': ru, 'us-online': us };
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) fail('usage: manual:offer <add|list|remove> [options]');
  const options = parseArgs(rest);
  const root = path.resolve('.');
  const filePath = path.join(root, MANUAL_OFFERS_REL_PATH);

  if (command === 'add') {
    allowedOptions(
      options,
      ['market', 'board', 'store', 'store-key', 'seller', 'price', 'shipping', 'tax', 'url', 'verified-at', 'note'],
      ['market', 'board', 'store', 'price', 'tax', 'url'],
    );
    const marketKey = resolveReviewedMarketKey(options.market);
    const configs = await loadAllConfigs(root);
    const config = configs[marketKey];
    const boardInput = options.board!.trim();
    const board = config.catalog.boards.find(
      (item) =>
        item.slug === boardInput ||
        item.identifiers.some(
          (identifier) =>
            identifier.kind === 'mpn' && normalizeMpn(identifier.value) === normalizeMpn(boardInput),
        ),
    );
    if (!board) {
      fail(
        `unknown board for ${marketKey}: ${boardInput}; expected one of ${config.catalog.boards
          .map((item) => item.slug)
          .join(', ')}`,
      );
    }
    const storeName = options.store!.trim();
    if (!storeName) fail('--store cannot be empty');
    const storeKey = `manual:${options['store-key'] ? storeSlug(options['store-key']) : storeSlug(storeName)}`;
    let priceMinor: string;
    try {
      priceMinor = parseMoney(options.price!, config.currency).minor;
    } catch (error) {
      fail(`invalid --price: ${error instanceof Error ? error.message : 'invalid amount'}`);
    }
    let shippingMinor: string | null = null;
    if (options.shipping !== undefined) {
      try {
        shippingMinor = parseMoney(options.shipping, config.currency, { allowZero: true }).minor;
      } catch (error) {
        fail(`invalid --shipping: ${error instanceof Error ? error.message : 'invalid amount'}`);
      }
    }
    let verifiedAt = new Date().toISOString();
    if (options['verified-at'] !== undefined) {
      const parsed = Date.parse(options['verified-at']);
      if (!Number.isFinite(parsed)) fail('--verified-at must be an ISO timestamp');
      verifiedAt = new Date(parsed).toISOString();
    }
    const existing = await readManualOfferDocument(filePath, configs);
    const id = `${marketKey}:${board.slug}:${storeKey}`;
    const rawRecord: ManualOfferRecord = {
      id,
      market: marketKey,
      boardSlug: board.slug,
      configSlug: board.configSlug,
      storeKey,
      storeName,
      sellerName: options.seller ? options.seller.trim() : null,
      url: options.url!,
      priceMinor,
      currency: config.currency,
      tax: options.tax as ManualOfferRecord['tax'],
      shippingMinor,
      verifiedAt,
      ...(options.note ? { note: options.note } : {}),
    };
    const validated = validateManualOfferRecord(rawRecord, config, existing.offers.length);
    const offers = existing.offers.filter((offer) => offer.id !== id);
    offers.push(validated);
    const doc = validateManualOfferDocument({ version: MANUAL_OFFERS_VERSION, offers }, configs);
    await writeDocument(filePath, doc);
    console.log(
      JSON.stringify(
        {
          status: 'saved',
          file: MANUAL_OFFERS_REL_PATH,
          offer: validated,
          next: 'run `npm run page:sync` with the usual paired database environment to publish the sheet',
        },
        null,
        2,
      ),
    );
    return;
  }

  if (command === 'list') {
    allowedOptions(options, ['market'], []);
    const marketKey = options.market ? resolveReviewedMarketKey(options.market) : null;
    const configs = await loadAllConfigs(root);
    const doc = await readManualOfferDocument(filePath, configs);
    const offers = doc.offers.filter((offer) => marketKey === null || offer.market === marketKey);
    console.log(JSON.stringify({ file: MANUAL_OFFERS_REL_PATH, version: doc.version, offers }, null, 2));
    return;
  }

  if (command === 'remove') {
    allowedOptions(options, ['id', 'market', 'board', 'store-key'], []);
    if (!options.id && !options.market) fail('provide --id or --market with --board/--store-key');
    const marketKey = options.market ? resolveReviewedMarketKey(options.market) : null;
    if (!marketKey) fail('--id removal also needs --market to validate the catalog');
    const configs = await loadAllConfigs(root);
    const doc = await readManualOfferDocument(path.join(root, MANUAL_OFFERS_REL_PATH), configs);
    const before = doc.offers.length;
    const targetStoreKey = options['store-key']
      ? `manual:${storeSlug(options['store-key'])}`
      : undefined;
    const offers = doc.offers.filter((offer) => {
      if (options.id !== undefined) return offer.id !== options.id;
      if (offer.market !== marketKey) return true;
      if (options.board !== undefined && offer.boardSlug !== options.board) return true;
      if (targetStoreKey !== undefined && offer.storeKey !== targetStoreKey) return true;
      return false;
    });
    if (offers.length === before) fail('no matching manual offer');
    await writeDocument(filePath, { version: MANUAL_OFFERS_VERSION, offers });
    console.log(JSON.stringify({ status: 'removed', file: MANUAL_OFFERS_REL_PATH, removed: before - offers.length }, null, 2));
    return;
  }

  fail(`unknown command: ${command}`);
}

await main();
