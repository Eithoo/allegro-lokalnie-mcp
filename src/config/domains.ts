/**
 * @fileoverview Supported Allegro Lokalnie domain configuration and normalization helpers.
 */

import { LokalnieError } from '../http/errors.js';

/**
 * Supported Allegro Lokalnie marketplace domains.
 */
export const SUPPORTED_DOMAINS = ['allegrolokalnie.pl'] as const;

/**
 * Union type of supported Allegro Lokalnie domains.
 */
export type LokalnieDomain = (typeof SUPPORTED_DOMAINS)[number];

/**
 * Default Allegro Lokalnie domain.
 */
export const DEFAULT_DOMAIN: LokalnieDomain = 'allegrolokalnie.pl';

/**
 * Verified number of listing cards returned per SSR `/oferty` page (Milestone 0).
 */
export const DEFAULT_PAGE_SIZE = 60;

/**
 * Metadata and regional transport defaults for a supported Allegro Lokalnie domain.
 */
export interface LokalnieDomainConfig {
  readonly domain: LokalnieDomain;
  readonly baseUrl: string;
  readonly currency: string;
  readonly locale: string;
  readonly countryName: string;
  readonly acceptLanguage: string;
}

const DOMAIN_CONFIGS: Readonly<Record<LokalnieDomain, LokalnieDomainConfig>> = Object.freeze({
  'allegrolokalnie.pl': Object.freeze({
    domain: 'allegrolokalnie.pl',
    baseUrl: 'https://allegrolokalnie.pl',
    currency: 'PLN',
    locale: 'pl-PL',
    countryName: 'Poland',
    acceptLanguage: 'pl-PL,pl;q=0.9,en-US;q=0.8,en;q=0.7',
  }),
});

const DOMAIN_ALIASES: Readonly<Record<string, LokalnieDomain>> = Object.freeze({
  'allegrolokalnie.pl': 'allegrolokalnie.pl',
  'www.allegrolokalnie.pl': 'allegrolokalnie.pl',
  lokalnie: 'allegrolokalnie.pl',
  allegro_lokalnie: 'allegrolokalnie.pl',
  pl: 'allegrolokalnie.pl',
  poland: 'allegrolokalnie.pl',
  polska: 'allegrolokalnie.pl',
});

/**
 * Type guard checking whether a string is a supported `LokalnieDomain`.
 */
export function isSupportedDomain(value: string): value is LokalnieDomain {
  return (SUPPORTED_DOMAINS as readonly string[]).includes(value.trim().toLowerCase());
}

/**
 * Retrieves configuration for a supported `LokalnieDomain`.
 *
 * @throws {LokalnieError} With code `INVALID_PARAMETERS` if the domain is unsupported.
 */
export function getDomainConfig(domain: LokalnieDomain): LokalnieDomainConfig {
  const config = DOMAIN_CONFIGS[domain];
  if (!config) {
    throw new LokalnieError(
      `Unsupported Allegro Lokalnie domain "${String(domain)}". Supported domains: ${SUPPORTED_DOMAINS.join(', ')}`,
      'INVALID_PARAMETERS'
    );
  }
  return config;
}

/**
 * Resolves a domain name, alias (`'PL'`, `'Poland'`, `'lokalnie'`), or `undefined`
 * to a canonical `LokalnieDomain`.
 *
 * @throws {LokalnieError} With code `INVALID_PARAMETERS` if the input does not resolve to a supported domain.
 */
export function resolveSingleDomain(rawDomain?: string): LokalnieDomain {
  if (rawDomain === undefined || rawDomain.trim() === '') {
    return DEFAULT_DOMAIN;
  }
  const normalized = rawDomain.trim().toLowerCase();
  const mapped = DOMAIN_ALIASES[normalized];
  if (!mapped) {
    throw new LokalnieError(
      `Unsupported Allegro Lokalnie domain "${rawDomain}". Supported domains: ${SUPPORTED_DOMAINS.join(', ')}`,
      'INVALID_PARAMETERS'
    );
  }
  return mapped;
}
