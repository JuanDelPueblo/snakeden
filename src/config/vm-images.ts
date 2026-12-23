/**
 * The systems that a new VM can begin with. All are the official images for clouds, which set themselves up
 * at their first start. The list is here and not in Git, so nobody can make a machine download something
 * else by changing machine.toml.
 */
export type VmImage = {
  /** As machine.toml names it. */
  id: string;
  /** For people. */
  name: string;
  /** Where the image is. The newest one with this name counts. */
  folder: string;
  file: RegExp;
  /** The list with its checksum, in the same folder. */
  sums: string | RegExp;
  hash: "sha256" | "sha512";
  /** The smallest disk that it fits on. */
  minBytes: number;
};

const gib = 2 ** 30;

export const vmImages: VmImage[] = [
  {
    ...{ id: "debian-13", name: "Debian 13" },
    folder: "https://cloud.debian.org/images/cloud/trixie/latest/",
    file: /^debian-13-generic-amd64\.qcow2$/,
    ...{ sums: "SHA512SUMS", hash: "sha512" },
    minBytes: 3 * gib,
  },
  {
    ...{ id: "ubuntu-26.04", name: "Ubuntu 26.04" },
    folder: "https://cloud-images.ubuntu.com/releases/26.04/release/",
    file: /^ubuntu-26\.04-server-cloudimg-amd64\.img$/,
    ...{ sums: "SHA256SUMS", hash: "sha256" },
    minBytes: 4 * gib,
  },
  {
    ...{ id: "ubuntu-24.04", name: "Ubuntu 24.04" },
    folder: "https://cloud-images.ubuntu.com/releases/24.04/release/",
    file: /^ubuntu-24\.04-server-cloudimg-amd64\.img$/,
    ...{ sums: "SHA256SUMS", hash: "sha256" },
    minBytes: 4 * gib,
  },
  {
    ...{ id: "almalinux-10", name: "AlmaLinux 10" },
    folder: "https://repo.almalinux.org/almalinux/10/cloud/x86_64/images/",
    file: /^AlmaLinux-10-GenericCloud-latest\.x86_64\.qcow2$/,
    ...{ sums: "CHECKSUM", hash: "sha256" },
    minBytes: 10 * gib,
  },
  {
    ...{ id: "fedora-44", name: "Fedora 44" },
    folder:
      "https://dl.fedoraproject.org/pub/fedora/linux/releases/44/Cloud/x86_64/images/",
    file: /^Fedora-Cloud-Base-Generic-44-[\d.]+\.x86_64\.qcow2$/,
    ...{ sums: /Fedora-Cloud-44-[\d.]+-x86_64-CHECKSUM/, hash: "sha256" },
    minBytes: 5 * gib,
  },
];

export const findImage = (id: string | undefined) =>
  vmImages.find((one) => one.id === id);
