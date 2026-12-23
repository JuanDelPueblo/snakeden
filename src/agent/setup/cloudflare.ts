import { AgentProblem } from "../system.ts";

const cloudflareApi = "https://api.cloudflare.com/client/v4";
const patience = 20_000;

type Zone = { id: string; name: string };
export type DnsRecord = {
  id: string;
  type: string;
  content: string;
  proxied?: boolean;
};

const wanted =
  'It needs the permissions "Zone, DNS, Edit" and "Zone, Zone, Read" for this domain.';

/** The part of Cloudflare that setup needs: the zone of a domain, and the records of one name. */
export class Cloudflare {
  constructor(
    private readonly token: string,
    private readonly api = cloudflareApi,
  ) {}

  /** What is wrong with the token, or nothing. It changes nothing. */
  async problemWith(domain: string): Promise<string | undefined> {
    const zone = await this.zoneOf(domain);
    if ("problem" in zone) return zone.problem;
    const records = `/zones/${zone.id}/dns_records`;
    const { status } = await this.ask(`${records}?per_page=1`);
    // Without anything in it, this can't add a record. Cloudflare looks at the rights first.
    const tried =
      status === 200 ? (await this.ask(records, "POST", {})).status : status;
    if ([401, 403].includes(tried)) {
      return `The Cloudflare token can't change the DNS records of ${zone.name}. ${wanted}`;
    }
    return tried >= 500 ? strange(tried) : undefined;
  }

  /** What browsers are told about a name. */
  async recordsOf(name: string): Promise<DnsRecord[]> {
    const zone = await this.requireZone(name);
    const query = `/zones/${zone.id}/dns_records?per_page=100&name=${encodeURIComponent(name)}`;
    const { status, result } = await this.ask(query);
    if (status !== 200) throw new AgentProblem(strange(status));
    return (result as DnsRecord[]).filter(({ type }) =>
      ["A", "AAAA", "CNAME"].includes(type),
    );
  }

  /** Lets a name lead to one address and nowhere else. Other names stay as they are. */
  async point(name: string, address: string): Promise<void> {
    const zone = await this.requireZone(name);
    const path = `/zones/${zone.id}/dns_records`;
    const [first, ...others] = await this.recordsOf(name);
    // An A record can't be next to a CNAME, so these go first.
    for (const { id } of others) await this.must(`${path}/${id}`, "DELETE");
    const record = {
      ...{ type: "A", name, content: address, ttl: 1, proxied: false },
      comment: "SnakeDen",
    };
    if (first) await this.must(`${path}/${first.id}`, "PUT", record);
    else await this.must(path, "POST", record);
  }

  private async requireZone(name: string): Promise<Zone> {
    const zone = await this.zoneOf(name);
    if ("problem" in zone) throw new AgentProblem(zone.problem);
    return zone;
  }

  private async zoneOf(domain: string): Promise<Zone | { problem: string }> {
    const labels = domain.split(".");
    for (let start = 0; start < labels.length - 1; start++) {
      const name = labels.slice(start).join(".");
      const { status, result } = await this.ask(
        `/zones?name=${encodeURIComponent(name)}`,
      );
      if ([400, 401, 403].includes(status)) {
        return {
          problem:
            "Cloudflare doesn't accept the token. Copy it again, or create a new one.",
        };
      }
      if (status !== 200 || !Array.isArray(result)) {
        return { problem: strange(status) };
      }
      const [first] = result as { id: string; status: string }[];
      if (first && first.status !== "active") {
        return {
          problem: `Cloudflare doesn't manage ${name} yet. Open the domain at https://dash.cloudflare.com, and enter the two name servers that it shows where you have bought the domain. The change can take a day.`,
        };
      }
      if (first) return { id: first.id, name };
    }
    return {
      problem: `The Cloudflare token doesn't see the domain ${domain}. ${wanted}`,
    };
  }

  private async must(path: string, method: string, body?: object) {
    const { status } = await this.ask(path, method, body);
    if (status === 200) return;
    throw new AgentProblem(
      [401, 403].includes(status)
        ? `The Cloudflare token can't change DNS records. ${wanted}`
        : strange(status),
    );
  }

  private async ask(
    path: string,
    method = "GET",
    body?: object,
  ): Promise<{ status: number; result?: unknown }> {
    try {
      const response = await fetch(`${this.api}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(body && { "content-type": "application/json" }),
        },
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(patience),
      });
      const answer: unknown = await response.json().catch(() => null);
      return { status: response.status, result: Object(answer).result };
    } catch {
      throw new AgentProblem(
        `This machine can't reach Cloudflare at ${new URL(this.api).host}. Check its network and try again.`,
      );
    }
  }
}

const strange = (status: number) =>
  `Cloudflare has a problem and answered with ${status}. Try again later.`;
