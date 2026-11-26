# SMART BMSIT - Campus Issue Reporting, Parking and Lost & Found

_App made by Tejas P S_

A mobile app (installs on Android) where students report campus problems such as
"water is not coming in the toilet". Registered workers (plumber, electrician...) get a
notification with the exact place, accept the job, fix it and mark it finished from their phone.
The student is notified at every step.

The app also has a live **Parking** screen (spots update from ESP32 sensors) and a **Lost & Found** board
where anyone can post what they lost or found and get alerted about possible matches.

Front end and back end are both included. **No npm packages are needed** (only Node.js 22.5 or newer).

---

## 1. Demo accounts (created automatically on first start)

| Role | Login | Password |
|------|-------|----------|
| Student (USN) | `1AB22CS001` | `student123` |
| Plumber | mobile `9000000001` | `worker123` |
| Electrician | mobile `9000000002` | `worker123` |
| Admin | `admin` | `admin123` |

New students register with their **USN + password**. New workers register with **mobile number,
trade and password** (choose "Staff" on the register screen).
Set `ADMIN_PASSWORD` as an environment variable to change the admin password before deploying.
Set `SEED_DEMO=0` to skip creating the demo student and workers.

## 2. Run it on your computer

```bash
node -v        # must be 22.5 or newer
npm start      # opens the server on http://localhost:3000
npm test       # runs the 29-step automated test of the whole flow
```

Open http://localhost:3000 in Chrome. To see the full flow, use three browser windows
(one normal, two incognito): student, plumber, admin.

## 3. Get it on your phone (pick one)

The app is an installable web app (PWA). Chrome on Android installs it like a normal app: it gets its
own icon in the app drawer, opens full screen, works without the browser bar, and can show
notifications. Installing and notifications need **HTTPS**, so the app must be reachable on an https address.

### Option A - fastest, good for today (laptop + tunnel)
1. `npm start`
2. In a second terminal create a public https link, for example with ngrok (`ngrok http 3000`)
   or Cloudflare (`cloudflared tunnel --url http://localhost:3000`).
3. Open the https link in **Chrome on the phone** -> menu (three dots) -> **Install app** (or "Add to Home screen").

The laptop must stay on while you demo. Your data is kept in the `data/` folder.

### Option B - permanent link (Render)
1. Put this folder on GitHub.
2. On https://render.com choose **New + -> Blueprint** (or Web Service) and pick the repo.
   The included `render.yaml` is the **free version**: it costs nothing, but it sleeps after 15 minutes idle
   (the next open takes up to a minute) and **all data is erased** whenever it restarts or sleeps (demo accounts and
   the 6 starting parking slots are re-created automatically). Good for a demo.
   When asked, type a password for `ADMIN_PASSWORD`.
3. Open the `https://....onrender.com` address in Chrome on the phone -> **Install app**.

Permanent version: delete `render.yaml` and rename `render.paid.yaml` to `render.yaml`. It uses the Starter plan (always on)
plus a 1 GB disk mounted at `/var/data`, so accounts, issues, photos and parking slots the admin added survive restarts.
A `Dockerfile` is also included for any other host (mount a disk at `/data`).

### Make a real `.apk` file (optional)
After the app is online (Option B), go to https://www.pwabuilder.com, paste the https address,
choose **Package for stores -> Android**, and download. You get an `.apk` you can copy to any phone
and a `.aab` for the Play Store. (An APK could not be built inside the environment this project was written in,
because the Android build tools could not be downloaded there.)

## 4. How it works

```
Student phone ---- POST /api/issues ---->  Node.js server  ---- notify ---->  Plumber phone
   (USN login)                           (SQLite database)                   (accept -> finish)
        ^                                                                           |
        +------------------ "Work started" / "Issue resolved" alerts <--------------+
```

1. Student logs in with USN + password and reports: category, description, building, exact place, optional photo.
2. The server saves it and creates a notification for every registered worker of that trade
   (and for the admin). If no worker of that trade exists, the admin is warned.
3. Workers get an in-app alert (and a phone notification, see below), open the job, see place + photo, and tap **Accept**.
   The first worker to accept gets the job; others are told it is taken.
4. The student is alerted "Work started" with the worker's name and a call button.
5. The worker does the repair and taps **Mark work finished** (optional note). The student is alerted "Issue resolved".
6. The admin dashboard shows counts, issues by category, average fix time, all issues, all staff, and can assign a job to a specific worker.

