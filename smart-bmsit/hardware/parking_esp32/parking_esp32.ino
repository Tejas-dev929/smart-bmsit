/*
  SMART BMSIT - ESP32 smart parking (4 bays)
  IR sensor per bay -> POST /api/device/parking -> the Parking screen in the app updates live.

  Wiring (ESP32 DevKit):
    IR obstacle sensor modules (VCC -> 3V3, GND -> GND), OUT pins:
      P1 -> GPIO32   P2 -> GPIO33   P3 -> GPIO25   P4 -> GPIO26
    Green LEDs (each with a 220 ohm resistor to GND): P1 -> 13, P2 -> 14, P3 -> 27, P4 -> 23
    Red LEDs   (each with a 220 ohm resistor to GND): P1 -> 16, P2 -> 17, P3 -> 18, P4 -> 19

  Optional (set to 1 after installing the library from Library Manager):
    USE_LCD  : "LiquidCrystal I2C" by Frank de Brabander, SDA -> GPIO21, SCL -> GPIO22, VCC -> 5V (VIN)
    USE_GATE : "ESP32Servo", SG90 servo signal -> GPIO15 (opens when at least one bay is free)
*/
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>

#define USE_LCD  0
#define USE_GATE 0

#if USE_LCD
  #include <Wire.h>
  #include <LiquidCrystal_I2C.h>
  LiquidCrystal_I2C lcd(0x27, 16, 2);   // if the screen stays blank, try address 0x3F
#endif
#if USE_GATE
  #include <ESP32Servo.h>
  Servo gate;
  const int GATE_PIN = 15;
#endif

// ---------- CHANGE THESE ----------
const char* WIFI_SSID  = "YOUR_WIFI_NAME";      // a phone hotspot works well for the demo
const char* WIFI_PASS  = "YOUR_WIFI_PASSWORD";
const char* HOST       = "https://smart-bmsit.onrender.com";
const char* DEVICE_KEY = "esp32-demo-key";      // must match DEVICE_KEY on the server
// -----------------------------------

const int BAYS = 4;
const char* CODES[BAYS]  = { "P1", "P2", "P3", "P4" };   // must match the spots in the app
const int IR_PIN[BAYS]    = { 32, 33, 25, 26 };
const int GREEN_PIN[BAYS] = { 13, 14, 27, 23 };
const int RED_PIN[BAYS]   = { 16, 17, 18, 19 };

const bool IR_ACTIVE_LOW = true;                 // most IR modules pull OUT low when a car is in front
const unsigned long STABLE_MS    = 1000;         // a reading must hold this long before it counts
const unsigned long HEARTBEAT_MS = 20000;        // report every 20 s so the app can show "Sensors live"

bool occupied[BAYS]   = { false, false, false, false };   // confirmed state
bool lastRaw[BAYS]    = { false, false, false, false };
unsigned long rawSince[BAYS] = { 0, 0, 0, 0 };
unsigned long lastSent = 0;
bool dirty = true;                               // send at start

bool readRaw(int i) {
  int v = digitalRead(IR_PIN[i]);
  return IR_ACTIVE_LOW ? (v == LOW) : (v == HIGH);
}

int freeCount() {
  int f = 0;
  for (int i = 0; i < BAYS; i++) if (!occupied[i]) f++;
  return f;
}

void showLocal() {
  for (int i = 0; i < BAYS; i++) {
    digitalWrite(GREEN_PIN[i], occupied[i] ? LOW : HIGH);
    digitalWrite(RED_PIN[i],   occupied[i] ? HIGH : LOW);
  }
#if USE_LCD
  lcd.clear();
  lcd.setCursor(0, 0); lcd.print("Parking free:");
  lcd.setCursor(0, 1); lcd.print(freeCount()); lcd.print(" of "); lcd.print(BAYS);
#endif
#if USE_GATE
  gate.write(freeCount() > 0 ? 90 : 0);          // 90 = open, 0 = closed (adjust for your barrier)
#endif
}

bool sendState() {
  if (WiFi.status() != WL_CONNECTED) return false;
  String body = "{\"slots\":{";
  for (int i = 0; i < BAYS; i++) {
    body += String("\"") + CODES[i] + "\":" + (occupied[i] ? "1" : "0");
    if (i < BAYS - 1) body += ",";
  }
  body += "}}";

  WiFiClientSecure client;
  client.setInsecure();                          // fine for a demo; use a real certificate in production
  HTTPClient http;
  http.setTimeout(70000);                        // a sleeping Render free service can take ~60 s to wake
  http.begin(client, String(HOST) + "/api/device/parking");
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_KEY);
  int code = http.POST(body);
  Serial.printf("POST %s -> HTTP %d\n", body.c_str(), code);
  http.end();
  return code == 200;
}

void connectWifi() {
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  Serial.print("Connecting");
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }
  Serial.printf("\nConnected, IP %s\n", WiFi.localIP().toString().c_str());
}

void setup() {
  Serial.begin(115200);
  for (int i = 0; i < BAYS; i++) {
    pinMode(IR_PIN[i], INPUT);
    pinMode(GREEN_PIN[i], OUTPUT);
    pinMode(RED_PIN[i], OUTPUT);
    occupied[i] = lastRaw[i] = readRaw(i);
  }
#if USE_LCD
  Wire.begin(21, 22); lcd.init(); lcd.backlight();
#endif
#if USE_GATE
  gate.attach(GATE_PIN); gate.write(0);
#endif
  showLocal();
  connectWifi();

  // wake the server early (the free Render plan sleeps when idle)
  WiFiClientSecure c; c.setInsecure();
  HTTPClient h; h.setTimeout(70000);
  h.begin(c, String(HOST) + "/api/health");
  Serial.printf("Wake-up ping -> HTTP %d\n", h.GET());
  h.end();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) connectWifi();
  unsigned long t = millis();

  for (int i = 0; i < BAYS; i++) {
    bool raw = readRaw(i);
    if (raw != lastRaw[i]) { lastRaw[i] = raw; rawSince[i] = t; }          // reading changed: start timing
    if (raw != occupied[i] && t - rawSince[i] >= STABLE_MS) {              // held long enough: accept it
      occupied[i] = raw;
      dirty = true;
      Serial.printf("%s is now %s\n", CODES[i], occupied[i] ? "TAKEN" : "FREE");
    }
  }

  if (dirty) showLocal();
  if (dirty || t - lastSent >= HEARTBEAT_MS) {
    if (sendState()) { dirty = false; lastSent = t; }
    else lastSent = t - HEARTBEAT_MS + 3000;                               // retry in 3 s
  }
  delay(50);
}
