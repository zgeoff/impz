# Dashboard

impd serves the browser app from the folder that `IMP_DASHBOARD_DIR` names. The
[dashboard design](../../../../../docs/design/features/dashboard.md) defines the pages and what they
promise.

The files hold no data, so they need no credential. The app is a client of the public API like any
other, and signs in through [sign-in](../sign-in/DESIGN.md).

A path that names no file gets the shell, because the app has routes of its own. A missing file
under `assets/` gets a 404 in its place: its name holds a hash, so it belongs to an older build, and
a browser would run the shell's HTML as a script.
