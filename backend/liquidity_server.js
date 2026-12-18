'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const { URL } = require('node:url');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const FRONTEND_ROOT = path.join(PROJECT_ROOT, 'frontend');
const ASSET_SYMBOLS = {
    gold: 'GC=F',
    stock: 'SPY',
    crypto: 'BTC-USD'
};
const REQUEST_TIMEOUT_MS = 15000;
const CACHE_DURATION_MS = 60 * 1000;
const MAX_TREASURY_DATA_AGE_DAYS = 7;
const MIME_TYPES = {
    '.css': 'text/css; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.ico': 'image/x-icon',
    '.js': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml'
};

let cachedMarketData;
let cachedAt = 0;
let marketDataRequest;

async function downloadText(url) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
        const response = await fetch(url, {
            headers: {
                'User-Agent': 'Mozilla/5.0 (compatible; 0xCapitalTerminal/1.0)'
            },
            signal: controller.signal
        });

        if (!response.ok) {
            throw new Error(`Data source returned HTTP ${response.status}.`);
        }
        return await response.text();
    } catch (error) {
        if (error.name === 'AbortError') {
            throw new Error(`Request to ${new URL(url).hostname} timed out.`);
        }
        throw new Error(`${new URL(url).hostname}: ${error.message}`);
    } finally {
        clearTimeout(timeout);
    }
}

async function fetchYahooQuote(symbol) {
    const url = new URL(
        `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`
    );
    url.search = new URLSearchParams({ range: '5d', interval: '1m' }).toString();

    let response;
    try {
        response = JSON.parse(await downloadText(url.href));
    } catch (error) {
        throw new Error(`Yahoo Finance could not load ${symbol}: ${error.message}`);
    }

    const chart = response.chart;
    const result = chart && Array.isArray(chart.result) ? chart.result[0] : null;
    if (chart && chart.error) {
        throw new Error(`Yahoo Finance could not load ${symbol}.`);
    }
    if (!result || !result.meta || !Array.isArray(result.timestamp)) {
        throw new Error(`Yahoo Finance returned no quotes for ${symbol}.`);
    }

    const closes = result.indicators &&
        result.indicators.quote &&
        result.indicators.quote[0] &&
        result.indicators.quote[0].close;
    if (!Array.isArray(closes)) {
        throw new Error(`Yahoo Finance returned invalid price data for ${symbol}.`);
    }

    let latestIndex = -1;
    let latestPrice;
    for (let index = closes.length - 1; index >= 0; index -= 1) {
        const close = Number(closes[index]);
        if (Number.isFinite(close) && close > 0) {
            latestIndex = index;
            latestPrice = close;
            break;
        }
    }

    const previousClose = Number(
        result.meta.chartPreviousClose || result.meta.previousClose
    );
    if (latestIndex < 0 || !Number.isFinite(previousClose) || previousClose <= 0) {
        throw new Error(`Yahoo Finance returned incomplete price data for ${symbol}.`);
    }

    const timestamp = Number(result.timestamp[latestIndex]);
    if (!Number.isFinite(timestamp)) {
        throw new Error(`Yahoo Finance returned an invalid timestamp for ${symbol}.`);
    }

    return {
        symbol,
        price: latestPrice,
        changePct: ((latestPrice - previousClose) / previousClose) * 100,
        updatedAt: new Date(timestamp * 1000).toISOString(),
        currency: result.meta.currency || 'USD'
    };
}

function parseCsvRow(line) {
    const fields = [];
    let field = '';
    let quoted = false;

    for (let index = 0; index < line.length; index += 1) {
        const character = line[index];
        if (character === '"') {
            if (quoted && line[index + 1] === '"') {
                field += '"';
                index += 1;
            } else {
                quoted = !quoted;
            }
        } else if (character === ',' && !quoted) {
            fields.push(field);
            field = '';
        } else {
            field += character;
        }
    }

    fields.push(field);
    return fields;
}

function parseTreasuryDate(value) {
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim());
    if (!match) {
        return null;
    }

    const [, month, day, year] = match;
    const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    if (
        date.getUTCFullYear() !== Number(year) ||
        date.getUTCMonth() !== Number(month) - 1 ||
        date.getUTCDate() !== Number(day)
    ) {
        return null;
    }
    return date;
}

async function fetchTreasuryYield() {
    const year = new Date().getUTCFullYear();
    const url = new URL(
        `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/` +
        `daily-treasury-rates.csv/${year}/all`
    );
    url.search = new URLSearchParams({
        type: 'daily_treasury_yield_curve',
        field_tdr_date_value: String(year),
        page: '',
        _format: 'csv'
    }).toString();

    const csv = (await downloadText(url.href)).replace(/^\uFEFF/, '');
    const lines = csv.split(/\r?\n/).filter(Boolean);
    if (lines.length < 2) {
        throw new Error('U.S. Treasury returned no 3-month yield data.');
    }

    const headers = parseCsvRow(lines[0]);
    const dateIndex = headers.indexOf('Date');
    const yieldIndex = headers.indexOf('3 Mo');
    if (dateIndex < 0 || yieldIndex < 0) {
        throw new Error('U.S. Treasury returned an invalid yield data format.');
    }

    const observations = [];
    for (const line of lines.slice(1)) {
        const fields = parseCsvRow(line);
        const observedDate = parseTreasuryDate(fields[dateIndex] || '');
        const yieldText = (fields[yieldIndex] || '').trim();
        const value = yieldText ? Number(yieldText) : Number.NaN;
        if (observedDate && Number.isFinite(value)) {
            observations.push({ date: observedDate, value });
        }
    }
    if (observations.length === 0) {
        throw new Error('U.S. Treasury returned no 3-month yield observations.');
    }

    observations.sort((left, right) => right.date - left.date);
    const latest = observations[0];
    const ageDays = (Date.now() - latest.date.getTime()) / (24 * 60 * 60 * 1000);
    if (ageDays < -1 || ageDays > MAX_TREASURY_DATA_AGE_DAYS) {
        throw new Error(
            `Latest U.S. Treasury yield is stale (last observation: ` +
            `${latest.date.toISOString().slice(0, 10)}).`
        );
    }

    return {
        value: latest.value,
        date: latest.date.toISOString().slice(0, 10),
        label: '3-month Treasury yield'
    };
}

