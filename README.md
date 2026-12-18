# VOI MQTT Remote Configurator — Pure Static 

https://wsaihopfsg.github.io/voi_mqtt_config/

Zero-backend, pure HTML/CSS/JS web application for configuring Pepperl+Fuchs **VOI1000 / VOI1100** RS-232 barcode readers connected via **ICDM-RX/TCP (`MQTT_ASCII 0.03`)** and **EMQX Serverless**.

## Deploy on GitHub Pages
1. Push the contents of `voi_mqtt_static/` (`index.html`, `css/`, `js/`) to a GitHub repository.
2. Enable **Settings → Pages → Deploy from branch** (`main` / root or `/docs`).
3. Open the GitHub Pages URL on any **phone, tablet, or desktop browser**.

## Security & Credentials
- **Zero secrets in the repo:** Broker hostname, username, and password are entered by the user in the browser Connect modal.
- Non-secret fields (broker host, port `8084`, username, operator name, topic base) are saved in `localStorage` for convenience on phones.
- **Password is never stored** (`localStorage`/`sessionStorage` are never written with the password; it stays in memory for the active session only and travels over encrypted `wss://`).

## Single-Controller Lock + Multi-Subscriber Barcodes
- **1-to-Many Barcode Subscribers:** Any number of browsers/phones can connect and receive live barcode scans from `icdm-tcp/port+/tx` simultaneously.
- **1-to-1 Command Controller:** Uses a retained lock topic (`icdm-tcp/control-lock`) with a 15s heartbeat (stale after 45s) and clean release on tab close:
  - First operator auto-claims **Controller** mode if free.
  - Additional operators automatically join in **Monitor (Read-Only)** mode (config buttons disabled, live barcode scans active) with a **Force Takeover** button if handoff is needed.
  - When a Force Takeover occurs, the previous controller automatically steps down to **Monitor (Read-Only)** mode.
- *(Optional)* For hard broker-side enforcement in EMQX **Access Control → Authorization**, create separate `icdm_controller` (publish + subscribe) and `icdm_viewer` (subscribe-only to `icdm-tcp/port+/tx`, `device-info`, `connection`, `control-lock`) accounts.

## Connection Defaults (EMQX Serverless)
- **Port:** `8084` (WebSocket over TLS `wss://`)
- **Path:** `/mqtt`
- **Payload Modes:** Switchable between **Default MQTT (JSON)** and **Sparkplug B (Protobuf)** right in the Connect modal.
