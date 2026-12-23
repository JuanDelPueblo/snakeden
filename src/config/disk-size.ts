/** The sizes of disks count in thousands, as on the label of a disk. All numbers here are in bytes. */
const gigabyte = 1e9;
const units: Record<string, number> = {
  ...{ GB: gigabyte, TB: 1000 * gigabyte },
  // Older files have these, and their disks keep every byte.
  ...{ GiB: 2 ** 30, TiB: 2 ** 40 },
};

export const diskSizes = {
  is: (text: string) => /^[1-9]\d{0,5}(GB|TB|GiB|TiB)$/.test(text),
  hint: 'Write it like "32GB".',
};

/** Such as "32GB", as `diskSizes` allows it. */
export const readDiskSize = (text: string) =>
  Number.parseInt(text) * units[text.replace(/^\d+/, "")]!;

/** For machine.toml. Rounded up, so that no disk ever gets smaller by this. */
export const diskSizeText = (bytes: number) => `${wholeGigabytes(bytes)}GB`;

/** The fewest gigabytes that have room for it. */
export const wholeGigabytes = (bytes: number) => Math.ceil(bytes / gigabyte);

/** Such as 32, or 34.4 for a disk with 32 GiB. */
export const gigabytes = (bytes: number) =>
  Math.round(bytes / (gigabyte / 10)) / 10;

export const describeDiskSize = (bytes: number) => `${gigabytes(bytes)} GB`;

/** The same, but never less than there is. For a sentence that says why a smaller number is too small. */
export const describeLeastSize = (bytes: number) =>
  // Less than a block of ZFS isn't worth a digit.
  `${Math.ceil((bytes - 2 ** 20) / (gigabyte / 10)) / 10} GB`;

export const fromGigabytes = (count: number) => count * gigabyte;
