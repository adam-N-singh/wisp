// The Reach step of the end-to-end tests (run.mjs): Settings → Reach on a box whose phone channel
// was never linked says "Not linked." with the notice about the unofficial library, offers the
// choice of number with the recommended one picked and an enabled "Link WhatsApp", and shows no
// "Your phone" section. With no phone paired, the automation editor has no "Send the result to"
// choice. "Link WhatsApp" is never clicked: it would start the real worker and contact WhatsApp.

const NOTICE =
  "This uses WhatsApp's linked-devices feature through an unofficial library. WhatsApp can restrict accounts that use unofficial clients, and an update on their side can break it. A separate number for your bots limits the risk.";

export async function driveReach({ page, screenshot }) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.getByRole("button", { name: "Reach", exact: true }).click();
  await page.getByRole("heading", { name: "Reach", exact: true }).waitFor({ timeout: 10_000 });
  await page.getByText("Not linked.", { exact: true }).waitFor({ timeout: 10_000 });
  await page.getByText(NOTICE, { exact: true }).waitFor();
  const link = page.getByRole("button", { name: "Link WhatsApp", exact: true });
  if (!(await link.isEnabled())) throw new Error("Link WhatsApp is not enabled");
  if ((await page.getByRole("heading", { name: "Your phone", exact: true }).count()) !== 0) throw new Error("Your phone is shown before WhatsApp is linked");
  const recommended = page.getByRole("radio", { name: "A separate number for my bots (recommended)" });
  if (!(await recommended.isChecked())) throw new Error("the recommended number is not picked");
  if (await page.getByRole("radio", { name: "My own number: I'll message myself" }).isChecked()) throw new Error("both numbers are picked");
  await page.getByRole("heading", { name: "From your phone you can" }).waitFor();
  await page.getByText("list your bots", { exact: false }).waitFor();
  await screenshot("15-reach.png");
  await page.getByRole("button", { name: "Back", exact: true }).click();

  // No phone is paired, so an automation's editor (new or existing) doesn't ask where its result goes.
  await page.getByRole("tab", { name: "Automations" }).click();
  for (const open of [() => page.getByRole("button", { name: "New automation" }).click(), () => page.locator(".automation").filter({ hasText: "Daily check-in" }).getByRole("button", { name: "Edit" }).click()]) {
    await open();
    const form = page.locator(".automation-form");
    await form.getByText("Catch up missed runs").waitFor({ timeout: 10_000 });
    if ((await form.getByText("Send the result to").count()) !== 0) throw new Error("the automation editor asks where to send the result with no phone paired");
    await form.getByRole("button", { name: "Cancel", exact: true }).click();
    await form.waitFor({ state: "hidden", timeout: 5_000 });
  }
  await page.getByRole("tab", { name: "Overview" }).click();
}
