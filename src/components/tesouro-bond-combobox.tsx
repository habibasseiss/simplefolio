"use client";

import { TriangleAlertIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input";
import { useClickOutside } from "@/hooks/use-click-outside";

export interface BondResult {
  id: string;
  title: string;
  maturityDate: string;
  baseDate: string;
  puCompra: number;
  taxaCompra: number;
}

interface TesouroStatusNotice {
  status: "current" | "stale" | "unavailable";
  latestDate: string | null;
  reason: string | null;
}

interface TesouroBondComboboxProps {
  /** Pre-selected bond title (human-readable), e.g. "Tesouro Selic 2029" */
  defaultValue?: string;
  /** Callback fired when a bond is selected, so the form can pre-fill the unit price */
  onBondSelect?: (bond: BondResult) => void;
}

const UNAVAILABLE: TesouroStatusNotice = {
  status: "unavailable",
  latestDate: null,
  reason: "Tesouro Direto bond quotes are currently unavailable.",
};

function readStatusFromResponse(res: Response): TesouroStatusNotice {
  if (!res.ok) {
    return UNAVAILABLE;
  }
  const statusHeader = res.headers.get("X-Tesouro-Status");
  const latestDate = res.headers.get("X-Tesouro-Latest-Date");
  const staleReason = res.headers.get("X-Tesouro-Stale-Reason");
  const warningHeader = res.headers.get("X-Tesouro-Warning");
  if (statusHeader === "stale") {
    return {
      status: "stale",
      latestDate,
      reason:
        warningHeader ??
        staleReason ??
        `Tesouro Direto quotes are stale${latestDate ? ` (latest data: ${latestDate})` : ""}.`,
    };
  }
  return { status: "current", latestDate, reason: null };
}

/** The query, the bonds it finds and how fresh their quotes are. */
function useBondSearch(defaultValue: string) {
  const [query, setQuery] = useState(defaultValue);
  const [results, setResults] = useState<BondResult[]>([]);
  const [statusNotice, setStatusNotice] = useState<TesouroStatusNotice | null>(
    null,
  );
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isDirtyRef = useRef(false);

  // Load initial bonds list on mount (empty query = all available bonds)
  useEffect(() => {
    let active = true;
    async function loadInitial() {
      try {
        const res = await fetch("/api/tesouro/bonds?type=compra");
        if (!active) return;
        setStatusNotice(readStatusFromResponse(res));
        if (res.ok) {
          setResults((await res.json()) as BondResult[]);
        } else {
          setResults([]);
        }
      } catch {
        if (!active) return;
        setStatusNotice(UNAVAILABLE);
      }
    }
    void loadInitial();
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!isDirtyRef.current) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);

    let active = true;
    const search = async () => {
      try {
        const url = query
          ? `/api/tesouro/bonds?q=${encodeURIComponent(query)}`
          : "/api/tesouro/bonds";
        const res = await fetch(url);
        if (!active) return;
        setStatusNotice(readStatusFromResponse(res));
        setResults(res.ok ? ((await res.json()) as BondResult[]) : []);
      } catch {
        if (!active) return;
        setResults([]);
        setStatusNotice(UNAVAILABLE);
      }
    };
    debounceRef.current = setTimeout(() => void search(), 300);

    return () => {
      active = false;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query]);

  const type = useCallback((value: string) => {
    isDirtyRef.current = true;
    setQuery(value);
  }, []);
  const close = useCallback(() => setResults([]), []);

  return { query, setQuery, type, results, close, statusNotice };
}

/**
 * Autocomplete combobox for Tesouro Direto bond titles.
 *
 * Calls `GET /api/tesouro/bonds?q=<query>` and lets the user pick a bond.
 * On selection it emits the full bond object (including puCompra) so the
 * parent form can auto-fill the unit price. Surfaces stale or unavailable
 * dataset status explicitly so outdated quotes are never mistaken for fresh data.
 */
export function TesouroBondCombobox({
  defaultValue = "",
  onBondSelect,
}: TesouroBondComboboxProps) {
  const { query, setQuery, type, results, close, statusNotice } =
    useBondSearch(defaultValue);
  const [selectedBond, setSelectedBond] = useState<BondResult | null>(null);
  const containerRef = useClickOutside<HTMLDivElement>(close);

  function selectBond(bond: BondResult) {
    setQuery(bond.title);
    setSelectedBond(bond);
    close();
    onBondSelect?.(bond);
  }

  return (
    <div ref={containerRef} className="relative">
      {/* Hidden field carries the human-readable bond name to the form action */}
      <input
        type="hidden"
        name="bondName"
        value={selectedBond?.title ?? defaultValue}
      />

      <Input
        id="bondName-display"
        value={query}
        onChange={(e) => {
          type(e.target.value);
          setSelectedBond(null);
        }}
        placeholder="e.g. Tesouro Selic 2029"
        autoComplete="off"
      />

      <StatusNotice notice={statusNotice} />

      {results.length > 0 && <BondOptions bonds={results} onSelect={selectBond} />}
    </div>
  );
}

function StatusNotice({ notice }: { notice: TesouroStatusNotice | null }) {
  if (!notice?.reason || notice.status === "current") return null;
  const stale = notice.status === "stale";
  return (
    <p
      role={stale ? "status" : "alert"}
      className={`mt-1.5 flex items-center gap-1.5 text-xs ${
        stale ? "text-amber-600 dark:text-amber-400" : "text-destructive"
      }`}
    >
      <TriangleAlertIcon aria-hidden className="size-3.5 shrink-0" />
      <span>{notice.reason}</span>
    </p>
  );
}

/** e.g. "2029-03-01" → "Mar 2029" */
function formatMaturity(iso: string) {
  const d = new Date(iso + "T12:00:00Z");
  return d.toLocaleDateString("en-US", {
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  });
}

function BondOptions({
  bonds,
  onSelect,
}: {
  bonds: BondResult[];
  onSelect: (bond: BondResult) => void;
}) {
  return (
    <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-72 overflow-auto rounded-md border bg-popover text-popover-foreground shadow-md">
      {bonds.map((bond) => (
        <button
          key={bond.id}
          type="button"
          className="flex w-full flex-col px-3 py-2 text-left hover:bg-muted"
          onMouseDown={(e) => {
            e.preventDefault();
            onSelect(bond);
          }}
        >
          <span className="text-sm font-semibold">{bond.title}</span>
          <span className="flex gap-3 text-xs text-muted-foreground">
            <span>Venc. {formatMaturity(bond.maturityDate)}</span>
            <span>
              PU: R${" "}
              {bond.puCompra.toLocaleString("pt-BR", {
                minimumFractionDigits: 2,
              })}
            </span>
            <span>Taxa: {bond.taxaCompra.toFixed(2)}% a.a.</span>
          </span>
        </button>
      ))}
    </div>
  );
}
