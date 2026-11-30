// Offline unit tests for the GTFS-RT helpers: CSV parsing and station
// resolution (parent + platform child id sets). No network needed.

import assert from 'node:assert/strict';
import {parseCsvLine, forEachCsvRow} from '../src/gtfs/csv.js';
import {resolveGtfsStop, byImportance} from '../src/tools/gtfs-rt.js';
import {haversine, nearestStops} from '../src/nearby.js';
import {TtlCache} from '../src/cache.js';
import {withRetries} from '../src/gtfs/zip.js';

// --- parseCsvLine -----------------------------------------------------------
assert.deepEqual(parseCsvLine('a,b,c'), ['a', 'b', 'c']);
assert.deepEqual(parseCsvLine('"a,b",c'), ['a,b', 'c']);
assert.deepEqual(parseCsvLine('"say ""hi""",x'), ['say "hi"', 'x']);
assert.deepEqual(parseCsvLine(',,z'), ['', '', 'z']);
console.log('parseCsvLine ✓');

// --- forEachCsvRow ----------------------------------------------------------
const rows = [];
forEachCsvRow('h1,h2\n1,2\n"x,y",4\n', (header, row) => {
	if (header === null) rows.push(['HDR', ...row]);
	else rows.push(row);
});
assert.deepEqual(rows, [
	['HDR', 'h1', 'h2'],
	['1', '2'],
	['x,y', '4'],
]);
console.log('forEachCsvRow ✓');

// --- resolveGtfsStop (parent + platforms) -----------------------------------
// Mimic the real structure: one parent station with platform children.
const index = {
	stops: new Map([
		['199571', {name: 'Dortmund Hbf', parent: null}],
		['221203', {name: 'Dortmund Hbf', parent: '199571'}],
		['547755', {name: 'Dortmund Hbf', parent: '199571'}],
		['343902', {name: 'Dortmund Reinoldikirche', parent: null}],
		['582478', {name: 'Dortmund Reinoldikirche', parent: '343902'}],
	]),
	idsByName: new Map([
		['dortmund hbf', ['199571', '221203', '547755']],
		['dortmund reinoldikirche', ['343902', '582478']],
	]),
	childIds: new Map([
		['199571', ['221203', '547755']],
		['343902', ['582478']],
	]),
};

const byName = resolveGtfsStop(index, 'Dortmund Hbf');
assert.equal(byName.primaryId, '199571');
assert.equal(byName.name, 'Dortmund Hbf');
// Must include the parent AND both platform children.
assert.equal(byName.stopIds.size, 3);
assert.ok(byName.stopIds.has('199571') && byName.stopIds.has('221203') && byName.stopIds.has('547755'));
console.log('resolveGtfsStop by name → parent+platforms ✓');

// Numeric id passthrough: a parent id expands to its children too.
const byId = resolveGtfsStop(index, '199571');
assert.equal(byId.primaryId, '199571');
assert.equal(byId.stopIds.size, 3);
assert.ok(byId.stopIds.has('221203'));

// A platform id passthrough stays itself (no phantom siblings).
const byPlatform = resolveGtfsStop(index, '582478');
assert.equal(byPlatform.primaryId, '582478');
assert.ok(byPlatform.stopIds.has('582478'));
console.log('resolveGtfsStop by id (parent expands, platform stays) ✓');

// Case-insensitive + substring fallback.
assert.ok(resolveGtfsStop(index, 'reinoldikirche'));
assert.equal(resolveGtfsStop(index, 'Nonexistent Stop'), null);
console.log('resolveGtfsStop fuzzy + miss ✓');

// --- haversine --------------------------------------------------------------
// Dortmund Hbf (51.5171, 7.4609) -> Reinoldikirche (~800 m north-east).
const d = haversine(51.5171, 7.4609, 51.5233, 7.4653);
assert.ok(d > 700 && d < 950, `unexpected distance ${d}`);
// Same point -> 0.
assert.equal(haversine(51.5, 7.5, 51.5, 7.5), 0);
console.log('haversine ✓');

