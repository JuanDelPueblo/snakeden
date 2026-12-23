import { expect, test } from "bun:test";
import { certificateProblem } from "./certificates.ts";

test("a certificate that isn't valid yet points to the clock, not to its authority", () => {
  expect(certificateProblem("GitHub", "CERT_NOT_YET_VALID")).toBe(
    "The certificate of GitHub isn't valid yet. Check the clock of the machine that SnakeDen runs on.",
  );
  expect(certificateProblem("GitHub", "DEPTH_ZERO_SELF_SIGNED_CERT")).toContain(
    "NODE_EXTRA_CA_CERTS",
  );
});
