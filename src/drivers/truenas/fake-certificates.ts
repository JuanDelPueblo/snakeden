import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type Certificate = { cert: string; key: string; sha256: string };

/** Makes a certificate for this computer with openssl, which every CI machine has. */
export function makeCertificate({
  signedBy,
  days = 2,
  authority = false,
  names = "DNS:localhost,IP:127.0.0.1",
}: {
  signedBy?: Certificate;
  days?: number;
  authority?: boolean;
  names?: string;
} = {}): Certificate {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-certificate-"));
  function openssl(...args: string[]): string {
    const result = Bun.spawnSync(["openssl", ...args], { cwd: folder });
    if (!result.success) throw new Error(result.stderr.toString());
    return result.stdout.toString();
  }

  try {
    const curve = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1"];
    const extensions = ["-addext", `subjectAltName=${names}`];
    if (authority)
      extensions.push("-addext", "basicConstraints=critical,CA:TRUE");
    const subject = `/CN=${crypto.randomUUID()}`;
    openssl(
      ...["req", ...curve, "-nodes", "-subj", subject, ...extensions],
      ...["-keyout", "own.key", "-out", "own.csr"],
    );
    let signer = ["-signkey", "own.key"];
    if (signedBy) {
      writeFileSync(join(folder, "ca.crt"), signedBy.cert);
      writeFileSync(join(folder, "ca.key"), signedBy.key);
      signer = ["-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial"];
    }
    openssl(
      ...["x509", "-req", "-in", "own.csr", "-out", "own.crt", ...signer],
      ...["-days", `${days}`, "-copy_extensions", "copy"],
    );
    // Newer versions of openssl refuse a certificate that ended before it began. With 0 days it ends
    // when it begins, so it has expired a second later.
    if (days === 0) Bun.sleepSync(1100);
    const print = openssl(
      ...["x509", "-in", "own.crt", "-noout", "-fingerprint", "-sha256"],
    );
    return {
      cert: readFileSync(join(folder, "own.crt"), "utf8"),
      key: readFileSync(join(folder, "own.key"), "utf8"),
      sha256: print.trim().split("=")[1] ?? "",
    };
  } finally {
    rmSync(folder, { recursive: true });
  }
}
