import { networkName, RouterAuthError, type RouterDevice } from './router';
import { secretSavedAt } from './secret';
import type { Store } from './store';

export interface RouterStatus {
  configured: boolean;
  lastSync: number | null;
  lastError: string | null;
  devices: number;
}

export interface SyncResult { ok: boolean; devices?: number; error?: string }

/**
 * Periodically copies the router's Device Table into the store.
 * If the router rejects the saved password, it stops trying until a new password is saved,
 * so a wrong password can never trigger repeated failed sign-ins.
 */
export class RouterSync {
  private lastSync: number | null = null;
  private lastError: string | null = null;
  private deviceCount = 0;
  private rejectedPasswordSavedAt: number | null = null;
  private inFlight: Promise<SyncResult> | null = null;

  constructor(
    private readonly client: { devices(forceLogin?: boolean): Promise<RouterDevice[]> },
    private readonly store: Store,
    private readonly passwordFile: string,
    private readonly networks: Record<string, string>,
  ) {}

  status(): RouterStatus {
    return { configured: secretSavedAt(this.passwordFile) !== null, lastSync: this.lastSync, lastError: this.lastError, devices: this.deviceCount };
  }

  /** @param forceLogin sign in even if the router already treats this PC as signed in (verifies the password). */
  sync(forceLogin = false): Promise<SyncResult> {
    if (!this.inFlight) this.inFlight = this.run(forceLogin).finally(() => { this.inFlight = null; });
    return this.inFlight;
  }

  private async run(forceLogin: boolean): Promise<SyncResult> {
    const savedAt = secretSavedAt(this.passwordFile);
    if (savedAt === null) {
      this.lastError = null;
      return { ok: false, error: 'No router password saved yet.' };
    }
    if (savedAt === this.rejectedPasswordSavedAt) {
      return { ok: false, error: this.lastError ?? 'The router did not accept the saved password.' };
    }
    try {
      const list = await this.client.devices(forceLogin);
      this.store.saveRouterDevices(list.map((d) => ({ ...d, network: networkName(d.connection, d.medium, this.networks) })));
      this.lastSync = Date.now();
      this.lastError = null;
      this.deviceCount = list.filter((d) => d.active).length;
      return { ok: true, devices: this.deviceCount };
    } catch (e) {
      if (e instanceof RouterAuthError) {
        this.rejectedPasswordSavedAt = savedAt;
        this.lastError = 'The router did not accept the saved password. Save it again to retry.';
      } else {
        this.lastError = `Couldn't reach the router: ${(e as Error).message}`;
      }
      return { ok: false, error: this.lastError };
    }
  }
}
