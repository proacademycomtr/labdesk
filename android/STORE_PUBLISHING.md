# Store Publishing — Google Play

This guide covers the Android student client in `android/`. The app is a Java Android project
(package `com.prodesk.student`, version 1.0.0, minSdk 24, targetSdk 36).

## 1. Before the first upload

1. **Check the package name.** Google Play requires a globally unique application ID.
   If `com.prodesk.student` is already taken, change `applicationId` and `namespace` in
   `android/app/build.gradle` (and move the Java files to the matching package folder).
2. **Create an upload keystore.** Keep the keystore and its passwords safe; Play needs the
   same key for every update.

   ```bash
   keytool -genkeypair -v -keystore upload-keystore.jks -alias upload \
     -keyalg RSA -keysize 2048 -validity 10000
   ```

3. **Configure signing locally.** Create `android/keystore.properties` (already in `.gitignore`):

   ```properties
   storeFile=../upload-keystore.jks
   storePassword=CHANGE_ME
   keyAlias=upload
   keyPassword=CHANGE_ME
   ```

   You can also use environment variables instead of the file:
   `ANDROID_KEYSTORE_PATH`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS`,
   `ANDROID_KEY_PASSWORD`. `ANDROID_KEYSTORE_PATH` is relative to `android/`.

## 2. Build the release bundle

```bash
cd android
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"  # JDK 17+; macOS example
export ANDROID_HOME="$HOME/Library/Android/sdk"
./gradlew assembleDebug bundleRelease --console=plain
```

- Debug APK: `android/app/build/outputs/apk/debug/app-debug.apk`
- Release AAB for Play: `android/app/build/outputs/bundle/release/app-release.aab`

Without a signing configuration the AAB is built unsigned; Play rejects unsigned bundles.
Check the signature with `jarsigner -verify -verbose -certs app-release.aab` when needed.

The GitHub Actions workflow `.github/workflows/android.yml` builds the debug APK and the
release AAB. To sign in CI, add these repository secrets:

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_BASE64` | `base64 < upload-keystore.jks` (single line) |
| `ANDROID_KEYSTORE_PASSWORD` | Keystore password |
| `ANDROID_KEY_ALIAS` | Key alias (for example `upload`) |
| `ANDROID_KEY_PASSWORD` | Key password |

The workflow uploads both artifacts. Upload the AAB to Play Console manually or add a Play
Developer API service account step.

## 3. Google Play Console setup

1. **Create the app** in Play Console with the same application ID, default language
   (English or Turkish), free app, and the declarations Play asks for.
2. **Store listing.** Copy the texts from `android/fastlane/metadata/android/<locale>/`:
   - `title.txt` (max 30 characters), `short_description.txt` (max 80), `full_description.txt`
     (max 4000), `changelogs/1.txt`.
   - Graphics: `images/icon.png` (512×512) and `images/featureGraphic.png` (1024×500) are
     ready for both locales.
   - **Phone screenshots are required by Play** (minimum 2, 16:9 or 9:16, 320–3840 px).
     Run the app on a device or emulator connected to a ProDesk server, take real screenshots
     of the login screen, chat, shared files, assignments and the device tab, and put them in
     `images/phoneScreenshots/`.
3. **Privacy policy URL.** Host `android/PRIVACY.md` (for example GitHub Pages or your school's
   site) and paste the public URL.
4. **Data safety form.** Suggested answers:
   - Does your app collect or share any required user data types? **No** — data goes only to the
     self-hosted server address the user enters; the developer has no server and no analytics.
   - Is data encrypted in transit? **No** (LAN HTTP is used by the ProDesk server).
   - Does the app give users a way to request data deletion? The school that runs the server
     controls and deletes its data; the app stores settings and downloads only on the device.
   - Note in the description that screen frames are sent only with the user's consent while
     screen sharing is active.
5. **App access.** No login is needed in the app; the user enters the address of their own
   ProDesk server. Report that the app needs a reachable ProDesk server on the local network.
   Add test instructions for reviewers (server address, port 3001, steps to connect).
6. **Content rating.** Complete the questionnaire (education app, no ads, no user-generated
   content sharing outside the classroom server).
7. **Target audience.** Choose the school/education audience that matches your deployment.
8. **Foreground service declaration.** The connection uses a `specialUse` foreground service
   (type `specialUse`, subtype text in `AndroidManifest.xml`). In Play Console, explain that
   it keeps the classroom management connection alive while the app is in the background.
   The screen capture service uses `mediaProjection` and starts only after the Android consent
   prompt.
9. **Target SDK.** Google Play requires a recent target API level for new apps and updates.
   The project uses `targetSdk 36`; raise it when Play's requirement moves.
10. **Testing and release.** Upload the AAB to **Internal testing** first, install from the
    Play link on a test device, check the connection and screen sharing, then promote to
    Closed testing and Production.

## 4. Optional: fastlane supply

The metadata folder follows the fastlane layout, so you can upload listing texts and graphics
with a Play Developer API service account JSON:

```bash
fastlane supply \
  --package_name com.prodesk.student \
  --aab android/app/build/outputs/bundle/release/app-release.aab \
  --json_key /path/to/play-service-account.json \
  --metadata_path android/fastlane/metadata/android \
  --track internal
```

## 5. Release checklist

- [ ] Bump `versionCode` and `versionName` in `android/app/build.gradle`.
- [ ] Update `changelogs/<versionCode>.txt` in both locales.
- [ ] Build and verify `app-release.aab` is signed with the upload key.
- [ ] Install the bundle on a device and test: connect, announcements, chat, shared download
      and upload, assignment submit, screen sharing consent, teacher screen view.
- [ ] Upload to Internal testing, review the pre-launch report, then promote.
