import type { BackupItem, BackupTarget, Level } from "@/core/types.ts";

/** How serious the worst of its problems is. Undefined when all is well. */
export function targetLevel({ problems }: BackupTarget): Level | undefined {
  if (problems.length === 0) return undefined;
  return problems.some(({ kind }) => kind === "damaged")
    ? "critical"
    : "warning";
}

/** Whether somebody should look at an item, because a part of what they have could be lost. */
export const isUnprotected = ({ copies, isLeftOut, problem }: BackupItem) =>
  !isLeftOut && (problem !== undefined || !copies.some(({ at }) => at));

/** Without letters that look like others, because somebody may have to type it one day. */
const letters = "abcdefghjkmnpqrstuvwxyz23456789";

/** A new password for backups, with more than 128 bits. */
export function newPassword(): string {
  const one = (): string => {
    const [byte = 0] = crypto.getRandomValues(new Uint8Array(1));
    // Taking the rest of a division would make some letters more likely than others.
    const limit = 256 - (256 % letters.length);
    return byte < limit ? letters[byte % letters.length]! : one();
  };
  return Array.from({ length: 7 }, () =>
    Array.from({ length: 4 }, one).join(""),
  ).join("-");
}

export const targetName = (id: string) => id.slice(id.indexOf("/") + 1);
