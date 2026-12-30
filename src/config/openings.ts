import type { App } from "./app.ts";
import type { PublishedPort } from "./compose.ts";
import type { OpenPort } from "./ports.ts";

/** A port of the machine that visitors from outside of Tailscale may use. */
export type Opening = OpenPort & {
  /** The address of the machine that it is for. Missing for all of them. */
  address?: string;
};

export const isOnlyForMachine = (address: string | undefined) =>
  address !== undefined && (address.startsWith("127.") || address === "::1");

/** Whether `ports` in app.toml lets visitors to what a container listens on. */
export const isOpen = (ports: OpenPort[], { container }: PublishedPort) =>
  ports.some(
    (open) =>
      open.protocol === container.protocol &&
      open.from <= container.from &&
      container.to <= open.to,
  );

/** Ports of the machine that lead to an app without a word about it in app.toml. */
export type Closing = Opening | { isRandom: true };

/**
 * What a firewall that lets in everything else has to keep closed for an app. Docker itself opens each
 * published port to everybody.
 */
export function closingsOf({ settings, compose }: App): Closing[] {
  return (compose?.services ?? [])
    .flatMap(({ ports }) => ports)
    .filter(
      (one) => !isOpen(settings.ports, one) && !isOnlyForMachine(one.address),
    )
    .map(({ address, published, container }) =>
      published
        ? {
            ...{ ...published, protocol: container.protocol },
            ...(address && { address }),
          }
        : { isRandom: true },
    );
}

/**
 * What the firewall has to let in for an app. `ports` in app.toml has the number in the container, and the
 * firewall gets the one that visitors use. The number in the container alone says nothing about the app:
 * many listen on 80.
 */
export function openingsOf({ settings, compose }: App): Opening[] {
  const services = compose?.services ?? [];
  const all = services.flatMap(({ ports }) => ports);
  const found = all
    .filter((one) => isOpen(settings.ports, one))
    .flatMap(({ address, published, container }): Opening[] =>
      published && !isOnlyForMachine(address)
        ? [
            {
              ...{ ...published, protocol: container.protocol },
              ...(address && { address }),
            },
          ]
        : [],
    );
  // In the network of the machine, nothing changes the number.
  const isInHostNetwork = services.some((one) => one.networkMode === "host");
  const direct = settings.ports.filter(
    (port) => !all.some((one) => isOpen([port], one)),
  );
  const openings = [...found, ...(isInHostNetwork ? direct : [])];
  return [
    ...new Map(openings.map((one) => [JSON.stringify(one), one])).values(),
  ];
}
