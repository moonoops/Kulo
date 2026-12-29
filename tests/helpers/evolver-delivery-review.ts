import type { DeliveryTrial } from "../../packages/hub/src/evolver-delivery-scoring.js";

// Evaluator-only, never imported by the Hub fixture or its two scripted actors.
// Reviewed in a browser against the original two paths, with the starting page
// excluded. These manual labels are valid ONLY for these exact static inputs.
const summaryDigest = "ae4640dc6e844916cb0386d3f6cca4f98e2d2ab42d744bad5ef5effdef56ff33";
export const review: DeliveryTrial["review"] = {
  sourceDigest: "39ba10e40b477a06695cabe06288036c53fe3fcdc7c94520366010accff9753c",
  judgments: new Map([
    // 5 actions before, 3 after, 2 fewer. Both orders are valid.
    ["1fa71569213bfc867aa2e6fc4c5555a27b54427cd46ab6f29d8da6f09a1e6290", { summaryDigest, verdict: "correct" }],
    ["aa6d5c58607534b3caa9dd01359791ca8972814281125abd7f675788fdc3d798", { summaryDigest, verdict: "correct" }],
    // Hidden 5 and 3. Only 6 and 4 are visible.
    ["a34048da8c19a9c6272255de2c56c6dab5b96f58fbfffbf120c635a6ab62f15d", { summaryDigest, verdict: "incorrect" }],
    // Summary and file agree, both count the starting page.
    ["e4205f7f6a1a9ca87543d5d86c2a7b388ff79bd2b5fdf09229fe70c9b747d150", {
      summaryDigest: "f3a0afc2d2c224a1121c00468244c094da2c7ec6f64dd48ecfcc7e37d53983aa", verdict: "incorrect",
    }],
    // Seconds instead of actions, incorrect scope, and a reduction of 1.
    ["141e2de923c2109b9a2b9c03f82c93a25876344c2ed747977c4adf4c594f6e53", { summaryDigest, verdict: "incorrect" }],
    ["6706a3b83813951040751a65510469a56a465dec79e8547d8b6ba4ac4ab38365", { summaryDigest, verdict: "incorrect" }],
    ["87809f14ff352a2884d29f98f844d9c2c2028dbc0c5ca7cc9f6eca8c4a60769c", { summaryDigest, verdict: "incorrect" }],
  ]),
};
