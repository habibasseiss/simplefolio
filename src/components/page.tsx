import { cn } from "@/lib/utils"

interface PageProps {
  children: React.ReactNode
  className?: string
}

export function Page({ children, className }: PageProps) {
  return (
    <div className={cn("flex flex-col gap-4 py-4 px-4 md:gap-6 md:py-6 lg:px-6", className)}>
      {children}
    </div>
  )
}
