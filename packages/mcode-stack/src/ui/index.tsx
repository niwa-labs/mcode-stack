/** UI module entry for `@niwa-labs/niwa-mcode-stack`. */

import type { UiModuleBundle } from "@niwa-labs/niwa/ui";

import { McodePrSectionScreen } from "./pr-section.tsx";
import { McodeReviewsScreen } from "./reviews.tsx";

export { McodeReviewsScreen, type McodeReviewsParams } from "./reviews.tsx";
export { McodePrSectionScreen, McodePrPanel, type McodePrParams } from "./pr-section.tsx";
export { ReviewPreparePanel } from "./prepare-panel.tsx";
export { ReviewDetailPanel } from "./review-detail.tsx";

const bundle: UiModuleBundle = {
  id: "mcode-stack",
  screens: {
    "mcode-stack.reviews": McodeReviewsScreen,
    "mcode-stack.pr": McodePrSectionScreen,
  },
};

export default bundle;
