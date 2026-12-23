import { describe, expect, test } from "bun:test";
import {
  type Access,
  type AccessContext,
  accessOf,
  canAskForLogin,
  opensToEveryone,
  withAccess,
} from "./access.ts";

const context: AccessContext = {
  app: "photos",
  login: {
    ...{ app: "authelia", name: "Authelia", middleware: "authelia" },
    domain: "example.com",
  },
  middlewares: [
    { name: "authelia", kind: "forwardAuth" },
    { name: "safe-headers", kind: "headers" },
    { name: "password", kind: "basicAuth" },
  ],
};

const plain = `# The web address
http:
  routers:
    photos: # the only one
      rule: Host(\`photos.example.com\`) # people know it
      entryPoints:
        - websecure
      service: photos
  services:
    photos: { loadBalancer: { servers: [{ url: "http://photos:3000" }] } }
`;
const withList = (list: string) =>
  plain.replace("      service: photos\n", `      service: photos\n${list}`);
const block = withList(
  "      middlewares:\n        # Keep this\n        - safe-headers\n",
);

const files: Record<string, string> = {
  plain,
  "a list": block,
  "a short list": withList("      middlewares: ['safe-headers@file']\n"),
  "an indented dash": withList(
    "      middlewares:\n      -   safe-headers # so\n",
  ),
  "all in one line": `http: 
  routers: { photos: { rule: "Host(\`photos.example.com\`)", service: photos } }
  services: {}`,
  "several addresses": plain.replace(
    "  services:",
    "    more:\n      service: photos\n      rule: Host(`p.example.com`)\n  services:",
  ),
  "own middlewares": `${plain}  middlewares:
    # Mine
    photos-headers: { headers: { frameDeny: true } }
`,
  "breaks of Windows": plain.replaceAll("\n", "\r\n"),
  "no break at the end": plain.trimEnd(),
};
const all: Exclude<Access, "by-hand">[] = ["everyone", "login", "tailscale"];

