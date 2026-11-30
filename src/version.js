// Single source of the package version: package.json. Bumping a release in
// one place keeps the MCP serverInfo, the User-Agent strings and the package
// metadata in sync (they used to be hardcoded copies that drifted apart).

import {createRequire} from 'node:module';

const require = createRequire(import.meta.url);

const {version} = require('../package.json');

const REPO = 'https://github.com/sashok53011/dsw21-mcp';

// User-Agent that identifies us to upstreams (Transitous and gtfs.de reject
// or throttle generic agents).
const defaultUserAgent = `dsw21-mcp/${version} (+${REPO})`;

const userAgent = () => process.env.DB_USER_AGENT || defaultUserAgent;

export {version, userAgent, defaultUserAgent, REPO};
