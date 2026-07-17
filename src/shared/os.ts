export const SUPPORTED_OS = ["darwin", "linux", "win32"] as const;

export type SupportedOs = (typeof SUPPORTED_OS)[number];

/**
 * Maps an arbitrary Node.js platform string onto the three OS families the
 * platform registry models. Unknown unixes fall back to "linux" path rules.
 */
export function toSupportedOs(platform: string): SupportedOs {
  if (platform === "darwin" || platform === "win32" || platform === "linux") {
    return platform;
  }
  return "linux";
}
