# Security policy

envtrove holds other people's secrets, so security reports get priority over everything else.

**Report privately.** Use GitHub's "Report a vulnerability" button on this repository (Security
tab). Please do not open a public issue for anything that could expose values, keys or the
recovery phrase.

In scope: anything that lets the Convex deployment, a network observer, another enrolled machine
after revocation, or a holder of only a Clerk or Convex credential read or forge a value; replay
or signature bypass on the HTTP actions; a CI token changing anything, or reading anything
outside its one environment of its one project; a browser device acting without the owner's Clerk
sign-in when `ENVTROVE_CLERK_SUBJECT` is set; script injection into the dashboard; values, keys or the recovery phrase reaching any log,
cache, inventory or error message.

Out of scope: malware already running as you on an enrolled machine; the server seeing variable
names and file paths (documented in the README).

Supported versions: the latest release only while the project is 0.x.
