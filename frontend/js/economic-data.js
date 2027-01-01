(function () {
    const container = document.getElementById('dxy-chart-container');
    if (!container) return;

    const widgetContainer = document.createElement('div');
    widgetContainer.className = 'tradingview-widget-container';

    const widget = document.createElement('div');
    widget.className = 'tradingview-widget-container__widget';

    const script = document.createElement('script');
    script.src = 'https://s3.tradingview.com/external-embedding/embed-widget-advanced-chart.js';
    script.async = true;
    script.textContent = JSON.stringify({
        autosize: true,
        symbol: 'CAPITALCOM:DXY',
        interval: '60',
        timezone: 'Etc/UTC',
        theme: 'dark',
        style: '1',
        locale: 'en',
        allow_symbol_change: false,
        calendar: false,
        support_host: 'https://www.tradingview.com'
    });

    widgetContainer.append(widget, script);
    container.appendChild(widgetContainer);
})();