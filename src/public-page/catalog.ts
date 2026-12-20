/** Editorial labels for this sheet, not an acquisition manifest. */
export const market = { key: 'ru-moscow', name: 'Москва', tz: 'Europe/Moscow' } as const;

export const stores = [
  { key: 'citilink', name: 'Ситилинк' },
  { key: 'regard', name: 'Регард' },
] as const;

export const boards = [
  {
    configSlug: 'rtx-3060-12gb-gddr6-desktop',
    boardSlug: 'palit-rtx3060-infinity-2-oc-12gb',
    model: 'GeForce RTX 3060',
    memory: '12 ГБ · GDDR6',
    version: 'Palit Infinity 2 OC',
  },
  {
    configSlug: 'rtx-5060-ti-16gb-gddr7-desktop',
    boardSlug: 'asus-dual-rtx5060ti-o16g',
    model: 'GeForce RTX 5060 Ti',
    memory: '16 ГБ · GDDR7',
    version: 'ASUS Dual OC',
  },
  {
    configSlug: 'rtx-5070-ti-16gb-gddr7-desktop',
    boardSlug: 'gigabyte-rtx5070ti-gaming-oc-16gb',
    model: 'GeForce RTX 5070 Ti',
    memory: '16 ГБ · GDDR7',
    version: 'Gigabyte Gaming OC',
  },
] as const;

export type Board = (typeof boards)[number];
export type Store = (typeof stores)[number];
export type BoardScope = Pick<Board, 'configSlug' | 'boardSlug'>;
