(() => {
    const HIGH_RATE_THRESHOLD = 4.5;
    const LOW_RATE_THRESHOLD = 3.5;
    const REFRESH_INTERVAL_MS = 60 * 1000;
    const apiUrls = [new URL('/api/liquidity', window.location.href).href];
    const localFallbackEnabled = (
        window.location.protocol === 'file:' ||
        ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname)
    );
    if (localFallbackEnabled) {
        apiUrls.push('http://127.0.0.1:8000/api/liquidity');
    }
    const dataStatus = document.getElementById('data-status');
    const refreshButton = document.getElementById('refresh-data');
    const rateValue = document.getElementById('us-rate');
    const rateStatus = document.getElementById('rate-status');
    const rateAsOf = document.getElementById('rate-as-of');
    const signalPanel = document.getElementById('flow-signal');
    const signalTitle = document.getElementById('signal-title');
    const signalDescription = document.getElementById('signal-description');
    const flowLinks = [
        document.getElementById('assets-link'),
        document.getElementById('us-link')
    ];
    const assets = [
        { id: 'gold', priceId: 'gold-price', moveId: 'gold-move' },
        { id: 'stock', priceId: 'stock-price', moveId: 'stock-move' },
        { id: 'crypto', priceId: 'crypto-price', moveId: 'crypto-move' }
    ].map((asset) => ({
        ...asset,
        price: document.getElementById(asset.priceId),
        move: document.getElementById(asset.moveId)
    }));
    let isLoading = false;

    function formatPercent(value) {
        return `${value > 0 ? '+' : ''}${value.toFixed(2)}%`;
    }

    function setFlow(direction) {
        flowLinks.forEach((link) => {
            link.dataset.direction = direction;
            const arrow = link.querySelector('span');

            if (direction === 'forward') {
                arrow.textContent = '→';
                link.setAttribute('aria-label', 'Flow moves toward the US');
            } else if (direction === 'reverse') {
                arrow.textContent = '←';
                link.setAttribute('aria-label', 'Flow moves toward asset classes');
            } else {
                arrow.textContent = '·';
                link.setAttribute('aria-label', 'No clear flow direction');
            }
        });
    }

    function setSignal(signal, title, description) {
        signalPanel.dataset.signal = signal;
        signalTitle.textContent = title;
        signalDescription.textContent = description;
    }

    function updateAssetReadings(readings) {
        const changes = [];

        assets.forEach((asset) => {
            const reading = readings[asset.id];
            if (
                !reading ||
                typeof reading.price !== 'number' ||
                typeof reading.changePct !== 'number' ||
                !Number.isFinite(reading.price) ||
                !Number.isFinite(reading.changePct)
            ) {
                throw new Error(`Invalid quote data for ${asset.id}.`);
            }

            asset.price.textContent = new Intl.NumberFormat('en-US', {
                style: 'currency',
                currency: reading.currency || 'USD',
                maximumFractionDigits: 2
            }).format(reading.price);
            asset.move.textContent = formatPercent(reading.changePct);
            asset.move.dataset.trend = reading.changePct === 0
                ? 'flat'
                : reading.changePct > 0 ? 'up' : 'down';
            asset.price.title = `Latest quote: ${reading.updatedAt}`;
            changes.push(reading.changePct);
        });

        return changes;
    }

    function updateFlow(rate, changes) {
        const allAssetsDown = changes.every((change) => change < 0);
        const allAssetsUp = changes.every((change) => change > 0);

        if (rate >= HIGH_RATE_THRESHOLD) {
            rateStatus.textContent = 'HIGH YIELD';
            rateStatus.dataset.level = 'high';
        } else if (rate <= LOW_RATE_THRESHOLD) {
            rateStatus.textContent = 'LOW YIELD';
            rateStatus.dataset.level = 'low';
        } else {
            rateStatus.textContent = 'MODERATE YIELD';
            rateStatus.dataset.level = 'moderate';
        }

        if (rate >= HIGH_RATE_THRESHOLD && allAssetsDown) {
            setFlow('forward');
            setSignal(
                'outflow',
                'Risk-off · flow to the US',
                'The 3-month Treasury yield is high and all tracked asset classes are falling. The indicative flow points from asset classes through global liquidity toward the US.'
            );
        } else if (rate <= LOW_RATE_THRESHOLD && allAssetsUp) {
            setFlow('reverse');
            setSignal(
                'inflow',
                'Risk-on · flow to asset classes',
                'The 3-month Treasury yield is low and all tracked asset classes are rising. The indicative flow points from the US through global liquidity toward asset classes.'
            );
        } else {
            setFlow('mixed');
            setSignal(
                'mixed',
                'Mixed signals · no clear direction',
                'The Treasury yield and asset-class moves do not meet either flow rule. Wait for clearer confirmation rather than assuming a direction.'
            );
        }
    }

    function clearMarketData(message) {
        assets.forEach((asset) => {
            asset.price.textContent = '—';
            asset.price.removeAttribute('title');
            asset.move.textContent = '—';
            asset.move.dataset.trend = 'flat';
        });
        rateValue.textContent = '—';
        rateStatus.textContent = 'UNAVAILABLE';
        rateStatus.dataset.level = 'moderate';
        rateAsOf.textContent = 'U.S. Treasury daily data unavailable';
        setFlow('mixed');
        setSignal('mixed', 'Market data unavailable', message);
    }

    function formatTimestamp(value) {
        const timestamp = new Date(value);
        if (Number.isNaN(timestamp.getTime())) {
            throw new Error('The market data response contained an invalid timestamp.');
        }
        return timestamp.toLocaleString();
    }

    async function requestMarketData() {
        let lastError;

        for (const url of new Set(apiUrls)) {
            try {
                const response = await fetch(url, { cache: 'no-store' });
                const contentType = response.headers.get('content-type') || '';
                const data = contentType.includes('application/json')
                    ? await response.json()
                    : null;

                if (!response.ok) {
                    throw new Error(
                        (data && data.error) || `Market data request failed (${response.status}).`
                    );
                }
                if (!data) {
                    throw new Error('Market data server returned an invalid response.');
                }
                return data;
            } catch (error) {
                lastError = error;
            }
        }

        if (localFallbackEnabled && window.location.port !== '8000') {
            throw new Error(
                `${lastError ? lastError.message : 'No response.'} ` +
                'The automatic Node.js data service is not available. Reopen this VS Code workspace and allow automatic tasks.'
            );
        }
        throw lastError || new Error('Market data request failed.');
    }

    async function fetchMarketData() {
        if (isLoading) {
            return;
        }

        isLoading = true;
        refreshButton.disabled = true;
        dataStatus.textContent = 'Fetching latest market data…';

        try {
            const data = await requestMarketData();

            if (
                !data.usRate ||
                typeof data.usRate.value !== 'number' ||
                !Number.isFinite(data.usRate.value) ||
                typeof data.usRate.date !== 'string'
            ) {
                throw new Error('Invalid U.S. Treasury yield in the data response.');
            }

            const changes = updateAssetReadings(data.assets || {});
            rateValue.textContent = `${data.usRate.value.toFixed(2)}%`;
            rateAsOf.textContent = `U.S. Treasury · as of ${data.usRate.date}`;
            dataStatus.textContent = `Checked ${formatTimestamp(data.fetchedAt)} · refreshes every minute`;
            updateFlow(data.usRate.value, changes);
        } catch (error) {
            const message = `Unable to retrieve current market data. ${error.message}`;
            dataStatus.textContent = message;
            clearMarketData(message);
        } finally {
            refreshButton.disabled = false;
            isLoading = false;
        }
    }

    refreshButton.addEventListener('click', fetchMarketData);
    fetchMarketData();
    window.setInterval(fetchMarketData, REFRESH_INTERVAL_MS);
})();
