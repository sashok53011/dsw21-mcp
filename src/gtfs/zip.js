// Read individual entries out of a remote ZIP over HTTP Range requests,
// without downloading the whole archive.
//
// This is what lets us pull only agency.txt + routes.txt + trips.txt +
// stops.txt (~18 MB) out of the 236 MB gtfs.de "local transit" archive, and
// skip the 229 MB stop_times.txt we do not need (realtime delays already come
// from the GTFS-RT feed).
//
// Strategy: fetch the End Of Central Directory (EOCD) record from the tail,
// then the central directory, locate the wanted entries' local-header offsets,
// and Range-fetch + raw-inflate each entry's compressed payload.

import {inflateRawSync} from 'node:zlib';
import {userAgent} from '../version.js';

const EOCD_SIG = 0x06054b50;
const CEN_SIG = 0x02014b50;
const LOC_SIG = 0x04034b50;

// download.gtfs.de sits behind an anti-bot that answers 403 for a growing
// share of requests the faster they follow each other (measured: ~40% of
// HEADs, almost all Range requests inside one burst). One 403 used to kill
// the whole index build, which is why the GTFS tools intermittently answered
// "Could not build/load the static GTFS index" once a day (index TTL 24 h)
// or after every restart. Retry with jittered backoff instead.
const FETCH_RETRIES = 5;
const RETRY_DELAYS_MS = [250, 750, 1500, 3000];

const UA = userAgent();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const retryable = (status) => status === 403 || status === 429 || status >= 500;

// Runs `fn` up to FETCH_RETRIES times with jittered exponential backoff.
// `fn` should throw (or resolve to a falsy retryable marker) on failure.
const withRetries = async (fn) => {
	let lastErr;
	for (let attempt = 0; attempt < FETCH_RETRIES; attempt++) {
		if (attempt > 0) {
			// Full jitter: spreads retries over the backoff window so parallel
			// or repeated builds do not re-trigger the anti-bot at once.
			const base = RETRY_DELAYS_MS[Math.min(attempt - 1, RETRY_DELAYS_MS.length - 1)];
			await sleep(Math.round(base / 2 + Math.random() * base));
		}
		try {
			return await fn();
		} catch (err) {
			lastErr = err;
			if (err && err.nonRetryable) throw err;
		}
	}
	throw lastErr;
};

const rangeFetch = async (url, start, end) => withRetries(async () => {
	let res;
	try {
		res = await fetch(url, {
			headers: {Range: `bytes=${start}-${end}`, 'user-agent': UA},
			signal: AbortSignal.timeout(120_000),
		});
	} catch (err) {
		throw err; // network error / timeout — worth retrying
	}
	if (res.status === 206 || res.status === 200) {
		return Buffer.from(await res.arrayBuffer());
	}
	// Read the body so the connection can be reused, then retry if 403/429/5xx.
	await res.arrayBuffer().catch(() => {});
	const err = new Error(`range fetch failed: HTTP ${res.status} for ${url} [${start}-${end}]`);
	if (!retryable(res.status)) err.nonRetryable = true;
	throw err;
});

// List {name, compressedSize, uncompressedSize, localHeaderOffset} for every
// entry in the archive.
const listZipEntries = async (url, contentLength) => {
	// EOCD is at most 22 bytes + a comment (<=64KB). Read a generous tail.
	const tailSize = Math.min(contentLength, 66_000);
	const tailStart = contentLength - tailSize;
	const tail = await rangeFetch(url, tailStart, contentLength - 1);

	let eocd = -1;
	for (let i = tail.length - 22; i >= 0; i--) {
		if (tail.readUInt32LE(i) === EOCD_SIG) { eocd = i; break; }
	}
	if (eocd === -1) throw new Error('ZIP EOCD record not found (unsupported archive)');

	const count = tail.readUInt16LE(eocd + 10);
	const cdSize = tail.readUInt32LE(eocd + 12);
	const cdOffset = tail.readUInt32LE(eocd + 16);

	const cd = await rangeFetch(url, cdOffset, cdOffset + cdSize - 1);
	const entries = [];
	let p = 0;
	while (p + 46 <= cd.length && cd.readUInt32LE(p) === CEN_SIG) {
		const compressedSize = cd.readUInt32LE(p + 20);
		const uncompressedSize = cd.readUInt32LE(p + 24);
		const fnLen = cd.readUInt16LE(p + 28);
		const exLen = cd.readUInt16LE(p + 30);
		const cmLen = cd.readUInt16LE(p + 32);
		const localHeaderOffset = cd.readUInt32LE(p + 42);
		const name = cd.toString('utf8', p + 46, p + 46 + fnLen);
		entries.push({name, compressedSize, uncompressedSize, localHeaderOffset});
		p += 46 + fnLen + exLen + cmLen;
	}
	return entries;
};

// Download + inflate a single entry's text content.
const readZipEntryText = async (url, entry) => {
	// Local header: 30 fixed bytes, then filename + extra.
	const head = await rangeFetch(url, entry.localHeaderOffset, entry.localHeaderOffset + 29);
	if (head.readUInt32LE(0) !== LOC_SIG) {
		throw new Error(`bad local header for ${entry.name}`);
	}
	const fnLen = head.readUInt16LE(26);
	const exLen = head.readUInt16LE(28);
	const dataStart = entry.localHeaderOffset + 30 + fnLen + exLen;

	if (entry.compressedSize === 0) {
		// Data-descriptor (streamed) entry: sizes are in the descriptor after the
		// data. We cannot know the extent cheaply, so refuse rather than guess.
		throw new Error(`entry ${entry.name} uses a data descriptor; unsupported`);
	}

	const raw = await rangeFetch(url, dataStart, dataStart + entry.compressedSize - 1);
	return inflateRawSync(raw).toString('utf8');
};

export {
	listZipEntries,
	readZipEntryText,
	rangeFetch,
	withRetries,
	retryable,
	UA,
};