async function fetchLiquidityData() {
    const entries = Object.entries(ASSET_SYMBOLS);
    const [assetReadings, usRate] = await Promise.all([
        Promise.all(entries.map(async ([name, symbol]) => [
            name,
            await fetchYahooQuote(symbol)
        ])),
        fetchTreasuryYield()
    ]);

    return {
        fetchedAt: new Date().toISOString(),
        assets: Object.fromEntries(assetReadings),
        usRate,
        sources: {
            assets: 'Yahoo Finance · intraday',
            usRate: 'U.S. Treasury · daily'
        }
    };
}

function getLiquidityData() {
    if (cachedMarketData && Date.now() - cachedAt < CACHE_DURATION_MS) {
        return Promise.resolve(cachedMarketData);
    }
    if (marketDataRequest) {
        return marketDataRequest;
    }

    marketDataRequest = fetchLiquidityData()
        .then((data) => {
            cachedMarketData = data;
            cachedAt = Date.now();
            return data;
        })
        .finally(() => {
            marketDataRequest = null;
        });
    return marketDataRequest;
}

function isLocalOrigin(origin) {
    if (origin === 'null') {
        return true;
    }

    let hostname;
    try {
        const parsedOrigin = new URL(origin);
        if (!['http:', 'https:'].includes(parsedOrigin.protocol)) {
            return false;
        }
        hostname = parsedOrigin.hostname.toLowerCase();
    } catch {
        return false;
    }

    return hostname === 'localhost' ||
        (net.isIP(hostname) === 4 && hostname.startsWith('127.')) ||
        (net.isIP(hostname) === 6 && hostname === '::1');
}

function sendJson(response, statusCode, payload, origin) {
    const body = JSON.stringify(payload);
    response.writeHead(statusCode, {
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
        'Content-Type': 'application/json; charset=utf-8',
        ...(origin && isLocalOrigin(origin)
            ? {
                'Access-Control-Allow-Origin': origin,
                Vary: 'Origin'
            }
            : {})
    });
    response.end(body);
}

async function serveStaticFile(response, requestPath) {
    let pathname;
    try {
        pathname = decodeURIComponent(requestPath);
    } catch {
        response.writeHead(400).end('Invalid URL path.');
        return;
    }

    const relativePath = pathname === '/' ? 'index.html' : pathname.slice(1);
    const filePath = path.resolve(FRONTEND_ROOT, relativePath);
    if (!filePath.startsWith(FRONTEND_ROOT + path.sep)) {
        response.writeHead(403).end('Forbidden.');
        return;
    }

    try {
        const content = await fs.readFile(filePath);
        response.writeHead(200, {
            'Content-Length': content.length,
            'Content-Type': MIME_TYPES[path.extname(filePath).toLowerCase()] ||
                'application/octet-stream'
        });
        response.end(content);
    } catch (error) {
        if (error.code === 'ENOENT' || error.code === 'EISDIR') {
            response.writeHead(404).end('Not found.');
            return;
        }
        throw error;
    }
}

const server = http.createServer(async (request, response) => {
    let requestUrl;
    try {
        requestUrl = new URL(request.url, 'http://127.0.0.1');
    } catch {
        response.writeHead(400).end('Invalid request URL.');
        return;
    }

    if (request.method === 'GET' && requestUrl.pathname === '/api/liquidity') {
        try {
            sendJson(response, 200, await getLiquidityData(), request.headers.origin);
        } catch (error) {
            console.error(`Market data request failed: ${error.message}`);
            sendJson(
                response,
                502,
                { error: `Unable to retrieve current market data. ${error.message}` },
                request.headers.origin
            );
        }
        return;
    }

    if (request.method !== 'GET' && request.method !== 'HEAD') {
        response.writeHead(405, { Allow: 'GET, HEAD' }).end();
        return;
    }

    try {
        await serveStaticFile(response, requestUrl.pathname);
    } catch (error) {
        console.error(`Static file request failed: ${error.message}`);
        if (!response.headersSent) {
            response.writeHead(500).end('Internal server error.');
        }
    }
});

const port = Number(process.env.PORT || 8000);
server.listen(port, '127.0.0.1', () => {
    console.log(`Liquidity data server ready at http://127.0.0.1:${port}/`);
    getLiquidityData().then(
        () => console.log('Initial liquidity data is ready.'),
        (error) => console.error(`Initial market data fetch failed: ${error.message}`)
    );
});
