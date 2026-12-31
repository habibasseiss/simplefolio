"use client";

import { Input } from "@/components/ui/input";
import { useClickOutside } from "@/hooks/use-click-outside";
import { useCallback, useEffect, useRef, useState } from "react";

interface SymbolResult {
  ticker: string;
  name: string | null;
  exchange: string | null;
}

interface SymbolComboboxProps {
  defaultValue?: string;
  defaultName?: string;
}

/** The query, and what it finds. Only typing starts a search. */
function useSymbolSearch(defaultValue: string) {
  const [query, setQuery] = useState(defaultValue.toUpperCase());
  const [results, setResults] = useState<SymbolResult[]>([]);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Only search after the user has interacted with the input
  const isDirtyRef = useRef(false);

  useEffect(() => {
    if (!isDirtyRef.current) return;
    if (debounceRef.current) clearTimeout(debounceRef.current);

    const search = async () => {
      if (!query || query.length < 1) {
        setResults([]);
        return;
      }
      try {
        const res = await fetch(
          `/api/symbols/search?q=${encodeURIComponent(query)}`,
        );
        setResults(res.ok ? ((await res.json()) as SymbolResult[]) : []);
      } catch {
        // silently ignore search errors
      }
    };
    debounceRef.current = setTimeout(() => void search(), query.length < 1 ? 0 : 300);

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, [query]);

  const type = useCallback((value: string) => {
    isDirtyRef.current = true;
    setQuery(value);
  }, []);
  const close = useCallback(() => setResults([]), []);

  return { query, setQuery, type, results, close };
}

export function SymbolCombobox({
  defaultValue = "",
  defaultName = "",
}: SymbolComboboxProps) {
  const [selectedName, setSelectedName] = useState(defaultName)
  const { query, setQuery, type, results, close } = useSymbolSearch(defaultValue)
  const containerRef = useClickOutside<HTMLDivElement>(close)

  // Derive open state from results — avoids synchronous setState in effects
  const isOpen = results.length > 0

  function selectResult(result: SymbolResult) {
    setQuery(result.ticker);
    setSelectedName(result.name ?? "");
    close();
  }

  return (
    <div ref={containerRef} className="relative">
      <Input
        id="symbol"
        name="symbol"
        value={query}
        onChange={(e) => {
          type(e.target.value.toUpperCase());
          setSelectedName("");
        }}
        placeholder="e.g. VT"
        required
        autoComplete="off"
      />
      <input type="hidden" name="symbolName" value={selectedName} />
      {isOpen && (
        <div className="absolute left-0 right-0 top-full z-50 mt-1 max-h-64 overflow-auto rounded-md border bg-popover text-popover-foreground shadow-md">
          {results.map((r) => (
            <button
              key={r.ticker}
              type="button"
              className="flex w-full items-baseline gap-3 px-3 py-2 text-left hover:bg-muted"
              onMouseDown={(e) => {
                e.preventDefault(); // prevent input blur before selection
                selectResult(r);
              }}
            >
              <span className="w-20 shrink-0 font-mono text-sm font-semibold">
                {r.ticker}
              </span>
              <span className="truncate text-sm text-muted-foreground">
                {r.name}
                {r.exchange ? ` · ${r.exchange}` : ""}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
