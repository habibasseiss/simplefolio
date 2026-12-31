import type { ReactNode } from "react"

import { Button } from "@/components/ui/button"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"

/** An icon button that opens filter controls, with a dot while any applies. */
export function FilterPopover({
  active,
  label,
  icon,
  contentClassName,
  children,
}: {
  active: boolean
  label: string
  icon: ReactNode
  contentClassName: string
  children: ReactNode
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          variant={active ? "secondary" : "outline"}
          size="icon"
          className="relative"
          aria-label={label}
        >
          {icon}
          {active && (
            <span className="absolute -top-1 -right-1 size-2 rounded-full bg-primary" />
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" className={contentClassName}>
        {children}
      </PopoverContent>
    </Popover>
  )
}
