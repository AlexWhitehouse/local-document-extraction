import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { networkInterfaces } from "node:os";

export function isMachineAddress(value: string) {
  return Boolean(isIP(value)) || /^(?=.{1,253}$)[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(value);
}

export function interfaceAddresses() {
  return Object.entries(networkInterfaces()).flatMap(([name, addresses]) =>
    (addresses ?? []).map(({ address, internal }) => ({ name, address, internal })),
  );
}

export function detectedMachineAddress() {
  const interfaces = interfaceAddresses();

  return interfaces.find(({ address, internal }) => !internal && isIP(address) === 4)?.address ??
    interfaces.find(({ address, internal }) => !internal && !address.toLowerCase().startsWith("fe80:"))?.address ??
    "127.0.0.1";
}

export function addressWithPort(address: string, port: number | string) {
  return `${isIP(address) === 6 ? `[${address}]` : address}:${port}`;
}

export function normalizedIp(address: string) {
  if (address.startsWith("::ffff:") && isIP(address.slice(7)) === 4) return address.slice(7);

  return isIP(address) === 6 ? new URL(`http://[${address}]`).hostname.slice(1, -1) : address;
}

export async function localMachineAddress(address: string) {
  const addresses = new Set(interfaceAddresses().map(({ address }) => normalizedIp(address)));

  if (address === "0.0.0.0" || address === "::") return address;

  const candidates = isIP(address) ? [{ address }] : await lookup(address, { all: true }).catch(() => []);

  return candidates.map((candidate) => normalizedIp(candidate.address)).find((candidate) => addresses.has(candidate));
}

export async function missingMachineAddresses(addresses: string[]) {
  const checks = await Promise.all([...new Set(addresses)].map(async (address) => ({
    address, available: await localMachineAddress(address),
  })));

  return checks.flatMap(({ address, available }) => available ? [] : [address]);
}

export async function waitForMachineAddresses(
  addresses: string[], timeoutMs = 60_000, missingAddresses = missingMachineAddresses,
) {
  const deadline = performance.now() + timeoutMs;

  for (;;) {
    const missing = await missingAddresses(addresses);

    if (!missing.length) return;

    if (performance.now() >= deadline) throw new Error(`Configured local addresses are missing: ${missing.join(", ")}.`);
    await Bun.sleep(500);
  }
}
