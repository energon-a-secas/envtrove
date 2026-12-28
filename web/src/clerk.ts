// Loads Clerk's own browser bundle from the instance's Frontend API, only when a publishable key
// is configured. Nothing from Clerk loads otherwise.
declare global {
  interface Window {
    Clerk?: any;
  }
}

export function frontendApi(publishableKey: string): string {
  const m = /^pk_(test|live)_(.+)$/.exec(publishableKey.trim());
  if (!m) throw new Error("that is not a Clerk publishable key");
  return atob(m[2]).replace(/\$$/, "");
}

let loading: Promise<any> | null = null;
export function loadClerk(publishableKey: string): Promise<any> {
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = `https://${frontendApi(publishableKey)}/npm/@clerk/clerk-js@5/dist/clerk.browser.js`;
    s.async = true;
    s.crossOrigin = "anonymous";
    s.dataset.clerkPublishableKey = publishableKey;
    s.onload = async () => {
      try {
        await window.Clerk.load();
        resolve(window.Clerk);
      } catch (e) {
        reject(e);
      }
    };
    s.onerror = () => reject(new Error("could not load Clerk; check the publishable key and the page's CSP"));
    document.head.appendChild(s);
  });
  loading.catch(() => (loading = null)); // so that "Retry" asks again
  return loading;
}
/** Whether this page has asked for Clerk. A page has one Clerk at most: another key, or none, needs a reload. */
export const clerkAsked = () => !!document.querySelector("script[data-clerk-publishable-key]");

/** A Convex token from the "convex" JWT template, or null when signed out. */
export async function clerkToken(): Promise<string | null> {
  const c = window.Clerk;
  if (!c?.session) return null;
  return c.session.getToken({ template: "convex" });
}
