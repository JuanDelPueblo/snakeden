/** Says what is wrong with the certificate of a system, if that is why a request failed. */
export function certificateProblem(
  system: string,
  /** Of the error that `fetch` throws. */
  code: unknown,
): string | undefined {
  if (typeof code !== "string" || !/CERT|SIGN|ISSUER/.test(code)) {
    return undefined;
  }
  if (code === "CERT_HAS_EXPIRED") {
    return `The certificate of ${system} has expired. Renew it.`;
  }
  if (code === "CERT_NOT_YET_VALID") {
    return `The certificate of ${system} isn't valid yet. Check the clock of the machine that SnakeDen runs on.`;
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") {
    return `The certificate of ${system} belongs to another address. Use the address that it was made for.`;
  }
  return `The certificate of ${system} isn't trusted. If it comes from an authority of your own, set NODE_EXTRA_CA_CERTS to a file with the certificate of that authority.`;
}
