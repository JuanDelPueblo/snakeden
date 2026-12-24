/** As Incus writes it, for VMs and for builds. */
export const memorySizes = {
  is: (text: string) => /^[1-9]\d{0,6}(MiB|GiB)$/.test(text),
  hint: 'Write it like "16GiB" or "512MiB".',
};

/** In MiB, for a text that `memorySizes` allows. */
export const readMemory = (text: string): number =>
  Number.parseInt(text) * (text.endsWith("GiB") ? 1024 : 1);
