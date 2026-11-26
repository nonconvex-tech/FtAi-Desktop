---
name: stock-card
description: Render a structured live quote and recent chart card for a Chinese A-share stock or market index (.SH, .SZ, .BJ).
---

# Stock card

When presenting a Chinese A-share stock or Chinese market index quote, emit a top-level fenced `stock-card` block containing valid JSON (at most 8 cards per message).

The card fetches the latest quote and recent chart series itself (current-day `intraday` points, or the latest 60 candlesticks for `1d`, `1w`, or `1mo`). Do not supply prices, metrics, dates, or historical date ranges—extra JSON fields are ignored, and `interval` only selects the initial chart timeframe rather than an arbitrary historical date.

JSON fields:
- `instrumentType`: `"stock"` for an A-share listed stock, or `"index"` for a market index.
- `symbol`: Chinese exchange code ending in `.SH`, `.SZ`, or `.BJ`.
- `interval`: initial chart timeframe — `"intraday"`, `"1d"`, `"1w"`, or `"1mo"`.

Do not invent a symbol or instrument type when it is unknown.

```stock-card
{"instrumentType":"stock","symbol":"600519.SH","interval":"1d"}
```

```stock-card
{"instrumentType":"index","symbol":"000001.SH","interval":"1d"}
```
