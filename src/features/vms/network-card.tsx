import { CableIcon, UnplugIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Vm, VmNetwork, VmTraffic } from "@/core/types.ts";
import { CopyText } from "@/web/components/copy-text.tsx";
import { Fact } from "@/web/components/facts.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { useLoad } from "@/web/live.ts";
import { networkName, networkNote, otherName, trafficWords } from "./words.ts";

/** How a VM is connected, and where others reach it. */
export function NetworkCard({
  vm,
  network,
  isOld,
}: {
  vm: Pick<Vm, "id" | "machineId" | "state">;
  network: VmNetwork;
  /** Nobody has heard from the machine for a while, so what moves isn't known. */
  isOld: boolean;
}) {
  const { cards, others, lastAddress } = network;
  const note = networkNote(vm, network);
  const moved = useLoad(vm.machineId)?.vms.find(({ id }) => id === vm.id);
  return (
    <SectionCard title="Network">
      <div className="flex flex-col gap-5">
        {cards.map((card) => (
          <Card
            key={card.mac}
            card={card}
            isOnly={cards.length === 1}
            traffic={
              isOld || vm.state !== "running"
                ? undefined
                : moved?.cards?.find(({ mac }) => mac === card.mac)
            }
          />
        ))}
        {others.map(({ name, addresses }) => (
          <div key={name}>
            <h3 className="mb-2 font-medium">{otherName(name)}</h3>
            <NetworkFacts>
              <Addresses addresses={addresses} />
            </NetworkFacts>
          </div>
        ))}
        {lastAddress && (
          <NetworkFacts>
            <Fact name="Last address">
              <CopyText what="Address">{lastAddress}</CopyText>
            </Fact>
          </NetworkFacts>
        )}
        {note && <p className="text-muted-foreground">{note}</p>}
      </div>
    </SectionCard>
  );
}

function Card({
  card,
  isOnly,
  traffic,
}: {
  card: VmNetwork["cards"][number];
  isOnly: boolean;
  traffic: VmTraffic | undefined;
}) {
  const { name, mac, isUp, addresses } = card;
  return (
    <div className="flex flex-col gap-3">
      {(!isOnly || isUp !== undefined) && (
        <div className="flex items-center justify-between gap-3">
          {!isOnly && <h3 className="font-medium">{name}</h3>}
          {isUp !== undefined && (
            <Connection isUp={isUp}>
              {isUp ? "Connected" : "Not connected"}
            </Connection>
          )}
        </div>
      )}
      <NetworkFacts>
        <Addresses addresses={addresses} />
        <Fact name="Connected to">{networkName(card)}</Fact>
        <Fact name="MAC address">
          <span className="whitespace-nowrap">
            <CopyText what="MAC address">{mac}</CopyText>
          </span>
        </Fact>
        {traffic && (
          <>
            <Fact name="Received">
              {trafficWords(traffic.receivedBytes, traffic.receivedPerSecond)}
            </Fact>
            <Fact name="Sent">
              {trafficWords(traffic.sentBytes, traffic.sentPerSecond)}
            </Fact>
          </>
        )}
      </NetworkFacts>
    </div>
  );
}

function Connection({
  isUp,
  children,
}: {
  isUp: boolean;
  children: ReactNode;
}) {
  const Icon = isUp ? CableIcon : UnplugIcon;
  return (
    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
      <Icon aria-hidden className={isUp ? "size-4 text-primary" : "size-4"} />
      {children}
    </span>
  );
}

function NetworkFacts({ children }: { children: ReactNode }) {
  return (
    <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,11.5rem),1fr))] gap-x-6 gap-y-3">
      {children}
    </dl>
  );
}

const Addresses = ({ addresses }: { addresses: string[] }) =>
  addresses.length > 0 && (
    <Fact name={addresses.length === 1 ? "Address" : "Addresses"}>
      <ul>
        {addresses.map((address) => (
          <li key={address}>
            <CopyText what="Address">{address}</CopyText>
          </li>
        ))}
      </ul>
    </Fact>
  );
