# LabDesk Student for Android

Android classroom client for the LabDesk teacher server. It uses the existing Socket.IO
protocol and the REST endpoints of `teacher-app/server` (`/api/shared-files`,
`/api/assignments`).

## Features

- Connect with server address, student name and device name (stored locally).
- Teacher announcements as pop-ups with read receipt (`announcement-dismiss`).
- Class chat with the teacher.
- Shared folder: list, download, open, and upload files.
- Assignments: list deadlines/types/attempts, submit files.
- Opt-in screen sharing with MediaProjection (JPEG frames to `screen-frame`).
- Teacher screen view, freeze/input-lock overlay, exam banner and timer, power-action notice.

## Android limits

- App blocking, USB locks, input lock on other apps, and power actions need device-owner mode.
  The app acknowledges power requests as unsupported and shows a notice in the UI.
- Screen sharing starts only after the user approves Android's capture prompt. Android 14+
  shows that prompt on every start.
- Cleartext HTTP is enabled because LabDesk servers run on the local network.

## Build

Requirements: JDK 17+ and Android SDK with platform 36 and build-tools 36.x.

```bash
cd android
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"  # macOS example
export ANDROID_HOME="$HOME/Library/Android/sdk"
./gradlew assembleDebug
```

The debug APK is at `app/build/outputs/apk/debug/app-debug.apk`. Install with
`adb install -r app/build/outputs/apk/debug/app-debug.apk`.

For release builds, signing and Play Console steps, see [STORE_PUBLISHING.md](STORE_PUBLISHING.md).
Privacy policy: [PRIVACY.md](PRIVACY.md).

## Project layout

- `app/src/main/java/com/labdesk/student/StudentConnection.java` — Socket.IO connection,
  registration (`platform: android`) and event cache.
- `MainActivity.java` — login and connection.
- `DashboardActivity.java` — chat, shared files, assignments, device tab, announcements,
  teacher screen, freeze/input-lock overlay, exam banner.
- `ScreenCaptureService.java` — MediaProjection capture and `screen-frame` emission.
- `StudentService.java` — foreground service that keeps the connection alive.
- `ApiClient.java` — REST/multipart calls and downloads.
- `fastlane/metadata/android/` — Play Store listing texts and graphics (en-US, tr-TR).
