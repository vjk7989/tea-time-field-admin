// T1.6: officer accounts page (create, deactivate, reactivate, reset password).
import { expect, test } from "@playwright/test";
import { axeClean, loginAs, noHorizontalScroll, shot } from "./helpers";

const PW = "Field@2468xx";

/** "Add officer" opens the form in a Sheet; Escape closes it (the rest of the page is inert while it is open). */
const openForm = (page: import("@playwright/test").Page) => page.getByRole("button", { name: "Add officer" }).click();
const closeForm = (page: import("@playwright/test").Page) => page.keyboard.press("Escape");

async function fill(page: import("@playwright/test").Page, o: { name?: string; hq?: string; user: string; pw?: string }) {
  await page.getByLabel("Full name").fill(o.name ?? "Rahul Hegde");
  await page.getByLabel("HQ").fill(o.hq ?? "Bengaluru");
  await page.getByLabel("Username").fill(o.user);
  await page.getByLabel("Temporary password").fill(o.pw ?? PW);
}

test.describe("layout", () => {
  test("New officer card: labelled fields, 2 columns at 1280, 1 at 375, axe clean", async ({ page }) => {
    await loginAs(page);
    await page.goto("/employees");
    await expect(page.getByRole("heading", { level: 1, name: "Employees" })).toBeVisible();
    await openForm(page);
    await expect(page.getByRole("heading", { name: "New officer" })).toBeVisible();
    for (const l of ["Full name", "HQ", "Username", "Temporary password"]) await expect(page.getByLabel(l)).toBeVisible();
    const name = await page.getByLabel("Full name").boundingBox();
    const hq = await page.getByLabel("HQ").boundingBox();
    if (page.viewportSize()!.width >= 1280) expect(Math.abs(name!.y - hq!.y)).toBeLessThan(2);
    else expect(hq!.y).toBeGreaterThan(name!.y + name!.height - 1);
    await expect(page.getByLabel("Temporary password")).toHaveAttribute("type", "password");
    await noHorizontalScroll(page);
    await axeClean(page);
    await shot(page, "employees");
  });
});

test.describe("accounts (shared fake state: desktop project only, serial)", () => {
  test.describe.configure({ mode: "serial" });
  test.beforeEach(({}, info) => test.skip(info.project.name !== "desktop", "stateful: one project"));

  test("create, duplicate, validation, deactivate, reactivate, reset", async ({ page }) => {
    await loginAs(page);
    await page.goto("/employees");
    await openForm(page);

    await fill(page, { user: "Rahul.H" });
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Officer rahul.h created." })).toBeVisible();
    await expect(page.getByLabel("Temporary password")).toHaveValue("");
    await expect(page.getByLabel("Username")).toHaveValue("");
    await closeForm(page);
    const row = page.locator("tr").filter({ hasText: "rahul.h" });
    await expect(row.getByText("Active")).toBeVisible();

    await openForm(page);

    await fill(page, { user: "RAHUL.h" });
    await page.getByRole("button", { name: "Create" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Username already taken" })).toBeVisible();
    expect(await page.content()).not.toContain(PW);

    await page.getByLabel("Full name").fill("   ");
    await page.getByLabel("Temporary password").fill(PW);
    await page.getByRole("button", { name: "Create" }).click(); // blocked by `required` / trimmed on the server
    await closeForm(page);
    await expect(page.locator("tr").filter({ hasText: "rahul.h" })).toHaveCount(1);

    await row.getByRole("button", { name: /Manage/ }).click();
    const md = page.getByRole("dialog");
    await md.getByRole("button", { name: /Deactivate/ }).click();
    await expect(row.getByText("Inactive")).toBeVisible();
    await md.getByRole("button", { name: /Reactivate/ }).click();
    await expect(row.getByText("Active", { exact: true })).toBeVisible();

    await md.getByLabel(/New password for rahul.h/).fill("short");
    await md.getByRole("button", { name: "Reset password" }).click(); // minLength blocks it in the browser
    await md.getByLabel(/New password for rahul.h/).fill("Another-pass-99");
    await md.getByRole("button", { name: "Reset password" }).click();
    await expect(md.getByRole("status").filter({ hasText: "Password updated." })).toBeVisible();
    expect(await page.content()).not.toContain("Another-pass-99");
  });
});
