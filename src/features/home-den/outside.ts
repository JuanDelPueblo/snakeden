/** Always there, as far as anybody can tell. The push services of the devices come on top. */
const usual = ["https://github.com"];
const patienceMs = 10_000;

/** Whether anything outside of the home answers. Without that, a silent main den says nothing. */
export async function isOutsideThere(endpoints: string[]): Promise<boolean> {
  const origins = new Set([
    ...endpoints.flatMap((one) => URL.parse(one)?.origin ?? []),
    ...usual,
  ]);
  return await Promise.any(
    [...origins].map((origin) =>
      fetch(origin, {
        method: "HEAD",
        redirect: "manual",
        signal: AbortSignal.timeout(patienceMs),
      }),
    ),
  ).then(
    () => true,
    () => false,
  );
}
