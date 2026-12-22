/** What a person decides. `answers.ts` reads them from the environment, a file or a prompt. */
export type Answers = NewAnswers | JoinAnswers;

type Shared = {
  /** For example "Cloud server". Its folder in the config repo is `machineFolder(name)`. */
  machine: string;
  /** "owner/name" on GitHub, or the full address of a repository elsewhere. */
  repo: string;
  /** Reads and writes the config repo. */
  repoToken: string;
};

export type NewAnswers = Shared & {
  mode: "new";
  /** The den gets the name `den` below it. */
  domain: string;
  /** Only for a Traefik that setup installs. Any other one has certificates of its own. */
  cloudflareToken?: string;
  /** Who can open what runs here. */
  listen: "everyone" | "tailscale";
  /** Whether an existing Traefik and Komodo move into the config repo. Otherwise they are used as they are. */
  takeOver: boolean;
  /** The password of the den. Setup makes one when it is missing. */
  password?: string;
  /** An administrator of a Komodo that exists, if its own settings don't name one. */
  komodoAdmin?: string;
  /** The name that a Komodo that exists has for this machine, if it has several servers. */
  komodoServer?: string;
  /** Never asked. Only for another certificate authority, and for tests. */
  certificates: {
    /** The address of an ACME directory instead of Let's Encrypt. */
    acmeServer?: string;
    /** A file on the machine with the certificate that the ACME server itself uses. */
    acmeCa?: string;
    /** Instead of https://api.cloudflare.com/client/v4 */
    cloudflareApi?: string;
    /** "host:port" of the name servers that Traefik asks whether a record has arrived. */
    resolvers?: string;
  };
  /** Never asked. The versions that a new installation starts with, if not those in `layout.ts`. */
  versions: { komodo?: string };
};

export type JoinAnswers = Shared & {
  mode: "join";
  /** The address of the Komodo that exists. */
  komodoUrl: string;
  onboardingKey: string;
};

/** Everything a step may use. */
export type Setup<A extends Answers = NewAnswers> = {
  answers: A;
  /** /etc/snakeden. The same path inside the container and on the machine. */
  folder: string;
  /** The commit of SnakeDen that gets installed. */
  version: string;
  /** For example "Europe/Berlin". */
  timezone: string;
  host: Host;
  /** Tells the person what happens, in one line. */
  say: (line: string) => void;
};

/** The programs that setup runs: docker and git. Tests put a pretend one in its place. */
export type Host = {
  /** Never rejects because of the exit code. Never put a secret into `command`: every user can see it. */
  run: (
    command: string[],
    options?: {
      input?: string;
      environment?: Record<string, string>;
      /** Default 10 minutes */
      timeout?: number;
    },
  ) => Promise<{ code: number; out: string; error: string }>;
};

/** One thing that setup takes care of. It has no memory: `needed` looks at what is there. */
export type Step = {
  id: string;
  /** What the person sees while it runs, for example "Start Komodo". */
  title: string;
  /**
   * What it would change, a sentence for each thing, or nothing when it is done. While an earlier
   * step isn't done, it says what it will do after that. It never changes anything.
   */
  needed: () => Promise<string[]>;
  /** Does it. Can start from any state that an interrupted run leaves behind. */
  apply: () => Promise<void>;
};

/** What a check found. */
export type Finding = {
  /** A problem stops setup before it changes anything. */
  level: "problem" | "warning";
  /** What is wrong and the one thing to do. */
  text: string;
};

/** The parts below the den. */
export type Part = "traefik" | "komodo";

/** A part that is on the machine already. */
export type Existing = {
  part: Part;
  /** The name of the Compose project. Missing when Compose didn't make it. */
  project?: string;
  /** Whether it was started from the copy of the config repo in `folder`. */
  ours: boolean;
  /** The Compose files that the containers name. */
  files: string[];
  workingFolder?: string;
  services: ExistingService[];
};

export type ExistingService = {
  /** The name of the Compose service. */
  service: string;
  container: string;
  image: string;
  running: boolean;
};

/** What the den needs to know about Traefik, whether setup installed it or not. */
export type Proxy = {
  /** The entry point for HTTPS. */
  entrypoint: string;
  /** Missing when the entry point brings its certificate by itself. */
  resolver?: string;
  /** The Docker network in which it finds the apps. */
  network: string;
};

/** Where the den finds Komodo, whether setup installed it or not. */
export type KomodoPlace = {
  /** The container of Komodo Core. */
  core: string;
  /** Core's address as the den sees it, inside Docker. */
  url: string;
  /** The Docker network in which `url` works. */
  network: string;
};

export function machineFolder(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}
