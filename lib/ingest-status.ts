/** Shape of ingest's GET /status, read by the web app's /api/status. */

/** Why a device publishing valid readings is being refused. */
export type RejectReason = "disabled" | "unregistered" | "registerFailed";

export type IngestStatus = {
  startedAt: number;
  uptimeS: number;
  mqtt: {
    connected: boolean;
    broker: string;
    topic: string;
    clientId: string;
    connects: number;
    disconnects: number;
    lastError: string | null;
    lastMessageAt: number | null;
  };
  messages: {
    received: number;
    accepted: number;
    rejected: {
      tooLarge: number;
      notJson: number;
      noDeviceId: number;
      notAllowed: number;
      badPayload: number;
    };
    lastRejection: string | null;
  };
  writer: {
    buffered: number;
    written: number;
    duplicates: number;
    dropped: number;
    flushes: number;
    errors: number;
    lastWriteAt: number | null;
    lastFlushMs: number | null;
    lastError: string | null;
  };
  packs: {
    enabled: number;
    autoRegister: boolean;
    /**
     * device_ids seen on the topic but not accepted.
     *
     * A device here is publishing valid readings that are being thrown
     * away, which is invisible from every other view: it has no pack row
     * to show, so the dashboard's pack list, the alerts and the offline
     * banners all stay silent. `reason` says which fix it needs —
     * "disabled" is one UPDATE, "unregistered" needs a row or the
     * auto-register env var, "registerFailed" is a database fault.
     */
    unknown: {
      deviceId: string;
      count: number;
      firstSeen: number;
      lastSeen: number;
      reason: RejectReason;
    }[];
    /**
     * What each gateway last said about itself, from the status topic.
     *
     * Empty for a pack on firmware older than 1.3.0, which says nothing
     * about itself at all.
     */
    gateways: {
      deviceId: string;
      at?: number;
      firmware?: string | null;
      link?: string | null;
      canInit?: boolean | null;
      bmsAgeMs?: number | null;
      canRecoveries?: number | null;
      canReboots?: number | null;
    }[];
  };
  /** WhatsApp alerts. Missing from an ingest older than the alerts feature. */
  alerts?: AlertStatus;
  /** Remote configuration. Missing from an ingest older than that feature. */
  config?: ConfigStatus;
};

export type ConfigStatus = {
  submitted: number;
  sent: number;
  applied: number;
  rejected: number;
  timedOut: number;
  failed: number;
  /** Requests still waiting on a device. */
  open: { id: number; deviceId: string; status: string; requestedAt: number }[];
};

export type AlertStatus = {
  /** ALERTS_ENABLED=true */
  enabled: boolean;
  /** Token, phone number id and recipients are all set. */
  configured: boolean;
  recipients: number;
  /** Messages sent (to at least one recipient), failed, and not sent (off, cooldown, cap). */
  sent: number;
  failed: number;
  suppressed: number;
  lastSentAt: number | null;
  lastError: string | null;
  /** Alerts given a 24 h cause analysis, and analyses that failed or timed out. */
  analysed: number;
  analysisFailed: number;
  /** Alerts raised right now. pack null = system. */
  active: { pack: string | null; condition: string; since: number; notified: boolean }[];
};

/** Shape of the web app's GET /api/status. */
export type Status = {
  ingest: IngestStatus | null;
  /** Why ingest could not be reached, when `ingest` is null. */
  ingestError: string | null;
  db: {
    ok: boolean;
    error: string | null;
    sizeBytes: number | null;
    readingsBytes: number | null;
  };
  staleAfterS: number;
};
