/**
 * @fileoverview Canonical 2-segment Allegro Lokalnie category presets and alias resolution.
 *
 * Empirical Milestone 0 probes proved that 4-segment breadcrumb paths (e.g.
 * `elektronika/komputery/podzespoly-komputerowe/karty-graficzne-260019`) HTTP 301-redirect
 * back to `/oferty/elektronika`, whereas 2-segment `<parent>/<leaf>-<id>` paths resolve
 * directly to narrow categories (`200 OK`).
 */

import { LokalnieError } from '../http/errors.js';

/**
 * Metadata for a verified Allegro Lokalnie category preset.
 */
export interface CategoryPreset {
  readonly key: string;
  readonly path: string;
  readonly numericId?: string;
  readonly label: string;
}

/**
 * Verified canonical 2-segment tech & electronics category presets (Milestone 0).
 */
export const CATEGORY_PRESETS: readonly CategoryPreset[] = Object.freeze([
  { key: 'electronics', path: 'elektronika', label: 'Elektronika' },
  { key: 'computers', path: 'elektronika/komputery-2', numericId: '2', label: 'Komputery' },
  {
    key: 'pc_parts',
    path: 'komputery/podzespoly-komputerowe-4226',
    numericId: '4226',
    label: 'Podzespoły komputerowe',
  },
  {
    key: 'gpus',
    path: 'podzespoly-komputerowe/karty-graficzne-260019',
    numericId: '260019',
    label: 'Karty graficzne',
  },
  {
    key: 'cpus',
    path: 'podzespoly-komputerowe/procesory-257222',
    numericId: '257222',
    label: 'Procesory CPU',
  },
  {
    key: 'laptops',
    path: 'komputery/laptopy-491',
    numericId: '491',
    label: 'Laptopy',
  },
  {
    key: 'laptop_parts',
    path: 'komputery/czesci-do-laptopow-77801',
    numericId: '77801',
    label: 'Części do laptopów',
  },
  {
    key: 'desktops',
    path: 'komputery/komputery-stacjonarne-486',
    numericId: '486',
    label: 'Komputery stacjonarne',
  },
  {
    key: 'printers',
    path: 'komputery/drukarki-i-skanery-4578',
    numericId: '4578',
    label: 'Drukarki i skanery',
  },
  {
    key: 'phones_accessories',
    path: 'elektronika/telefony-i-akcesoria-4',
    numericId: '4',
    label: 'Telefony i akcesoria',
  },
  {
    key: 'smartphones',
    path: 'telefony-i-akcesoria/smartfony-i-telefony-komorkowe-165',
    numericId: '165',
    label: 'Smartfony i telefony komórkowe',
  },
  {
    key: 'smartwatches',
    path: 'smartwatche-i-akcesoria/smartwatche-257988',
    numericId: '257988',
    label: 'Smartwatche',
  },
  {
    key: 'consoles',
    path: 'elektronika/konsole-i-automaty-122233',
    numericId: '122233',
    label: 'Konsole i automaty',
  },
  {
    key: 'ps5',
    path: 'konsole-i-automaty/sony-playstation-5-ps5-315566',
    numericId: '315566',
    label: 'Sony PlayStation 5 (PS5)',
  },
  {
    key: 'nintendo_switch',
    path: 'konsole-i-automaty/nintendo-switch-256862',
    numericId: '256862',
    label: 'Nintendo Switch',
  },
  {
    key: 'audio',
    path: 'rtv-i-agd/sprzet-audio-dla-domu-11',
    numericId: '11',
    label: 'Sprzęt audio dla domu',
  },
  {
    key: 'headphones',
    path: 'rtv-i-agd/sluchawki-66887',
    numericId: '66887',
    label: 'Słuchawki',
  },
  {
    key: 'photography',
    path: 'elektronika/fotografia-8845',
    numericId: '8845',
    label: 'Fotografia',
  },
  {
    key: 'tv_video',
    path: 'rtv-i-agd/tv-i-video-717',
    numericId: '717',
    label: 'TV i Video',
  },
  {
    key: 'tvs',
    path: 'tv-i-video/telewizory-257732',
    numericId: '257732',
    label: 'Telewizory',
  },
]);

