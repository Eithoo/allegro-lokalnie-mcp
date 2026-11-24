/**
 * @fileoverview Single-sourced server version constant derived from `package.json`.
 */

import packageJson from '../package.json' with { type: 'json' };

/**
 * Current server version matching `package.json`.
 */
export const SERVER_VERSION: string = packageJson.version;
