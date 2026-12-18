import csv
import io
import json
import math
import os
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import date, datetime, timedelta, timezone
from http import HTTPStatus
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, Optional
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit
from urllib.request import Request, urlopen


PROJECT_ROOT = Path(__file__).resolve().parents[1]
FRONTEND_ROOT = PROJECT_ROOT / "frontend"
ASSET_SYMBOLS = {
    "gold": "GC=F",
    "stock": "SPY",
    "crypto": "BTC-USD",
}
REQUEST_TIMEOUT_SECONDS = 15
MAX_TREASURY_DATA_AGE = timedelta(days=7)


class DataSourceError(Exception):
    pass


def _download(url: str) -> bytes:
    request = Request(
        url,
        headers={"User-Agent": "Mozilla/5.0 (compatible; 0xCapitalTerminal/1.0)"},
    )

    try:
        with urlopen(request, timeout=REQUEST_TIMEOUT_SECONDS) as response:
            return response.read()
    except HTTPError as error:
        raise DataSourceError(
            "Data source returned HTTP {} for {}".format(error.code, urlsplit(url).hostname)
        ) from error
    except (URLError, TimeoutError, OSError) as error:
        raise DataSourceError(
            "Could not reach {}: {}".format(urlsplit(url).hostname, error)
        ) from error


def _fetch_yahoo_quote(symbol: str) -> Dict[str, Any]:
    encoded_symbol = quote(symbol, safe="")
    url = (
        "https://query1.finance.yahoo.com/v8/finance/chart/"
        "{}?range=5d&interval=1d".format(encoded_symbol)
    )

    try:
        response = json.loads(_download(url))
    except (json.JSONDecodeError, UnicodeDecodeError) as error:
        raise DataSourceError("Yahoo Finance returned invalid data for {}".format(symbol)) from error

    if not isinstance(response, dict):
        raise DataSourceError("Yahoo Finance returned an invalid response for {}".format(symbol))

    chart = response.get("chart")
    if not isinstance(chart, dict):
        raise DataSourceError("Yahoo Finance returned an invalid chart for {}".format(symbol))

    if chart.get("error"):
        raise DataSourceError("Yahoo Finance could not load {}".format(symbol))

    results = chart.get("result") or []
    if not results or not isinstance(results[0], dict):
        raise DataSourceError("Yahoo Finance returned no quotes for {}".format(symbol))

    result = results[0]
    timestamps = result.get("timestamp") or []
    indicators = result.get("indicators", {})
    if not isinstance(indicators, dict):
        raise DataSourceError("Yahoo Finance returned invalid price data for {}".format(symbol))

    quote_data = (indicators.get("quote") or [{}])[0]
    if not isinstance(quote_data, dict):
        raise DataSourceError("Yahoo Finance returned invalid price data for {}".format(symbol))
    closes = quote_data.get("close") or []
    observations = []

    for timestamp, close in zip(timestamps, closes):
        try:
            price = float(close)
            observed_at = int(timestamp)
        except (TypeError, ValueError):
            continue

        if math.isfinite(price) and price > 0:
            observations.append((observed_at, price))

    if len(observations) < 2:
        raise DataSourceError("Yahoo Finance returned too few daily prices for {}".format(symbol))

    previous_timestamp, previous_close = observations[-2]
    latest_timestamp, latest_price = observations[-1]
    change_pct = (latest_price - previous_close) / previous_close * 100

    return {
        "symbol": symbol,
        "price": latest_price,
        "changePct": change_pct,
        "updatedAt": datetime.fromtimestamp(latest_timestamp, timezone.utc).isoformat(),
        "previousCloseAt": datetime.fromtimestamp(previous_timestamp, timezone.utc).isoformat(),
        "currency": result.get("meta", {}).get("currency", "USD"),
    }


def _parse_treasury_date(value: str) -> Optional[date]:
    for date_format in ("%m/%d/%Y", "%Y-%m-%d"):
        try:
            return datetime.strptime(value.strip(), date_format).date()
        except ValueError:
            continue
    return None


def _fetch_treasury_yield() -> Dict[str, Any]:
    year = date.today().year
    url = (
        "https://home.treasury.gov/resource-center/data-chart-center/interest-rates/"
        "daily-treasury-rates.csv/{year}/all?type=daily_treasury_yield_curve"
        "&field_tdr_date_value={year}&page&_format=csv"
    ).format(year=year)

    try:
        rows = csv.DictReader(io.StringIO(_download(url).decode("utf-8-sig")))
        observations = []
        for row in rows:
            observed_date = _parse_treasury_date(row.get("Date", ""))
            try:
                yield_value = float(row.get("3 Mo", ""))
            except (TypeError, ValueError):
                continue

            if observed_date and math.isfinite(yield_value):
                observations.append((observed_date, yield_value))
    except (UnicodeDecodeError, csv.Error) as error:
        raise DataSourceError("U.S. Treasury returned invalid yield data") from error

    if not observations:
        raise DataSourceError("U.S. Treasury returned no 3-month yield data for {}".format(year))

    observed_date, yield_value = max(observations, key=lambda observation: observation[0])
    age = date.today() - observed_date
    if age < timedelta(days=-1) or age > MAX_TREASURY_DATA_AGE:
        raise DataSourceError(
            "Latest U.S. Treasury yield is stale (last observation: {})".format(observed_date)
        )

    return {
        "value": yield_value,
        "date": observed_date.isoformat(),
        "label": "3-month Treasury yield",
    }


def get_liquidity_data() -> Dict[str, Any]:
    with ThreadPoolExecutor(max_workers=4) as executor:
        futures = {
            executor.submit(_fetch_yahoo_quote, symbol): name
            for name, symbol in ASSET_SYMBOLS.items()
        }
        treasury_future = executor.submit(_fetch_treasury_yield)
        assets = {}

        for future in as_completed(futures):
            assets[futures[future]] = future.result()

        treasury_yield = treasury_future.result()

    return {
        "fetchedAt": datetime.now(timezone.utc).isoformat(),
        "assets": assets,
        "usRate": treasury_yield,
        "sources": {
            "assets": "Yahoo Finance",
            "usRate": "U.S. Treasury",
        },
    }


class LiquidityHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args: Any, **kwargs: Any) -> None:
        super().__init__(*args, directory=str(FRONTEND_ROOT), **kwargs)

    def do_GET(self) -> None:
        if urlsplit(self.path).path != "/api/liquidity":
            super().do_GET()
            return

        try:
            self._send_json(get_liquidity_data(), HTTPStatus.OK)
        except DataSourceError as error:
            self._send_json({"error": str(error)}, HTTPStatus.BAD_GATEWAY)

    def _send_json(self, payload: Dict[str, Any], status: HTTPStatus) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    port = int(os.environ.get("PORT", "8000"))
    server = ThreadingHTTPServer(("127.0.0.1", port), LiquidityHandler)
    print("0xCapital Terminal running at http://127.0.0.1:{}/".format(port))

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nStopping liquidity server.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
