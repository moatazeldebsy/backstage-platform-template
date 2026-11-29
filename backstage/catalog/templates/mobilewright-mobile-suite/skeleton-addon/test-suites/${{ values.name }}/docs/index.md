# ${{ values.name }}

${{ values.description }}

## Overview

[Mobilewright](https://mobilewright.dev) mobile E2E suite for **${{ values.targetService }}**.

- **Platform:** ${{ values.platform }}
- **App id:** `${{ values.bundleId }}`
- **Device farm:** ${{ values.deviceFarm }}

## Running locally

```bash
npm install
ANDROID_APP_PATH=app.apk IOS_APP_PATH=App.app npm test   # all projects
npx mobilewright test --project android        # one platform
npm run test:report
```

Mobilewright does not boot devices. Start an emulator or simulator first, or
connect a device; `npx mobilewright devices` lists what it can see.

## CI

Each platform runs once CI has an app for it, and is skipped with a
*"Mobile tests skipped"* notice until then.
{%- if values.androidBuildCommand or values.iosBuildCommand %}

CI builds the app from this repository before testing:
{%- if values.androidBuildCommand %}
- Android: `${{ values.androidBuildCommand }}` → `${{ values.androidAppPath }}`
{%- endif %}
{%- if values.iosBuildCommand and values.deviceFarm === 'local-emulator' %}
- iOS (simulator): `${{ values.iosBuildCommand }}` → `${{ values.iosAppPath }}`
{%- endif %}
{%- endif %}

To supply a prebuilt app instead, set the repository variable (*Settings → Secrets
and variables → Actions → Variables*) to its path or URL: **`ANDROID_APP_PATH`**
(`.apk`) or **`IOS_APP_PATH`** (`.app`/`.zip` simulator build{% if values.deviceFarm === 'mobile-next' %}, or a signed `.ipa` for real devices{% endif %}).
A single-platform suite also accepts `APP_PATH`.
{%- if values.deviceFarm === 'mobile-next' %}

Add the `MOBILENEXT_API_KEY` repository secret.
{%- else %}

Android runs on an emulator booted on `ubuntu-latest`, and iOS on a simulator on
`macos-latest`.
{%- endif %}

The HTML report (`mobilewright-report/`) and JUnit XML (`reports/`) are uploaded
as workflow artifacts, even when tests fail.

## Adding tests

Add `.spec.ts` files under `tests/`. See the
[Mobilewright docs](https://mobilewright.dev/docs/) for locators and assertions.
