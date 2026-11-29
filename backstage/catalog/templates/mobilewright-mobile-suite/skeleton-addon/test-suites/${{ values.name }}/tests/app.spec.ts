import { test, expect } from '@mobilewright/test';

test.describe('${{ values.targetService or values.name }} mobile smoke', () => {
  test('app launches and shows its first screen', async ({ screen }) => {
    // TODO: replace 'Welcome' with text that is really on your app's first screen.
    // Record selectors against a live device with `npx mobilewright codegen`.
    await expect(screen.getByText('Welcome')).toBeVisible();
  });
});
