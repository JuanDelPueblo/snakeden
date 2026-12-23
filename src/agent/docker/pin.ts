import type { Run } from "../run.ts";
import { AgentProblem } from "../system.ts";

/**
 * Downloads an image, and adds its digest to its name. A tag can lead to something else tomorrow, but a
 * digest can't. An image that only exists on this machine may have none.
 */
export async function pinImage(run: Run, image: string): Promise<string> {
  if (image.includes("@")) return image;
  const { code } = await run(["docker", "pull", "--quiet", image], {
    timeoutMs: 60 * 60_000,
  });
  const found = await run([
    ...["docker", "image", "inspect", "--format"],
    ...["{{json .RepoDigests}}", image],
  ]);
  if (found.code !== 0) {
    throw new AgentProblem(
      `This machine can't download ${image}. Check its network and try again.`,
    );
  }
  const name = image.replace(/:[^:/]+$/, "");
  const digests = (JSON.parse(found.out) as string[] | null) ?? [];
  const own = digests.find((one) => one.startsWith(`${name}@`));
  // Built here, so nobody else knows its digest.
  return own && code === 0 ? `${image}@${own.split("@")[1]}` : image;
}