### Notifications
* **In the app:** the app checks for new alerts every 8 seconds while it is open and shows a banner, plus an Alerts tab with unread counts.
* **When the app is closed:** the app uses Web Push (VAPID keys are generated automatically on first start).
  Users tap **Turn on alerts** once. This needs HTTPS and Chrome on Android.
  Delivery to a closed app depends on the phone's push service; test it on your device before the demo.

### Security
Passwords are hashed with scrypt and salted. Login sessions use signed tokens. Each role can only call
its own APIs (a student cannot see other students' issues, a worker cannot finish someone else's job).
Login attempts are rate limited. Uploaded photos are checked for type and size.

## 5. Project structure

```
server.js            backend: REST API, SQLite database, auth, notifications, web push
public/index.html    app shell
public/app.js        all screens: login, register, student, worker, admin, alerts, profile
public/style.css     mobile-first design
public/sw.js         service worker: offline shell + push notifications
public/manifest.webmanifest  makes it installable (name, icon, colours)
test/flow.test.js    automated end-to-end test (npm test)
hardware/            ESP32 sketches: parking sensors and issue sensors (see hardware/README.md)
Dockerfile, render.yaml      deployment helpers
data/                created at run time: database, uploaded photos, keys (do not commit)
```

## 6. API summary

| Method | Path | Who | Purpose |
|--------|------|-----|---------|
| POST | /api/register | anyone | student (USN) or staff (mobile + trade) sign-up |
| POST | /api/login | anyone | log in, returns a token |
| POST | /api/issues | student | report an issue (with optional photo) |
| GET | /api/issues | all | student: own issues; worker: open jobs of own trade + own jobs; admin: all |
| POST | /api/issues/:id/accept | worker | take an open job |
| POST | /api/issues/:id/complete | worker | mark work finished (with note) |
| POST | /api/issues/:id/assign | admin | assign a worker |
| GET | /api/notifications | all | alerts for the logged-in user |
| GET | /api/admin/summary, /api/admin/workers | admin | dashboard data (includes parking and lost & found counts) |
| GET | /api/parking | all | all parking spots, free count, whether sensors are live |
| POST | /api/parking/:code/toggle | admin | flip a spot between free and taken by hand |
| POST | /api/device/parking | ESP32 (`X-Device-Key`) | sensors report `{"slots":{"P1":1,"P2":0}}` |
| POST | /api/device/issue | ESP32 (`X-Device-Key`) | a sensor files an issue (skipped if the same spot already has an open one) |
| GET | /api/lostfound, /api/lostfound/:id | all | list or open a lost/found post |
| POST | /api/lostfound | all | post a lost or found item (optional photo); matching posts alert each other |
| POST | /api/lostfound/:id/respond | all | "This is mine" / "I found this" - alerts the poster with your number |
| POST | /api/lostfound/:id/resolve | poster or admin | mark the item as returned |

## 7. Ideas for future scope (good for the viva)
Student feedback / rating after a fix, priority levels and escalation if nobody accepts in time,
SMS/WhatsApp fallback alerts, QR codes on rooms to pre-fill the location, maps/indoor floor plans,
and analytics on repeated problem spots.

## 8. Parking
* Everyone (student, staff, admin) sees live availability under **Parking**: a big free count and one tile per spot.
* The app polls every 8 seconds. "Sensors live" shows when an ESP32 has reported in the last 90 seconds.
* The server starts with 6 spots (`P1`-`P6`). The admin can add any number of extra spots from the Parking screen (see below). Set `PARKING_SLOTS` to change the starting number.
* The admin can tap a spot to switch it by hand (handy when a sensor is offline, or to demo without hardware).
* When the last free spot is taken, the admin gets a "Parking is full" alert (once per transition).

## 9. Lost & Found
* **Lost/Found** tab: All, Lost, Found and Mine. Tap **Post item**, choose lost or found, the kind of item,
  a name, where, and an optional photo and phone number.
* Matching: when you post, the server looks for open posts of the opposite kind in the same category that
  share a word in the name/details or were in the same building, and alerts their owners ("Possible match").
  Tapping the alert opens the matching post.
* **This is mine / I found this** sends the poster an alert with your name, number and a short message.
* The poster (or the admin) marks the item **returned**, which removes it from the open lists.

## 10. Environment variables
| Name | Purpose |
|------|---------|
| `ADMIN_PASSWORD` | admin login password |
| `DEVICE_KEY` | secret the ESP32 sends in `X-Device-Key` (default `esp32-demo-key`, change it for real use) |
| `PARKING_SLOTS` | number of parking spots created on first start (default 6) |
| `SEED_DEMO=0` | skip demo student and workers |
| `DATA_DIR` | where the database and photos are stored |
