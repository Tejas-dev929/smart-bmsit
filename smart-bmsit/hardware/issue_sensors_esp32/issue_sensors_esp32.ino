/*
  SMART BMSIT - ESP32 auto issue reporter
  Sensors -> POST /api/device/issue -> workers + admin get notified in the app

  Wiring (ESP32 DevKit):
    Water/leak sensor module  : AO -> GPIO34, VCC -> 3V3, GND -> GND
    LDR light sensor module   : DO -> GPIO27, VCC -> 3V3, GND -> GND  (point it at the corridor light/LED)
    Buzzer (optional)         : + -> GPIO26, - -> GND
    Onboard LED (GPIO2) blinks while sending
*/
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>

// ---------- CHANGE THESE ----------
const char* WIFI_SSID = "YOUR_WIFI_NAME";      // use your phone hotspot for the demo
const char* WIFI_PASS = "YOUR_WIFI_PASSWORD";
const char* HOST      = "https://smart-bmsit.onrender.com";
const char* DEVICE_KEY = "esp32-demo-key";      // must match DEVICE_KEY on the server
// -----------------------------------

const int WATER_PIN  = 34;
const int LIGHT_PIN  = 27;   // module output: HIGH = dark, LOW = light detected (check your module)
const int BUZZER_PIN = 26;
const int LED_PIN    = 2;

const int  WATER_WET_THRESHOLD = 1500;  // analog reading above this = wet (calibrate: dry vs. wet)
const int  WIFI_WEAK_DBM       = -80;   // weaker than this = poor Wi-Fi
const unsigned long DARK_MS    = 10000; // dark for 10 s = light fault
const unsigned long COOLDOWN_MS = 10UL * 60UL * 1000UL;  // same alert at most every 10 min

unsigned long lastWater = 0, lastLight = 0, lastNet = 0, darkSince = 0;
bool sentWater = false, sentLight = false, sentNet = false;

void beep(int times) {
  for (int i = 0; i < times; i++) { digitalWrite(BUZZER_PIN, HIGH); delay(120); digitalWrite(BUZZER_PIN, LOW); delay(120); }
}

bool postIssue(const char* category, const char* description, const char* building, const char* place) {
  if (WiFi.status() != WL_CONNECTED) return false;
  digitalWrite(LED_PIN, HIGH);
  WiFiClientSecure client;
  client.setInsecure();                      // fine for a demo; use a real certificate in production
  HTTPClient http;
  http.setTimeout(70000);                    // Render free tier can take ~60 s to wake up
  http.begin(client, String(HOST) + "/api/device/issue");
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_KEY);
  String body = String("{\"category\":\"") + category + "\",\"description\":\"" + description +
                "\",\"building\":\"" + building + "\",\"place\":\"" + place + "\"}";
  int code = http.POST(body);
  Serial.printf("POST %s -> HTTP %d\n", category, code);
  http.end();
  digitalWrite(LED_PIN, LOW);
  return code == 200 || code == 201;
}

void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("Connecting");
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }
  Serial.printf("\nConnected, signal %d dBm\n", WiFi.RSSI());
}

void setup() {
  Serial.begin(115200);
  pinMode(LIGHT_PIN, INPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(LED_PIN, OUTPUT);
  connectWifi();

  // wake the server early (free Render sleeps when idle)
  WiFiClientSecure c; c.setInsecure();
  HTTPClient h; h.setTimeout(70000);
  h.begin(c, String(HOST) + "/api/health");
  Serial.printf("Wake-up ping -> HTTP %d\n", h.GET());
  h.end();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) connectWifi();
  unsigned long t = millis();

  // 1) PLUMBING: water on the floor / tank overflow
  int water = analogRead(WATER_PIN);
  if (water > WATER_WET_THRESHOLD) {
    if (!sentWater || t - lastWater > COOLDOWN_MS) {
      beep(2);
      if (postIssue("Plumbing", "Water leak detected by sensor", "Boys Hostel", "Block A washroom")) { sentWater = true; lastWater = t; }
    }
  }

  // 2) ELECTRICAL: monitored light stays dark for 10 s
  bool dark = digitalRead(LIGHT_PIN) == HIGH;
  if (dark) {
    if (darkSince == 0) darkSince = t;
    if (t - darkSince > DARK_MS && (!sentLight || t - lastLight > COOLDOWN_MS)) {
      beep(3);
      if (postIssue("Electrical", "Corridor light not working", "Main Academic Block", "Ground floor corridor")) { sentLight = true; lastLight = t; }
    }
  } else {
    darkSince = 0;
  }

  // 3) NETWORK: weak Wi-Fi signal at this spot
  int rssi = WiFi.RSSI();
  if (rssi < WIFI_WEAK_DBM && (!sentNet || t - lastNet > COOLDOWN_MS)) {
    char msg[64]; snprintf(msg, sizeof(msg), "Weak Wi-Fi signal (%d dBm)", rssi);
    if (postIssue("Network", msg, "Library", "Reading hall")) { sentNet = true; lastNet = t; }
  }

  Serial.printf("water=%d dark=%d rssi=%d\n", water, dark, rssi);
  delay(1000);
}