describe.each(Object.entries(files))("%s", (_, text) => {
  test("goes from each access to each other one, and back to the same text", () => {
    expect(accessOf(text, context)).toBe("everyone");
    for (const first of all) {
      const one = withAccess(text, first, context)!;
      expect(accessOf(one, context)).toBe(first);
      for (const second of all) {
        const other = withAccess(one, second, context)!;
        expect(accessOf(other, context)).toBe(second);
        expect(withAccess(other, "everyone", context)).toBe(text);
      }
    }
  });

  test("keeps everything else", () => {
    const lines = text.split(/\r?\n/);
    const after = withAccess(text, "login", context)!.split(/\r?\n/);
    const isRewritten = (line: string) =>
      /middlewares: \[|routers: \{/.test(line);
    for (const line of lines) {
      if (!isRewritten(line)) expect(after).toContain(line);
    }
  });
});

test("the login comes before what else happens to a request", () => {
  expect(withAccess(block, "login", context)).toBe(
    block.replace(
      "        - safe-headers",
      "        - authelia\n        - safe-headers",
    ),
  );
  expect(withAccess(plain, "login", context)).toBe(
    plain.replace(
      "# people know it\n",
      "# people know it\n      middlewares: [authelia]\n",
    ),
  );
  expect(withAccess(plain, "tailscale", context)).toBe(
    `# The web address
http:
  middlewares:
    photos-tailscale:
      ipAllowList:
        sourceRange:
          - 100.64.0.0/10
          - fd7a:115c:a1e0::/48
${plain
  .replace("# The web address\nhttp:\n", "")
  .replace(
    "# people know it\n",
    "# people know it\n      middlewares: [photos-tailscale]\n",
  )}`,
  );
});

test.each([
  ["a password of Traefik", withList("      middlewares: [password]\n")],
  ["something unknown", withList("      middlewares: [strange]\n")],
  ["both", withList("      middlewares: [authelia, password]\n")],
  [
    "only some addresses",
    files["several addresses"]!.replace(
      "      service: photos\n",
      "      service: photos\n      middlewares: [authelia]\n",
    ),
  ],
  [
    "a rule about visitors",
    plain.replace("`) #", "`) && ClientIP(`192.0.2.1`) #"),
  ],
  [
    "an address without the web",
    `${plain}tcp:
  routers:
    mail: { rule: "HostSNI(\`*\`)", service: mail }
`,
  ],
  [
    "a UDP router",
    `${plain}udp:
  routers:
    game: { entryPoints: [game], service: game }
`,
  ],
  [
    "other ranges",
    withList("      middlewares: [office]\n") +
      "  middlewares: { office: { ipAllowList: { sourceRange: [192.0.2.0/24] } } }\n",
  ],
])("%s is set by hand, and nothing here changes it", (_, text) => {
  expect(accessOf(text, context)).toBe("by-hand");
  for (const access of all) {
    expect(withAccess(text, access, context)).toBeUndefined();
  }
});

test("the middleware of Traefik for Tailscale is used, and none of another app", () => {
  const ranges = ["100.64.0.0/10", "fd7a:115c:a1e0::/48"];
  const shared: AccessContext = {
    ...context,
    middlewares: [
      ...context.middlewares,
      { name: "films-tailscale", kind: "ipAllowList", ranges },
      { name: "tailnet-only", kind: "ipAllowList", ranges, isShared: true },
    ],
  };
  const text = withAccess(plain, "tailscale", shared)!;
  expect(text).toBe(
    plain.replace(
      "# people know it\n",
      "# people know it\n      middlewares: [tailnet-only]\n",
    ),
  );
  expect(accessOf(text, shared)).toBe("tailscale");
  expect(withAccess(text, "everyone", shared)).toBe(plain);
});

test("comments inside of a list stay, so a person has to change that one", () => {
  const list = withList(`      middlewares: [
        safe-headers, # for old browsers
      ]
`);
  expect(accessOf(list, context)).toBe("everyone");
  expect(withAccess(list, "login", context)).toBeUndefined();
  const named = withList("      middlewares: ['safe-headers']\n");
  expect(withAccess(named, "login", context)).toBeDefined();
});

test("a middleware that another app uses too stays when this one doesn't need it", () => {
  const lent: AccessContext = { ...context, isLent: true };
  const closed = withAccess(plain, "tailscale", lent)!;
  const open = withAccess(closed, "everyone", lent)!;
  expect(open).toContain("photos-tailscale:\n      ipAllowList:");
  expect(accessOf(open, lent)).toBe("everyone");
  // And it is used again instead of a second one.
  expect(withAccess(open, "tailscale", lent)).toBe(closed);
  expect(withAccess(closed, "everyone", context)).toBe(plain);
});

test("an unused middleware with that name that does something else stays", () => {
  const other = `${plain}  middlewares:
    photos-tailscale: { headers: { frameDeny: true } }
`;
  const behind = withAccess(other, "login", context)!;
  expect(behind).toContain("photos-tailscale: { headers");
  expect(withAccess(behind, "everyone", context)).toBe(other);
  expect(withAccess(other, "tailscale", context)).toBeUndefined();
});

test("only what lets in strangers is worth a question", () => {
  const behind = withAccess(plain, "login", context)!;
  const inside = withAccess(plain, "tailscale", context)!;
  expect(opensToEveryone(behind, plain, context)).toBe(true);
  expect(opensToEveryone(inside, plain, context)).toBe(true);
  expect(opensToEveryone(plain, plain, context)).toBe(false);
  expect(opensToEveryone(plain, behind, context)).toBe(false);
  const closed: AccessContext = { ...context, reach: "tailscale" };
  expect(opensToEveryone(behind, plain, closed)).toBe(false);
});

test("without a web address there's nothing to choose", () => {
  expect(accessOf("http: { middlewares: {} }", context)).toBeUndefined();
  expect(accessOf("http: [", context)).toBeUndefined();
});

test("a login is only for names below its own domain, and not for itself", () => {
  expect(canAskForLogin(plain, context)).toBe(true);
  const other = plain.replace("photos.example.com", "photos.example.org");
  expect(canAskForLogin(other, context)).toBe(false);
  expect(canAskForLogin(plain, { ...context, app: "authelia" })).toBe(false);
  expect(canAskForLogin(plain, { ...context, login: undefined })).toBe(false);
});
