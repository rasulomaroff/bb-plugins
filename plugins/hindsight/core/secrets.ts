import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { serverIdSchema } from "../shared/types.js";

/**
 * Per-server API key storage under `<pluginDataDir>/files/secrets/<serverId>.key`.
 *
 * Uses BB's `bb.storage.experimental_directory()` (0700), writing each key to
 * its own 0600 file so credentials never enter SQLite, logs, or frontend RPCs,
 * and BB automatically snapshots/restores them on updates and removes them on
 * uninstall.
 */

export interface ServerSecretStore {
  getApiKey(serverId: string): string;
  hasApiKey(serverId: string): boolean;
  setApiKey(serverId: string, apiKey: string): void;
  deleteApiKey(serverId: string): void;
}

export function createServerSecretStore(baseDir: string): ServerSecretStore {
  const secretsDir = path.join(baseDir, "secrets");

  function keyPathFor(serverId: string): string {
    const validated = serverIdSchema.parse(serverId);
    return path.join(secretsDir, `${validated}.key`);
  }

  return {
    getApiKey(serverId: string): string {
      const filePath = keyPathFor(serverId);
      if (!existsSync(filePath)) return "";
      try {
        return readFileSync(filePath, "utf8").trim();
      } catch {
        return "";
      }
    },

    hasApiKey(serverId: string): boolean {
      return this.getApiKey(serverId).length > 0;
    },

    setApiKey(serverId: string, apiKey: string): void {
      const trimmed = apiKey.trim();
      const filePath = keyPathFor(serverId);
      if (!trimmed) {
        if (existsSync(filePath)) {
          rmSync(filePath, { force: true });
        }
        return;
      }
      mkdirSync(secretsDir, { recursive: true, mode: 0o700 });
      writeFileSync(filePath, trimmed, { encoding: "utf8", mode: 0o600 });
      try {
        chmodSync(filePath, 0o600);
      } catch {
        // Ignore on filesystems that don't support POSIX chmod.
      }
    },

    deleteApiKey(serverId: string): void {
      const filePath = keyPathFor(serverId);
      if (existsSync(filePath)) {
        rmSync(filePath, { force: true });
      }
    },
  };
}
