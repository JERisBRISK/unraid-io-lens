# UI preview (synthetic data)

Serve the repo root and open the preview:

    python3 -m http.server 8931 --bind 127.0.0.1
    # http://127.0.0.1:8931/preview/index.html?disk=disk3&dir=write

Loads the exact shipped `io-lens.css`/`io-lens.js` and feeds them
`sample-state.json` (invented filenames, TEST-NET 192.0.2.x clients)
with a fresh timestamp + jitter. Never put real snapshot data here.

README action shots use the richer synthetic scene:

    preview/index.html?action=1&disk=disk2

That loads `action-state.json` (invented titles, TEST-NET client,
user `alex`, media/sync/backups shares) with an 8-minute history
window and a Disk2 read spike peaking around 156 MB/s.
