/** Only numbers, as every version that is meant for everybody. */
export const plainVersion = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;

/** Whether `version` came before `other`. */
export function isOlder(version: string, other: string): boolean {
  const own = version.split(".").map(Number);
  const others = other.split(".").map(Number);
  const place = own.findIndex((part, index) => part !== others[index]);
  return place >= 0 && own[place]! < others[place]!;
}
