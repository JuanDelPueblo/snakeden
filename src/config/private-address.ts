const ranges = [
  /^10\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.168\./,
  // Unique local addresses, the same for IPv6.
  /^f[cd][0-9a-f]{2}:/i,
];

/** Whether an address only leads somewhere inside of a network, as those at home do. */
export const isPrivateAddress = (address: string): boolean =>
  ranges.some((one) => one.test(address));
