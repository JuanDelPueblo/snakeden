import { expect, test } from "bun:test";
import { homeUrlOf, hostBelow, whyTooClose } from "./below-den.ts";

test("a den at the top of a domain would share its login with other sites", () => {
  const hosts = [
    ...["photos.example.com", "home.den.example.com", "myden.example.com"],
  ];
  const find = (main: string) => hostBelow(main, `home.${main}`, hosts);
  expect(find("den.example.com")).toBeUndefined();
  expect(find("example.com")).toBe("photos.example.com");
});

test("an address below the den is only a problem with a home den", () => {
  const url = homeUrlOf(new URL("https://den.example.com"));
  const home = { url, appId: "", machineId: "", connected: true, machines: [] };
  const hosts = ["home.den.example.com", "photos.den.example.com"];
  expect(whyTooClose({ role: "main" }, hosts)).toBeUndefined();
  expect(
    whyTooClose({ role: "main", home }, hosts.slice(0, 1)),
  ).toBeUndefined();
  expect(whyTooClose({ role: "main", home }, hosts)).toStartWith(
    "photos.den.example.com is below den.example.com. Browsers would send",
  );
});
