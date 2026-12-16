// Clerk is optional and only used by the web dashboard. Set CLERK_JWT_ISSUER_DOMAIN (your Clerk
// Frontend API URL) and ENVTROVE_CLERK_SUBJECT (your Clerk user id) on the deployment to require
// your sign-in, in addition to the browser's own device key. The JWT template must be named "convex".
// Without Clerk, set CLERK_JWT_ISSUER_DOMAIN to an empty string: Convex refuses to deploy an auth
// config that reads an unset variable (process.env has no `has` trap there, so it cannot be probed).
const domain = process.env.CLERK_JWT_ISSUER_DOMAIN;

export default {
  providers: domain ? [{ domain, applicationID: "convex" }] : [],
};
