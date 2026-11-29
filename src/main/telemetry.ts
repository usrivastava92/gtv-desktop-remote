import { randomUUID } from 'node:crypto';

import type { AppPreferences } from '../shared/preferences';
import { sanitizeError, validateSafeError, type SafeError } from '../shared/telemetry';

export interface UsageEvent {
  name: 'first_activation' | 'activity_day' | 'provider_used_day' | 'reporting_disabled';
  family?: 'google_tv' | 'apple_tv' | 'fire_tv';
}
export interface ReportingAdapter<T> {
  send(event: T): void | Promise<void>;
  stop(finalEvent?: T): void | Promise<void>;
}
export interface UsageSuppression {
  first: boolean;
  day: string;
  families: string[];
  installationId?: string;
}
export interface TelemetryOptions {
  usage?: (installationId: string) => Promise<ReportingAdapter<UsageEvent>>;
  errors?: () => Promise<ReportingAdapter<SafeError>>;
  loadUsage: () => Promise<UsageSuppression | null>;
  saveUsage: (state: UsageSuppression) => Promise<void>;
  now?: () => number;
}
/** Accept the old ledger without resetting its first/day/provider suppression. */
export function parseUsageSuppression(input: unknown): UsageSuppression | null {
  if (!input || typeof input !== 'object') return null;
  const value = input as Partial<UsageSuppression>;
  if (
    typeof value.first !== 'boolean' ||
    typeof value.day !== 'string' ||
    (value.day !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(value.day)) ||
    !Array.isArray(value.families)
  )
    return null;
  return {
    first: value.first,
    day: value.day,
    families: value.families
      .filter((item) => ['activity', 'google_tv', 'apple_tv', 'fire_tv'].includes(item))
      .slice(0, 4),
    ...(typeof value.installationId === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      value.installationId
    )
      ? { installationId: value.installationId }
      : {}),
  };
}
// Zero pre-init backlog, one pending initialization per stream, 10 errors/minute, no retries.
export class TelemetryController {
  private usage: ReportingAdapter<UsageEvent> | null = null;
  private errors: ReportingAdapter<SafeError> | null = null;
  private usageConsent = false;
  private errorConsent = false;
  private usageGeneration = 0;
  private errorGeneration = 0;
  private usageStarting = false;
  private errorStarting = false;
  private suppression: UsageSuppression | null = null;
  private usageWrites = 0;
  private usageDay = Number.NaN;
  private errorWindow = 0;
  private errorCount = 0;
  private readonly now: () => number;
  constructor(private readonly options: TelemetryOptions) {
    this.now = options.now ?? Date.now;
  }
  configure(preferences: Pick<AppPreferences, 'usageReporting' | 'errorReporting'>): void {
    try {
      if (preferences.usageReporting !== this.usageConsent) {
        this.usageConsent = preferences.usageReporting;
        this.usageGeneration++;
        if (!this.usageConsent) {
          const adapter = this.usage;
          this.usage = null;
          this.suppression = null;
          this.stop(adapter, { name: 'reporting_disabled' });
        }
      }
      if (preferences.errorReporting !== this.errorConsent) {
        this.errorConsent = preferences.errorReporting;
        this.errorGeneration++;
        this.errorCount = 0;
        if (!this.errorConsent) {
          this.stop(this.errors);
          this.errors = null;
        }
      }
      this.startUsage();
      this.startErrors();
    } catch {
      /* Reporting never changes application outcomes. */
    }
  }
  private startUsage(): void {
    const create = this.options.usage;
    if (!this.usageConsent || this.usage || this.usageStarting || !create) return;
    this.usageStarting = true;
    const generation = this.usageGeneration;
    void Promise.resolve()
      .then(async () => {
        const state = (await this.options.loadUsage()) ?? { first: false, day: '', families: [] };
        if (!this.usageConsent || generation !== this.usageGeneration) return;
        if (!state.installationId) {
          // A new identity must not inherit another installation's suppression ledger.
          state.first = false;
          state.day = '';
          state.families = [];
          state.installationId = randomUUID();
          await this.options.saveUsage({ ...state, families: [...state.families] });
          if (generation !== this.usageGeneration) return;
        }
        const adapter = await create(state.installationId);
        if (generation !== this.usageGeneration) {
          this.stop(adapter);
          return;
        }
        this.suppression = state;
        this.usageDay = Number.NaN;
        this.usage = adapter;
        this.activity();
      })
      .catch(() => {
        /* Initialization failure intentionally drops reporting. */
      })
      .finally(() => {
        this.usageStarting = false;
        // A consent transition during init may start a fresh generation; failures do not retry.
        if (this.usageConsent && generation !== this.usageGeneration) this.startUsage();
      });
  }
  private startErrors(): void {
    const create = this.options.errors;
    if (!this.errorConsent || this.errors || this.errorStarting || !create) return;
    this.errorStarting = true;
    const generation = this.errorGeneration;
    void Promise.resolve()
      .then(() => create())
      .then((adapter) => {
        if (!this.errorConsent || generation !== this.errorGeneration) this.stop(adapter);
        else this.errors = adapter;
      })
      .catch(() => {
        /* Initialization failure intentionally drops reporting. */
      })
      .finally(() => {
        this.errorStarting = false;
        if (this.errorConsent && generation !== this.errorGeneration) this.startErrors();
      });
  }
  activity(family?: UsageEvent['family']): void {
    try {
      if (!this.usageConsent || !this.usage || !this.suppression || this.usageWrites >= 4) return;
      const state = this.suppression;
      const now = this.now();
      const utcDay = Math.floor(now / 86400000);
      if (utcDay !== this.usageDay) {
        const day = new Date(now).toISOString().slice(0, 10);
        if (state.day !== day) {
          state.day = day;
          state.families = [];
        }
        this.usageDay = utcDay;
      }
      // Repeated successful commands normally stop here without Date/string/event allocations.
      if (
        state.first &&
        state.families.includes('activity') &&
        (!family || state.families.includes(family))
      )
        return;
      const events: UsageEvent[] = [];
      if (!state.first) {
        state.first = true;
        events.push({ name: 'first_activation' });
      }
      if (!state.families.includes('activity')) {
        state.families.push('activity');
        events.push({ name: 'activity_day' });
      }
      if (
        family &&
        ['google_tv', 'apple_tv', 'fire_tv'].includes(family) &&
        !state.families.includes(family)
      ) {
        state.families.push(family);
        events.push({ name: 'provider_used_day', family });
      }
      if (!events.length) return;
      // Persist suppression, never payloads; failed writes fail closed to prevent duplicate storms.
      const generation = this.usageGeneration;
      const snapshot = { ...state, families: [...state.families] };
      this.usageWrites++;
      void Promise.resolve()
        .then(() => this.options.saveUsage(snapshot))
        .then(async () => {
          // A small bounded burst, not a queue: await each request so startup never
          // deterministically loses an event to the transport's two-request cap.
          for (const event of events) {
            if (!this.usageConsent || generation !== this.usageGeneration || !this.usage) return;
            await this.usage.send(event);
          }
        })
        .catch(() => {
          /* Failed suppression writes intentionally lose events. */
        })
        .finally(() => {
          this.usageWrites--;
        });
    } catch {
      /* Clock/storage errors only lose telemetry. */
    }
  }
  error(error: unknown, process: SafeError['process'] = 'main'): void {
    if (!this.errorConsent || !this.errors) return;
    this.report(sanitizeError(error, process));
  }
  report(input: unknown): void {
    try {
      if (!this.errorConsent || !this.errors) return;
      const event = validateSafeError(input);
      if (!event) return;
      const minute = Math.floor(this.now() / 60000);
      if (minute !== this.errorWindow) {
        this.errorWindow = minute;
        this.errorCount = 0;
      }
      if (this.errorCount >= 10) return;
      this.errorCount++;
      this.send(this.errors, event);
    } catch {
      /* Malformed IPC or SDK failures cannot escape. */
    }
  }
  shutdown(): void {
    // A normal quit is not an explicit Settings opt-out.
    this.usageConsent = false;
    this.errorConsent = false;
    this.usageGeneration++;
    this.errorGeneration++;
    const usage = this.usage;
    const errors = this.errors;
    this.usage = null;
    this.errors = null;
    this.suppression = null;
    this.stop(usage);
    this.stop(errors);
  }
  private send<T>(adapter: ReportingAdapter<T>, event: T): void {
    try {
      void Promise.resolve(adapter.send(event)).catch(() => {
        /* Best-effort delivery has no retries. */
      });
    } catch {
      /* Sync SDK throw. */
    }
  }
  private stop<T>(adapter: ReportingAdapter<T> | null, finalEvent?: T): void {
    try {
      if (adapter)
        void Promise.resolve(adapter.stop(finalEvent)).catch(() => {
          /* Shutdown failure cannot escape. */
        });
    } catch {
      /* Sync shutdown throw. */
    }
  }
}
