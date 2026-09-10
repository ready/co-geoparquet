// The default theme, plus one component: the embedded demo viewer.
//
// A component rather than raw HTML in `viewer.md` because the iframe's `src` has to be
// computed — it depends on the site `base` (a project Pages deploy serves from `/co-geoparquet/`)
// and on whether `VIEWER_DEV_URL` redirected the viewer to `viewer/devserver.mjs`. Neither
// is knowable from markdown.

import DefaultTheme from "vitepress/theme";
import type { Theme } from "vitepress";
import ViewerFrame from "./ViewerFrame.vue";

export default {
  extends: DefaultTheme,
  enhanceApp({ app }) {
    app.component("ViewerFrame", ViewerFrame);
  },
} satisfies Theme;
