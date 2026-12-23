import { expect, test } from "bun:test";
import { bundleDemo } from "./bundle-demo.ts";

test("the den still fits into a browser", async () => {
  // Without a stand-in in src/demo/platform, this fails and names what the den has begun to use.
  const [script, styles] = await bundleDemo();
  expect(script.outputs).toHaveLength(1);
  expect(await styles.outputs[0]!.text()).toContain(".demo-bar");
}, 30_000);
