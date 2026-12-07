// Imported first by main.tsx, so it runs before any other module of the page:
// an invite link's secret leaves the address bar before other code can read it.

import { takeJoinLinkFromAddress } from "./joinLink";

takeJoinLinkFromAddress(window.location, window.history);