// --- nearestStops -----------------------------------------------------------
// Parent station + two platform children nearby + one far-away station.
const stopsIndex = new Map([
	['100', {name: 'Testplatz Hbf', parent: null, lat: 51.5171, lon: 7.4609}],
	['101', {name: 'Testplatz Hbf', parent: '100', lat: 51.5172, lon: 7.4610}],
	['102', {name: 'Testplatz Hbf', parent: '100', lat: 51.5170, lon: 7.4608}],
	['200', {name: 'Weitweg', parent: null, lat: 51.6000, lon: 7.6000}], // ~15 km
	// Stop without coordinates must be skipped, not crash.
	['300', {name: 'Ohne Koordinaten', parent: null}],
]);

const near = nearestStops(stopsIndex, 51.5171, 7.4609, {radius: 800, limit: 5});
assert.equal(near.length, 1, 'platform children must dedupe to one station');
assert.equal(near[0].stopId, '100');
assert.equal(near[0].name, 'Testplatz Hbf');
assert.ok(near[0].distance <= 30, `distance ${near[0].distance}`);

// Wide radius picks up the far station too, sorted by distance.
const wide = nearestStops(stopsIndex, 51.5171, 7.4609, {radius: 20000, limit: 5});
assert.equal(wide.length, 2);
assert.equal(wide[0].stopId, '100');
assert.equal(wide[1].stopId, '200');
assert.ok(wide[1].distance > 10000);

// limit works.
assert.equal(nearestStops(stopsIndex, 51.5171, 7.4609, {radius: 20000, limit: 1}).length, 1);
console.log('nearestStops ✓');

// --- byImportance (cancellations first, then biggest delay) ------------------
const delayRows = [
	{delayMin: 2, cancelled: undefined},
	{delayMin: null, cancelled: true},
	{delayMin: 10, cancelled: undefined},
	{delayMin: null, cancelled: undefined},
	{delayMin: 0, cancelled: undefined},
];
const sorted = [...delayRows].sort(byImportance);
assert.equal(sorted[0].cancelled, true, 'cancellations must sort first');
assert.deepEqual(sorted.slice(1).map(r => r.delayMin), [10, 2, 0, null], 'then delay desc, unknown delay last');
console.log('byImportance ✓');

// --- TtlCache ----------------------------------------------------------------
const cache = new TtlCache();
// Concurrent misses on the same key collapse into ONE upstream call.
let upstreamCalls = 0;
const slowUpstream = async () => {
	upstreamCalls++;
	await new Promise((resolve) => setTimeout(resolve, 50));
	return 'value';
};
const [a, b, c] = await Promise.all([
	cache.wrap('same-key', 1000, slowUpstream),
	cache.wrap('same-key', 1000, slowUpstream),
	cache.wrap('same-key', 1000, slowUpstream),
]);
assert.deepEqual([a, b, c], ['value', 'value', 'value']);
assert.equal(upstreamCalls, 1, `expected 1 upstream call, got ${upstreamCalls}`);
console.log('TtlCache concurrent dedup ✓');

// Expired entries are dropped; failures are not cached.
cache.set('short-lived', 1, 20);
assert.equal(cache.get('short-lived'), 1);
await new Promise((resolve) => setTimeout(resolve, 40));
assert.equal(cache.get('short-lived'), undefined, 'expired entry must be dropped');
let failed = 0;
const boom = async () => { failed++; throw new Error('upstream down'); };
await assert.rejects(() => cache.wrap('failing', 1000, boom), /upstream down/);
await assert.rejects(() => cache.wrap('failing', 1000, boom), /upstream down/);
assert.equal(failed, 2, 'failed calls must not be memoized');
console.log('TtlCache TTL + failure passthrough ✓');

// --- withRetries (anti-bot 403 handling) -------------------------------------
// Succeeds on the third attempt: transient failures must be retried.
let attempts = 0;
const flaky = async () => {
	attempts++;
	if (attempts < 3) {
		const err = new Error('range fetch failed: HTTP 403');
		throw err;
	}
	return 'ok';
};
assert.equal(await withRetries(flaky), 'ok');
assert.equal(attempts, 3);
console.log('withRetries retries transient errors ✓');

// A non-retryable error must abort immediately instead of burning the budget.
let hardAttempts = 0;
const hardFail = async () => {
	hardAttempts++;
	const err = new Error('bad request');
	err.nonRetryable = true;
	throw err;
};
await assert.rejects(() => withRetries(hardFail), /bad request/);
assert.equal(hardAttempts, 1, 'non-retryable errors must not be retried');
console.log('withRetries honours nonRetryable ✓');

console.log('\nall GTFS-RT unit tests passed ✓');
