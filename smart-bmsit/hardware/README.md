# Hardware (ESP32)

Two sketches. Open each in the Arduino IDE (board: "ESP32 Dev Module"), set your Wi-Fi name and password,
and upload. Both talk to the same server with the `X-Device-Key` header.

| Folder | What it does | Endpoint |
|--------|--------------|----------|
| `parking_esp32/` | 4 IR sensors, one per bay. Updates the Parking screen live. | `POST /api/device/parking` |
| `issue_sensors_esp32/` | Water leak sensor, light sensor and Wi-Fi strength. Files issues by itself. | `POST /api/device/issue` |

Set a private `DEVICE_KEY` environment variable on the server (Render -> Environment) and use the same value
in the sketch. If you do not set it, the demo key `esp32-demo-key` is used.

Parking payload: `{"slots":{"P1":1,"P2":0,"P3":0,"P4":1}}` (1 = car present). Spots are named P1, P2, ...
The server creates 6 spots on first start (the admin can add more from the app at any time) (change with the `PARKING_SLOTS` environment variable).
Test without hardware:

```bash
curl -X POST https://YOUR-APP.onrender.com/api/device/parking \
  -H "Content-Type: application/json" -H "X-Device-Key: esp32-demo-key" \
  -d '{"slots":{"P1":1,"P2":1}}'
```
