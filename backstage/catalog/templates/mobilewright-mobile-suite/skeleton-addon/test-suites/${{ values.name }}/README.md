# ${{ values.name }}

${{ values.description }}

[Mobilewright](https://mobilewright.dev) mobile E2E suite for `${{ values.targetService }}` on **${{ values.platform }}**, device farm **${{ values.deviceFarm }}**.

## Quick start

```bash
npm install
npx mobilewright doctor           # checks Xcode / Android SDK / adb
ANDROID_APP_PATH=/path/to/your.apk npm test   # IOS_APP_PATH for iOS
npm run test:report               # opens the HTML report
```

Requires Node.js 22.12+. Mobilewright does not boot devices: start an emulator or
simulator (or plug in a device) before running locally.

## Writing tests

Tests live in `tests/*.spec.ts` and use a Playwright-style API:

```ts
await screen.getByLabel('Email').fill('user@example.com');
await screen.getByRole('button', { name: 'Sign In' }).tap();
await expect(screen.getByText('Welcome back')).toBeVisible();
```

`npm run codegen` records a test by tapping a live device.

## CI

CI skips each platform with a notice until it has an app to test: one built in CI,
or the `ANDROID_APP_PATH` / `IOS_APP_PATH` repository variable. See `docs/index.md`.
