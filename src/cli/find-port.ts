import net from "node:net";

function canListen(port: number, host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host }, () => {
      probe.close(() => resolve(true));
    });
  });
}

/**
 * Returns `preferred` when free, otherwise the next free port (plan §12.2:
 * pick an available port automatically on conflict).
 */
export async function findAvailablePort(
  preferred: number,
  host: string,
  attempts = 20,
): Promise<number> {
  for (let candidate = preferred; candidate < preferred + attempts; candidate += 1) {
    if (await canListen(candidate, host)) {
      return candidate;
    }
  }
  throw new Error(`no free port found in range ${preferred}-${preferred + attempts - 1}`);
}
