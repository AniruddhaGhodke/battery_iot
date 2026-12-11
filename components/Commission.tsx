"use client";

import { useState } from "react";

import type { ConfigurablePack } from "@/lib/config-data";

/** A request as this page cares about it: did the pack take the Wi-Fi or not. */
type Outcome = {
  id: number | null;
  status: string;
  error?: string | null;
};

const FINAL = new Set(["applied", "rejected", "timeout", "failed", "cancelled"]);

/**
 * Built for a phone held in one hand next to a battery, which is why it is
 * one screen with one button rather than the settings page's grid: the
 * person using it is standing in a plant room, not at a desk.
 */
export function Commission({ packs }: { packs: ConfigurablePack[] }) {
  const [deviceId, setDeviceId] = useState(packs[0]?.deviceId ?? "");
  const [ssid, setSsid] = useState("");
  const [password, setPassword] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const pack = packs.find((p) => p.deviceId === deviceId);
  const ready = !!deviceId && ssid.length > 0 && password.length >= 8 && !busy;

  async function send() {
    setBusy(true);
    setOutcome(null);
    try {
      const res = await fetch("/api/commission/wifi", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ device_id: deviceId, wifi_ssid: ssid, wifi_password: password }),
      });
      const json = (await res.json()) as Outcome & { error?: string };
      if (!res.ok) {
        setOutcome({ id: null, status: "failed", error: json.error ?? `HTTP ${res.status}` });
        return;
      }
      setOutcome(json);
      // The password is out of our hands now and is not stored anywhere, so
      // there is no reason to leave it sitting in the page either.
      setPassword("");
      if (json.id) void follow(json.id);
    } catch (e) {
      setOutcome({ id: null, status: "failed", error: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  /**
   * Watch the request until it settles.
   *
   * This takes a while by design: the pack has to leave the network it is
   * answering us on, join the new one, and reach the broker again before
   * the change is committed. Until then it is honestly undecided, and
   * saying so beats a spinner that implies something is stuck.
   */
  async function follow(id: number) {
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 3000));
      try {
        const res = await fetch("/api/config", { cache: "no-store" });
        if (!res.ok) continue;
        const rows = (await res.json()) as { requests?: { id: number; status: string; error: string | null }[] };
        const row = rows.requests?.find((r) => r.id === id);
        if (!row) continue;
        setOutcome({ id, status: row.status, error: row.error });
        if (FINAL.has(row.status)) return;
      } catch {
        // The dashboard may be briefly unreachable. Keep waiting: the pack
        // is the thing being watched, not the network between us and it.
      }
    }
  }

  return (
    <div className="space-y-4">
      <section className="rounded-xl border border-line bg-white p-4 shadow-sm">
        <h2 className="text-sm font-semibold text-ink">Which pack</h2>
        <select
          value={deviceId}
          onChange={(e) => setDeviceId(e.target.value)}
          className="mt-2 w-full rounded-lg border border-line bg-white px-3 py-2 text-base text-ink"
        >
          {packs.map((p) => (
            <option key={p.deviceId} value={p.deviceId}>
              {p.label ? `${p.label} (${p.deviceId})` : p.deviceId}
            </option>
          ))}
        </select>
        {pack && (
          <p className="mt-2 text-xs text-ink-3">
            {pack.site ? `${pack.site} · ` : ""}firmware {pack.firmwareVersion ?? "unknown"}
            {pack.deviceUid ? "" : " · no device UID yet, so a command cannot be addressed to it"}
          </p>
        )}
        {!packs.length && (
          <p className="mt-2 text-sm text-ink-2">
            No packs are enabled. A pack appears here once it has sent telemetry at least once.
          </p>
        )}
      </section>

      <section className="rounded-xl border border-line bg-white p-4 shadow-sm">
        <h2 className="text-sm font-semibold text-ink">The site&rsquo;s Wi-Fi</h2>
        <p className="mt-1 text-xs text-ink-3">
          Type it exactly as the router has it. Network names are case-sensitive:{" "}
          <span className="font-medium text-ink-2">Nath_Bsnl</span> and{" "}
          <span className="font-medium text-ink-2">NATH_BSNL</span> are different networks, and a
          wrong one costs a site visit.
        </p>

        <label className="mt-3 block text-xs font-medium text-ink-2">
          Network name (SSID)
          <input
            value={ssid}
            onChange={(e) => setSsid(e.target.value)}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            maxLength={32}
            className="mt-1 w-full rounded-lg border border-line px-3 py-2 text-base text-ink"
          />
        </label>

        <label className="mt-3 block text-xs font-medium text-ink-2">
          Password
          <input
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            type={show ? "text" : "password"}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="new-password"
            maxLength={63}
            className="mt-1 w-full rounded-lg border border-line px-3 py-2 text-base text-ink"
          />
        </label>
        <label className="mt-2 flex items-center gap-2 text-xs text-ink-2">
          <input type="checkbox" checked={show} onChange={(e) => setShow(e.target.checked)} />
          Show the password while I type it
        </label>
        {password.length > 0 && password.length < 8 && (
          <p className="mt-1 text-xs text-warn">
            WPA passwords are at least 8 characters. The pack will refuse a shorter one.
          </p>
        )}

        <button
          onClick={send}
          disabled={!ready}
          className="mt-4 w-full rounded-lg bg-brand px-4 py-3 text-base font-medium text-white disabled:opacity-40"
        >
          {busy ? "Sending…" : "Put this pack on that network"}
        </button>

        <p className="mt-3 text-xs text-ink-3">
          The pack keeps the credentials it has until the new ones work. It joins the new network,
          reconnects to the broker, and only then saves them. If either step fails it goes back to
          what worked and tells us — so a typo costs you a retry, not the pack.
        </p>
      </section>

      {outcome && <Result outcome={outcome} />}
    </div>
  );
}

function Result({ outcome }: { outcome: Outcome }) {
  const tone =
    outcome.status === "applied"
      ? "border-brand-light/60 bg-brand-wash text-brand-dark"
      : FINAL.has(outcome.status)
        ? "border-crit/40 bg-crit-bg text-crit"
        : "border-line bg-surface-2 text-ink-2";

  const said: Record<string, string> = {
    pending: "Sent. The pack is trying the new network now — this takes up to a minute or two.",
    sent: "Sent. Waiting for the pack to come back on the new network.",
    verifying: "The pack is on the new network. Confirming it can still reach us.",
    applied: "Done. The pack is on that network and has saved it.",
    rejected: "The pack refused it and went back to the network it was on.",
    rejected_rolled_back: "That network did not work. The pack went back to the old one.",
    timeout: "No answer. The pack has not come back — it may be on neither network.",
    failed: "The dashboard could not send it.",
    cancelled: "Stopped before the pack answered.",
  };

  return (
    <section className={`rounded-xl border p-4 text-sm ${tone}`}>
      <p className="font-medium">{said[outcome.status] ?? outcome.status}</p>
      {outcome.error && <p className="mt-1 text-xs opacity-90">{outcome.error}</p>}
      {outcome.status === "timeout" && (
        <p className="mt-2 text-xs opacity-90">
          Check the network name and password on the router, then try again. If it stays silent, the
          pack needs someone with a USB cable.
        </p>
      )}
    </section>
  );
}
