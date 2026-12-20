# QR scan flow — static notes

**Status:** notes only, from the existing local jadx output (gitignored
`tools/discovery/captures/jadx-out/`, package `com.tti.kiosofthercules`). No
code in Spin calls the vendor backend, launches app intents, or replicates
auth/crypto. Line numbers refer to
`sources/com/ubix/kiosoft2/*.java` in that decompiled output and will drift if
the APK is re-decompiled.

## Short answer

There is **no room QR flow through `api/rooms/status`** in the static code. The
QR scanner in this build decodes the value and sends it through the **machine
token → payment (`api/app_trans/vendmoney`)** path, not the room status path.
The room list/status screen is reached from the **Room status** menu item (or
the saved `user_room` preference), not from a QR code.

So: scanning the room QR at the login pause is **not** expected to produce
`api/rooms/status`. The room status endpoint is recorded by opening the Room
status screen in the app UI instead. Treat the QR-prep tools
(`make_qr.py`, `camera_setup.sh`) as harmless but not the path to
`api/rooms/status` in this build.

## QR scanner entry points

| What | Where (decompiled) |
| --- | --- |
| "Scan QR" button on the machine home screen (`gScanQrCodeGroup` / `rlScanQrCode`, shown when `AppConfig.MACHINE_METHOD` is 2 or 3) | `MainActivity.R4`, `MainActivity` line ~11278 `Y6()`; the click listener is `MainActivity$a` (line ~440) |
| ZXing scanner activity | `AnyOrientationCaptureActivity` (extends `com.journeyapps.barcodescanner.CaptureActivity`), launched via `IntentIntegrator` in `Y6()`; it uses the **back camera** (`OpenCameraInterface.getCameraId` picks the `facing == BACK` camera), so `hw.camera.back` is the camera the QR is visible to |
| Scan result | `MainActivity.onActivityResult` request code `49374` (line ~12429) |

`Y6()` also turns on Bluetooth LE scanning first (`Y8`/`X6()`), so on a
fresh emulator the scanner may be gated on the Bluetooth/location prompts.

## What happens to the decoded string

1. `MainActivity.onActivityResult` reads `IntentResult.getContents()`.
2. Only if the package is the `cpmobile` variant (`AppDict.isCpmobile()`) and
   the QR passes `i7()` (line ~11960: `Encrypt.QRCodeDecrypt` yields a hex string
   containing `sn` + `vp`), it calls `o4(QRCodeResponse)`, which is a
   payment/vend path (`WbApiModule.machineOffline` → `POST /api/app_trans/vendmoney`).
   This package (`com.tti.kiosofthercules`) is not that variant.
3. Otherwise the 16-character value is parsed as `<...>` groups (line ~12502).
   A group of length 16 splits into
   `i0 = group.substring(10, 16)` and `j0 = group.substring(8, 10)`; `q` is
   set to `i0` and `N1` is cleared. A 3-character group and an 18-character
   `TTI...` group are also accepted (they are machine/Bluetooth label pieces).
4. With a non-empty `q`, `MainActivity.L4(2)` → `WbApiModule.getToken` /
   `getTokenold` (`POST api/token/get`) starts the machine token flow.
   On the token callback `C6(1)` (line ~10120) shows the `dialog_search_bt`
   dialog ("Searching for machine...") and starts a Bluetooth scan to find the
   matching 18-char machine name; the result feeds the vend/payment UI
   (`o4`/`w4` → `WbApiModule.machineOffline` / `POST api/app_trans/vendmoney`).
5. A scan result that is `null` or has no valid group shows the "Invalid QR
   Code" dialog.
6. No `api/rooms/status` call exists in the scan handler or its callbacks.

## What actually reaches `api/rooms/status`

`WbApiModule.getRoomStatus` → `ApiInterface.getRoomStatus` →
`GET api/rooms/status?room_id=…&token=…` (with `X-API-KEY`). It is called from
`RoomsActivity.onClickRoom` (line ~52) after `GET api/locations/get_location_via_srcode`
returns the room list.

The screen that calls it is chosen in `BaseActivity` (`nav_roomstatus` item,
line ~1307, and the bottom bar listener at line ~297):

- `NewRoomStatusActivity` when the location's `LAUNDRY_PORTAL_VERSION` is
  ≥ 2.12.0.0 (or the non-ALS variant). This screen calls
  `WbApiModule.getNewRoomStatus` → `GET api/rooms/room_status`, **not**
  `api/rooms/status`.
- `RoomsActivity` → `RoomStatusActivity` when the version is below 2.1.0.0
  (the legacy list → detail path that calls `api/rooms/status`).
- `RoomWebActivity` otherwise (a WebView, no native status call).

Which one this build shows depends on the `LAUNDRY_PORTAL_VERSION` value
returned for the location (and whether `Room status` routes to the legacy
screen). If the capture needs `api/rooms/status`, open the Room status tab in
the app and confirm in `SUMMARY.md` which endpoint appeared; otherwise the
new-room-status endpoint may be the one captured.

`NewRoomStatusActivity` uses `AppConfig.USER_ROOM` (saved in SharedPreferences
when a room was previously selected in the spinner). The app's Room status
screen is the reliable way to get room data into the capture.

## Not determined from static code (needs a live capture)

- Which room-status screen this specific build/account lands on (depends on
  the server's `LAUNDRY_PORTAL_VERSION` and device type).
- The exact payload the room QR on the machine decodes to (the 16-digit number
  is treated as a machine label/token fragment by this build, not a room id).
  `MainActivity2` (a second, unused-in-manifest home variant) is stricter: its
  `ProductQRCodeInfo` requires the value to be wrapped in `<...>` (`<16 chars>`,
  `<3 chars>`, or `<TTI…18 chars>`), otherwise `isValid()` is false. If the
  live QR decode shows the scan was rejected as invalid, the plain 16 digits
  may need to be encoded as `<16 digits>` instead — `make_qr.py` encodes its
  argument verbatim, so pass whichever form the app accepts.
- Whether `Encrypt.QRCodeDecrypt`/`QRCodeEncrypt` (payload `sn`/`vp`/`se`/`bt`)
  is used in this package for the machine QR; the code path is gated on the
  `cpmobile` package and the vendmoney flow, which is out of scope here
  (payments are never triggered).

## Safety notes

- The scanner path above ends in a payment/vend endpoint. Do not tap through
  the machine list, "Start", or the QR scan if it leads to a search/vend
  dialog; back out of the `dialog_search_bt` dialog instead.
- Only the room **status** screens are read-only; everything after
  `getToken`/`w4`/`o4` is the vend flow.
