import { isMap, isPair, isScalar, isSeq, Scalar, YAMLMap } from "yaml";
import { itemsOf, pairsOf, portOf, textOf } from "./compose-parts.ts";
import { type Change, folderFor } from "./shared.ts";
import type { Template } from "./template.ts";
import {
  addLabels,
  collectionAt,
  networksOf,
  parse,
  setEntry,
  write,
} from "./yaml-text.ts";

/**
 * Makes the service that people open reachable for Traefik, and says how the app appears. Its port goes
 * away, because nobody needs it anymore.
 */
export function exposeOwn(
  compose: string,
  { name, opens }: { name: string; opens?: Template["opens"] },
): { compose: string; isInHostNetwork: boolean; changes: Change[] } {
  const document = parse(compose);
  const root = document.contents as unknown as YAMLMap;
  const services = root.get("services", true) as unknown as YAMLMap;
  const changes: Change[] = [];
  const target = (opens?.service ?? textOf(services.items[0]?.key)) as string;
  const service = services.get(target, true) as unknown as YAMLMap;
  const isInHostNetwork = textOf(service.get("network_mode", true)) === "host";

  const labels = service.get("labels", true) as unknown;
  const hasName = [
    ...pairsOf(labels).map(([key]) => key),
    ...itemsOf(labels).map((one) => textOf(one) ?? ""),
  ].some((one) => one.startsWith("homepage.name"));
  if (!hasName) {
    addLabels(service, {
      "homepage.name": name,
      // Most apps have a picture with their name there. The others get a letter.
      "homepage.icon": `${folderFor(name)}.png`,
    });
  }
  if (!opens || isInHostNetwork) {
    return { compose: write(document), isInHostNetwork, changes };
  }

  const ports = service.get("ports", true) as unknown;
  if (isSeq(ports)) {
    const closed: string[] = [];
    ports.items = ports.items.filter((entry) => {
      const { container, protocol, published } = portOf(entry);
      if (container !== opens.port || protocol !== "tcp") return true;
      closed.push(published ?? String(container));
      return false;
    });
    if (closed.length > 0) {
      changes.push({
        what: `The machine doesn't open port ${closed.join(", ")}.`,
        why: "People open the app at its address instead.",
      });
    }
    if (ports.items.length === 0) service.delete("ports");
  }
  const own = networksOf(service);
  setEntry(own, "proxy", new Scalar(null));
  const isPlain = own.items.every(
    (one) => isPair(one) && isScalar(one.value) && one.value.value === null,
  );
  if (isPlain) {
    const list = document.createNode(own.items.map(({ key }) => textOf(key)));
    service.set("networks", list);
  } else service.set("networks", own);
  const networks = collectionAt(root, "networks", () => new YAMLMap());
  const shared = new YAMLMap();
  setEntry(shared, "external", new Scalar("true"));
  if (isMap(networks)) setEntry(networks, "proxy", shared);
  return { compose: write(document), isInHostNetwork, changes };
}
