// The landing page's first import, a side-effect module, so it runs before
// any other module (the fonts, React, the page): an address at `/` with an
// app route or an invite secret in its fragment goes on to /app/ before other
// code can read it. It also listens for a fragment that arrives later (a
// link pasted or clicked in the same tab), which the browser applies without
// reloading the page.

import { startRedirects } from "./redirect";

startRedirects(window);
