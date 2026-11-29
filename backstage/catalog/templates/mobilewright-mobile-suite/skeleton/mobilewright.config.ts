import { defineConfig } from 'mobilewright';
{%- if values.deviceFarm === 'mobile-next' %}
import { MobileNextDriver } from '@mobilewright/driver-mobilenext';
{%- endif %}

// The app under test, one build per platform (.apk for Android, .app/.ipa for
// iOS). Only your team can build it, so it comes from the environment; APP_PATH
// is accepted as a fallback for single-platform suites. Leave both unset to
// test an app that is already installed on the device.
const ANDROID_APP_PATH = process.env.ANDROID_APP_PATH || process.env.APP_PATH || undefined;
const IOS_APP_PATH = process.env.IOS_APP_PATH || process.env.APP_PATH || undefined;

export default defineConfig({
  bundleId: process.env.BUNDLE_ID ?? '${{ values.bundleId }}',
  testDir: './tests',
  timeout: 60_000,
  retries: process.env.CI ? 1 : 0,
  forbidOnly: !!process.env.CI,
  viewTree: 'on-failure',
  // html → mobilewright-report/ (open with `npx mobilewright show-report`),
  // junit → reports/junit.xml for CI test summaries.
  reporter: [['list'], ['html'], ['junit', { outputFile: 'reports/junit.xml' }]],
{%- if values.deviceFarm === 'mobile-next' %}
  // Reads MOBILENEXT_API_KEY from the environment.
  driver: new MobileNextDriver(),
{%- endif %}
  projects: [
{%- if values.platform !== 'ios' %}
    {
      name: 'android',
      use: {
        platform: 'android',
{%- if values.deviceFarm === 'local-emulator' %}
        deviceType: 'emulator',
{%- else %}
        deviceType: 'real',
        deviceName: /Pixel/,
{%- endif %}
        installApps: ANDROID_APP_PATH,
      },
    },
{%- endif %}
{%- if values.platform !== 'android' %}
    {
      name: 'ios',
      use: {
        platform: 'ios',
        deviceName: /iPhone/,
{%- if values.deviceFarm === 'local-emulator' %}
        deviceType: 'simulator',
{%- else %}
        deviceType: 'real',
{%- endif %}
        installApps: IOS_APP_PATH,
      },
    },
{%- endif %}
  ],
});
