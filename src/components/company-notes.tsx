import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { PLATFORM_BILLING, RUN_TOKEN } from "@/lib/nexus/company";

export function RunTokenNote() {
  return <p className="text-sm leading-relaxed text-muted">{RUN_TOKEN}</p>;
}

export function PayCard({ poster = false }: { poster?: boolean }) {
  const [copied, setCopied] = useState<"yes" | "no" | null>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(PLATFORM_BILLING.cashtag);
      setCopied("yes");
    } catch {
      setCopied("no");
    }
  }

  return (
    <section>
      <h2 className="text-sm font-medium">Platform billing</h2>
      <p className="mt-2 text-sm">{PLATFORM_BILLING.business}</p>
      <p className="font-mono text-sm">{PLATFORM_BILLING.cashtag}</p>
      <p className="mt-1 text-xs leading-relaxed text-muted">
        This is the platform destination, not this workspace’s business account. {PLATFORM_BILLING.method} is shown for platform access only. NEXUS does not move the money, and it does not confirm that a platform payment arrived. Recording customer revenue does not pay the platform, and platform billing does not authorize a mission.
      </p>
      {poster ? (
        <img
          src={PLATFORM_BILLING.qr}
          alt="Scan to pay the platform on Cash App"
          className="mt-3 w-full max-w-sm rounded-md border border-line bg-white"
        />
      ) : null}
      <div className="mt-3 flex flex-wrap gap-x-4 text-sm">
        <button type="button" className="inline-flex h-11 items-center text-accent" onClick={() => void copy()}>
          {copied === "yes" ? "Cashtag copied" : copied === "no" ? "Copy failed — select the cashtag" : "Copy cashtag"}
        </button>
        <Link to="/payments" className="inline-flex h-11 items-center text-accent">
          Workspace ledger
        </Link>
      </div>
    </section>
  );
}
