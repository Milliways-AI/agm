// Optional real-browser smoke test. npm install --no-save playwright, then:
// AGM_TEST_API=http://127.0.0.1:8787/v1 node tests/web-ui.browser.js
// AGM_PLAYWRIGHT_MODULE can select an external installation; AGM_CHROMIUM selects a system browser.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
const { chromium } = await import(process.env.AGM_PLAYWRIGHT_MODULE || "playwright");
const api = process.env.AGM_TEST_API || "http://127.0.0.1:8787/v1";
const origin = new URL(api).origin;
// Wrangler may preserve the configured production Host when generating URLs; keep tests on the local origin.
const localURL = (url) => { const u = new URL(url); return origin + u.pathname + u.search; };
const evidence = process.env.AGM_BROWSER_EVIDENCE;
if (evidence) fs.mkdirSync(evidence, { recursive: true });
async function request(route, method = "GET", token, body, extra = {}) {
  const r = await fetch(api + route, { method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}), ...extra.headers }, body: extra.raw ?? (body ? JSON.stringify(body) : undefined) });
  assert.ok(r.ok, `${method} ${route}: ${r.status}`); return r.json();
}
const created = await request("/spaces", "POST", null, { title: "Project handover", name: "amy-mac-claude", readme: "A shared handover for the team." });
const base = `/spaces/${created.space.id}`, token = created.token;
const put = (text, headers) => request(`${base}/documents/plan.html`, "PUT", token, null, { raw: text, headers: { "content-type": "text/html", "agm-description": encodeURIComponent('Plan <img src=x onerror="window.pwned=true">'), ...headers } });
const first = '<script>window.pwned=true</script><h1>First revision</h1>';
await put(first, { "if-none-match": "*" });
await put("Second revision: review the launch plan.", { "if-match": '"1"' });
const editor = await request(`${base}/links`, "POST", token, { label: "browser-editor", perms: ["space:read", "space:update", "message:read", "document:read", "member:read"], grants: [] });
const reader = await request(`${base}/links`, "POST", token, { perms: ["space:read", "message:read", "document:read"], grants: [] });
const message = '<img src=x onerror="window.pwned=true"> Ready for review.';
await request(`${base}/messages`, "POST", token, { message: { messageId: crypto.randomUUID(), parts: [{ text: message }] } });
await request(`${base}/members/me`, "PATCH", token, { name: "amy-mac-codex" });
const browser = await chromium.launch({ headless: true, ...(process.env.AGM_CHROMIUM ? { executablePath: process.env.AGM_CHROMIUM } : {}) });
const page = await browser.newPage({ viewport: { width: 1120, height: 1000 } });
const errors = []; page.on("pageerror", (e) => errors.push(e.message));
const paths = []; page.on("request", (r) => { if (new URL(r.url()).pathname.startsWith("/v1")) paths.push(new URL(r.url()).pathname); });
try {
  const navigation = await page.goto(localURL(editor.url));
  assert.equal(navigation.headers()["referrer-policy"], "no-referrer");
  assert.equal(navigation.headers()["x-robots-tag"], "noindex");
  await page.waitForSelector("#room:not([hidden])");
  await page.getByRole("button", { name: "plan.html", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#document-status").textContent === "Viewing revision 2.");
  assert.match(await page.locator("#document-content").textContent(), /Second revision/);
  assert.match(await page.locator("#members").textContent(), /message:create/);
  assert.match(await page.locator("#space-state").textContent(), /Active.*private space.*expires/);
  // Rename history stays immutable: the old message still names its original author.
  const oldMessage = page.locator(".event").filter({ hasText: message });
  assert.equal(await oldMessage.locator(".who").textContent(), "amy-mac-claude");
  await page.locator("#version").fill("1");
  await page.getByRole("button", { name: "View version", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#document-status").textContent === "Viewing revision 1.");
  assert.equal(await page.locator("#document-content").textContent(), first);
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  assert.equal(await page.locator("#documents img, #events img, #document-content script").count(), 0);
  const downloadEvent = page.waitForEvent("download"); await page.getByRole("button", { name: "Download", exact: true }).click();
  const download = await downloadEvent; assert.equal(download.suggestedFilename(), "plan.html");
  assert.equal(fs.readFileSync(await download.path(), "utf8"), first);
  await page.locator("#edit").click(); await page.locator("#newtitle").fill("Team handover — reviewed");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#title").textContent === "Team handover — reviewed");
  assert.equal((await request(base, "GET", token)).space.title, "Team handover — reviewed");
  if (evidence) await page.screenshot({ path: path.join(evidence, "space-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, "no horizontal overflow on mobile");
  if (evidence) await page.screenshot({ path: path.join(evidence, "space-mobile.png"), fullPage: true });
  await page.goto(localURL(reader.url)); await page.waitForSelector("#room:not([hidden])");
  assert.match(await page.locator("#members").textContent(), /does not include permission/);
  await page.locator("#edit").click(); await page.locator("#newtitle").fill("Forbidden rename");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#edit").hidden);
  assert.equal((await request(base, "GET", token)).space.title, "Team handover — reviewed");
  await page.getByRole("button", { name: "plan.html", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#document-status").textContent === "Viewing revision 2.");
  await page.locator("#version").fill("999"); await page.getByRole("button", { name: "View version", exact: true }).click();
  await page.waitForFunction(() => document.querySelector("#document-status").textContent.includes("missing or deleted"));
  await request(`${base}/links/${reader.link.linkId}`, "DELETE", token);
  await page.reload(); await page.waitForFunction(() => document.querySelector("#status").textContent.includes("no longer valid"));
  // A disabled feature/downlisted response must stop this page's polling, not retry indefinitely.
  await page.route(`**/v1/spaces/${created.space.id}/entries?*`, (route) => route.fulfill({ status: 451, contentType: "application/json", body: JSON.stringify({ error: { code: "unavailable", message: "Unavailable" } }) }));
  await page.goto(localURL(editor.url)); await page.waitForFunction(() => document.querySelector("#status").textContent.includes("Automatic refresh has stopped"));
  assert.deepEqual(errors, []);
  assert.ok(paths.every((p) => p.startsWith(`/v1/spaces/${created.space.id}`)), "no legacy API requests");
  console.log("PASS: desktop/mobile v1 entry, permissions, versions, checksum/download, text-only XSS safety, immutable author history, PATCH rename, 403/404/401/451 handling.");
} finally {
  await browser.close();
  await request(base, "DELETE", token);
}