const ALIAS_TO_PATH: Readonly<Record<string, string>> = Object.freeze({
  electronics: 'elektronika',
  elektronika: 'elektronika',
  computers: 'elektronika/komputery-2',
  komputery: 'elektronika/komputery-2',
  '2': 'elektronika/komputery-2',
  pc_parts: 'komputery/podzespoly-komputerowe-4226',
  podzespoly: 'komputery/podzespoly-komputerowe-4226',
  'podzespoly-komputerowe': 'komputery/podzespoly-komputerowe-4226',
  '4226': 'komputery/podzespoly-komputerowe-4226',
  gpu: 'podzespoly-komputerowe/karty-graficzne-260019',
  gpus: 'podzespoly-komputerowe/karty-graficzne-260019',
  karty_graficzne: 'podzespoly-komputerowe/karty-graficzne-260019',
  'karty-graficzne': 'podzespoly-komputerowe/karty-graficzne-260019',
  '260019': 'podzespoly-komputerowe/karty-graficzne-260019',
  cpu: 'podzespoly-komputerowe/procesory-257222',
  cpus: 'podzespoly-komputerowe/procesory-257222',
  procesory: 'podzespoly-komputerowe/procesory-257222',
  '257222': 'podzespoly-komputerowe/procesory-257222',
  laptop: 'komputery/laptopy-491',
  laptops: 'komputery/laptopy-491',
  laptopy: 'komputery/laptopy-491',
  '491': 'komputery/laptopy-491',
  laptop_parts: 'komputery/czesci-do-laptopow-77801',
  '77801': 'komputery/czesci-do-laptopow-77801',
  desktop: 'komputery/komputery-stacjonarne-486',
  desktops: 'komputery/komputery-stacjonarne-486',
  komputery_stacjonarne: 'komputery/komputery-stacjonarne-486',
  'komputery-stacjonarne': 'komputery/komputery-stacjonarne-486',
  '486': 'komputery/komputery-stacjonarne-486',
  printers: 'komputery/drukarki-i-skanery-4578',
  drukarki: 'komputery/drukarki-i-skanery-4578',
  '4578': 'komputery/drukarki-i-skanery-4578',
  phones: 'elektronika/telefony-i-akcesoria-4',
  telefony: 'telefony-i-akcesoria/smartfony-i-telefony-komorkowe-165',
  '4': 'elektronika/telefony-i-akcesoria-4',
  smartphone: 'telefony-i-akcesoria/smartfony-i-telefony-komorkowe-165',
  smartphones: 'telefony-i-akcesoria/smartfony-i-telefony-komorkowe-165',
  smartfony: 'telefony-i-akcesoria/smartfony-i-telefony-komorkowe-165',
  '165': 'telefony-i-akcesoria/smartfony-i-telefony-komorkowe-165',
  smartwatches: 'smartwatche-i-akcesoria/smartwatche-257988',
  smartwatche: 'smartwatche-i-akcesoria/smartwatche-257988',
  '257988': 'smartwatche-i-akcesoria/smartwatche-257988',
  console: 'elektronika/konsole-i-automaty-122233',
  consoles: 'elektronika/konsole-i-automaty-122233',
  konsole: 'elektronika/konsole-i-automaty-122233',
  '122233': 'elektronika/konsole-i-automaty-122233',
  ps5: 'konsole-i-automaty/sony-playstation-5-ps5-315566',
  '315566': 'konsole-i-automaty/sony-playstation-5-ps5-315566',
  nintendo_switch: 'konsole-i-automaty/nintendo-switch-256862',
  switch: 'konsole-i-automaty/nintendo-switch-256862',
  '256862': 'konsole-i-automaty/nintendo-switch-256862',
  audio: 'rtv-i-agd/sprzet-audio-dla-domu-11',
  '11': 'rtv-i-agd/sprzet-audio-dla-domu-11',
  headphones: 'rtv-i-agd/sluchawki-66887',
  sluchawki: 'rtv-i-agd/sluchawki-66887',
  '66887': 'rtv-i-agd/sluchawki-66887',
  photography: 'elektronika/fotografia-8845',
  fotografia: 'elektronika/fotografia-8845',
  '8845': 'elektronika/fotografia-8845',
  tv_video: 'rtv-i-agd/tv-i-video-717',
  '717': 'rtv-i-agd/tv-i-video-717',
  tvs: 'tv-i-video/telewizory-257732',
  telewizory: 'tv-i-video/telewizory-257732',
  '257732': 'tv-i-video/telewizory-257732',
});

/**
 * Resolves an optional category alias, numeric suffix ID, or raw `/oferty/...` path
 * into a canonical Allegro Lokalnie category path segment string (without leading `/oferty/`).
 *
 * @throws {LokalnieError} With code `INVALID_PARAMETERS` if the path contains unsafe characters or unknown bare numeric IDs.
 */
export function resolveCategoryPath(category?: number | string): string | undefined {
  if (category === undefined) {
    return undefined;
  }

  const raw = String(category).trim();
  if (!raw) {
    return undefined;
  }

  if (raw.includes('..') || raw.includes('?') || raw.includes('#') || /[\s\\]/.test(raw)) {
    throw new LokalnieError(
      `Invalid category path "${raw}". Category must be a preset alias, numeric ID, or clean URL slug path.`,
      'INVALID_PARAMETERS'
    );
  }

  const strippedPrefix = raw
    .replace(/^https?:\/\/(?:www\.)?allegrolokalnie\.pl\/oferty\/?/i, '')
    .replace(/^\/?oferty\/?/i, '')
    .replace(/^\/+|\/+$/g, '');

  if (!strippedPrefix) {
    return undefined;
  }

  const lower = strippedPrefix.toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ALIAS_TO_PATH, lower)) {
    return ALIAS_TO_PATH[lower];
  }

  // Pure numeric category ID not in verified presets cannot be guessed into a 2-segment slug safely
  if (/^\d+$/.test(strippedPrefix)) {
    throw new LokalnieError(
      `Unknown numeric category ID "${strippedPrefix}". Use a verified preset alias (e.g. "gpus", "laptops", "260019") or a 2-segment category path (e.g. "komputery/laptopy-491").`,
      'INVALID_PARAMETERS'
    );
  }

  if (!/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/i.test(strippedPrefix)) {
    throw new LokalnieError(
      `Invalid category path "${raw}". Only lowercase alphanumeric slugs and '/' separators are allowed.`,
      'INVALID_PARAMETERS'
    );
  }

  return lower;
}
