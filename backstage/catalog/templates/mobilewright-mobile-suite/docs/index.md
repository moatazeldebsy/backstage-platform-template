# Mobilewright Mobile Test Suite

Scaffold a [Mobilewright](https://mobilewright.dev) mobile E2E suite for iOS and
Android. Mobilewright has a Playwright-style TypeScript API (`screen.getByRole(...)`,
`expect(...).toBeVisible()`), auto-waiting, and HTML/JUnit reports.

## How to use

1. Open Backstage → **Create**
2. Find **Mobilewright Mobile Test Suite** and click **Choose**
3. Pick the platform (Android, iOS or both), your app's bundle/package id, and a
   device farm, then click **Create**

## Device farms

| Option | Where tests run | Secrets |
|--------|-----------------|---------|
| Local emulator / simulator | Android emulator on `ubuntu-latest`, iOS simulator on `macos-latest` | none |
| Mobile Next Cloud | real devices | `MOBILENEXT_API_KEY` |

## After scaffolding: point it at your app

Each platform's tests need an app build. Until CI has one, it stays green and
shows a *"Mobile tests skipped"* notice instead of failing. There are two ways
to give it one:

- **Adding to an existing repo:** give the Android build command and output
  (e.g. `./gradlew assembleDebug` → `app/build/outputs/apk/debug/*.apk`) and/or
  the iOS simulator build command and output. CI then builds the app before
  testing. iOS builds run only with the local simulator, because real devices
  need a signed `.ipa`.
- **Any repo:** set the `ANDROID_APP_PATH` / `IOS_APP_PATH` repository variables
  to a prebuilt app's path or URL (`APP_PATH` works for a single platform).

For a cloud farm, also add its secrets.

## Mobilewright or Appium?

Pick Mobilewright for a Playwright-style API with no server to run (Node.js 22.12+).
Pick the **Appium Mobile Test Suite** if you need BrowserStack, Sauce Labs or
LambdaTest, or already have WebdriverIO tests. (BrowserStack's Mobilewright
driver, `@browserstack/mobilewright` 0.1.1, does not yet implement the driver
methods current Mobilewright calls, so this template does not offer it.)

## CLI

```bash
idp scaffold test-suite --type mobilewright --name my-app-e2e --service my-app \
  --platform both --bundle-id com.acme.myapp --device-farm local-emulator
```

## Source

Template definition: [`template.yaml`](../template.yaml)
