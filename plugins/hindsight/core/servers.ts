import {
  formatBankRef,
  parseBankRef,
  type HindsightServerSummary,
} from "../shared/types.js";
import {
  createHindsightClient,
  HindsightClientError,
  type HindsightClient,
  type HindsightClientOptions,
} from "./client.js";
import type { ServerSecretStore } from "./secrets.js";
import type { HindsightStore, StoredServer } from "./store.js";

/**
 * Multi-server registry & smart BankRef resolver.
 *
 * Bridges SQLite server rows, 0600 per-server API keys, and Hindsight HTTP
 * clients so tools, `@` mentions, and RPC handlers route each `<serverId>/<bankId>`
 * (or bare `<bankId>` shorthand) to the right server transparently.
 */

export interface ResolvedBankTarget {
  server: StoredServer;
  bankId: string;
  bankRef: string;
}

export interface ServerRegistry {
  listServerSummaries(): HindsightServerSummary[];
  getServerSummary(serverId: string): HindsightServerSummary | null;
  getClientForServer(server: StoredServer, timeoutOverrideMs?: number): HindsightClient;
  /**
   * Resolve a `<serverId>/<bankId>` BankRef or bare `<bankId>` shorthand:
   * 1. Explicit `<serverId>/<bankId>`: looks up `serverId` directly.
   * 2. Bare `<bankId>`:
   *    - If the default server has this bank cached, uses the default server.
   *    - Else if exactly one server has this bank cached, routes uniquely to it.
   *    - Else falls back to the default server (allows targeting a brand-new or
   *      uncached bank ID on the primary server).
   */
  resolveBankTarget(rawRef: string): ResolvedBankTarget;
}

export interface ServerRegistryDeps {
  store: HindsightStore;
  secrets: ServerSecretStore;
  createClient?: (options: HindsightClientOptions) => HindsightClient;
}

export function createServerRegistry({
  store,
  secrets,
  createClient = createHindsightClient,
}: ServerRegistryDeps): ServerRegistry {
  function toSummary(server: StoredServer): HindsightServerSummary {
    return {
      id: server.id,
      name: server.name,
      apiUrl: server.apiUrl,
      pinnedBankId: server.pinnedBankId,
      hasApiKey: secrets.hasApiKey(server.id),
      timeoutMs: server.timeoutMs,
      isDefault: server.isDefault,
      isPrivate: server.isPrivate,
      connection: server.connection,
    };
  }

  return {
    listServerSummaries(): HindsightServerSummary[] {
      return store.listServers().map(toSummary);
    },

    getServerSummary(serverId: string): HindsightServerSummary | null {
      const server = store.getServer(serverId);
      return server ? toSummary(server) : null;
    },

    getClientForServer(server: StoredServer, timeoutOverrideMs?: number): HindsightClient {
      const apiKey = secrets.getApiKey(server.id);
      return createClient({
        apiUrl: server.apiUrl,
        apiKey: apiKey || undefined,
        timeoutMs: timeoutOverrideMs ?? server.timeoutMs,
      });
    },

    resolveBankTarget(rawRef: string): ResolvedBankTarget {
      const trimmed = rawRef.trim();
      if (!trimmed) {
        throw new HindsightClientError("Bank reference cannot be empty.");
      }

      const explicit = parseBankRef(trimmed);
      if (explicit) {
        const server = store.getServer(explicit.serverId);
        if (!server) {
          throw new HindsightClientError(
            `Hindsight server "${explicit.serverId}" is not configured.`,
          );
        }
        return {
          server,
          bankId: explicit.bankId,
          bankRef: formatBankRef(server.id, explicit.bankId),
        };
      }

      // Bare bankId shorthand: check default server first, then unique cache hit across servers.
      const defaultServer = store.getDefaultServer();
      if (!defaultServer) {
        throw new HindsightClientError(
          "No Hindsight server is configured. Add one in Settings → Plugins → Hindsight.",
        );
      }

      const matchingCached = store
        .getBanks()
        .filter((bank) => bank.bankId === trimmed);

      if (matchingCached.some((bank) => bank.serverId === defaultServer.id)) {
        return {
          server: defaultServer,
          bankId: trimmed,
          bankRef: formatBankRef(defaultServer.id, trimmed),
        };
      }

      if (matchingCached.length === 1) {
        const uniqueServer = store.getServer(matchingCached[0]!.serverId);
        if (uniqueServer) {
          return {
            server: uniqueServer,
            bankId: trimmed,
            bankRef: formatBankRef(uniqueServer.id, trimmed),
          };
        }
      }

      return {
        server: defaultServer,
        bankId: trimmed,
        bankRef: formatBankRef(defaultServer.id, trimmed),
      };
    },
  };
}
