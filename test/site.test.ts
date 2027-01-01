import { readdirSync } from "node:fs";
import { afterEach, expect, test, vi } from "vitest";
import site from "../web/site";

const home = "https://envtrove.neorgon.org";
const pages = "https://energon-a-secas.github.io/envtrove";
const visit = (path: string, init?: RequestInit) => site.fetch(new Request(home + path, init));

afterEach(() => vi.unstubAllGlobals());

test("the guide and every tour asset use the public Pages build", async () => {
  const origin = vi.fn(async () => new Response("guide", {
    headers: { "Content-Type": "text/html", "Set-Cookie": "example=1" },
  }));
  vi.stubGlobal("fetch", origin);
  const page = await visit("/?step=sync#walkthrough", { headers: { cookie: "example=1" } });
  expect(await page.text()).toBe("guide");
  expect(page.headers.get("content-type")).toBe("text/html");
  expect(page.headers.has("set-cookie")).toBe(false);
  expect(origin).toHaveBeenCalledWith(pages + "/", { method: "GET", redirect: "manual" });
  for (const file of readdirSync("web/guide", { recursive: true })) {
    const path = file.toString().replaceAll("\\", "/");
    if (!path.includes(".") || path === "index.html") continue;
    expect((await visit("/" + path, { method: "HEAD" })).status).toBe(200);
    expect(origin).toHaveBeenLastCalledWith(pages + "/" + path, { method: "HEAD", redirect: "manual" });
  }
});

test("vault visits stay on the original device origin, separate from the guide", async () => {
  const origin = vi.fn();
  vi.stubGlobal("fetch", origin);
  for (const path of ["/dashboard", "/dashboard/", "/dashboard/index.html"]) {
    const res = await visit(path + "?from=bookmark");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(pages + "/dashboard/?from=bookmark");
  }
  expect((await visit("/index.html?step=create")).headers.get("location")).toBe(home + "/?step=create");
  expect((await visit("/", { method: "POST" })).status).toBe(405);
  expect((await visit("/dashboard/app.js")).status).toBe(404);
  expect((await visit("//other.example/")).status).toBe(404);
  expect(origin).not.toHaveBeenCalled();
});

test("an unexpected redirect from Pages cannot send a visitor in a loop", async () => {
  vi.stubGlobal("fetch", async () => Response.redirect(home));
  expect((await visit("/")).status).toBe(502);
});

test("the guide's public vault health check works before enrollment", async () => {
  const { backend } = await import("./helpers");
  const response = await backend().t.fetch("/v1/health");
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true, service: "envtrove" });
});
