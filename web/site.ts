// Pages builds the public guide once. Serve those files here without moving the
// dashboard away from its enrolled browser devices and configured vault origin.
const pages = "https://energon-a-secas.github.io/envtrove";
const asset = /^\/(?:guide\.(?:css|js)|mark\.svg|family\/[\w.-]+|screens\/[\w-]+\.png)$/;

export default {
  async fetch(request: Request): Promise<Response> {
    const { pathname, search } = new URL(request.url);
    const { method } = request;
    if (method !== "GET" && method !== "HEAD") {
      return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    if (["/dashboard", "/dashboard/", "/dashboard/index.html"].includes(pathname)) {
      return Response.redirect(pages + "/dashboard/" + search, 302);
    }
    if (pathname === "/index.html") {
      return Response.redirect("https://envtrove.neorgon.org/" + search, 301);
    }

    const path = pathname === "/favicon.ico" ? "/mark.svg" : pathname;
    if (path !== "/" && !asset.test(path)) {
      return new Response("Page not found", { status: 404 });
    }
    // The walkthrough reads ?step locally. Never relay query strings, cookies,
    // authorization headers or request bodies to the static file host.
    const file = await fetch(pages + path, { method, redirect: "manual" });
    if (!file.ok) {
      return new Response("Guide unavailable", { status: file.status === 404 ? 404 : 502 });
    }
    const headers = new Headers();
    for (const name of ["Content-Type", "Cache-Control", "Last-Modified", "ETag"]) {
      const value = file.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Referrer-Policy", "no-referrer");
    return new Response(file.body, { headers });
  },
};
