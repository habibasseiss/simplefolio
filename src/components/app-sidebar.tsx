"use client"

import * as React from "react"

import { NavMain } from "@/components/nav-main"
import { NavSecondary } from "@/components/nav-secondary"
import { NavUser } from "@/components/nav-user"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarHeader,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
} from "@/components/ui/sidebar"
import {
  FlameIcon,
  ChartNoAxesCombinedIcon,
  FileTextIcon,
  LayoutDashboardIcon,
  LineChartIcon,
  Settings2Icon,
  TrendingUpIcon,
  WalletIcon,
} from "lucide-react"

const data = {
  user: {
    name: "Default User",
    email: "user@simplefolio.app",
    avatar: "",
  },
  navMain: [
    {
      title: "Overview",
      url: "/dashboard",
      icon: <LayoutDashboardIcon />,
    },
    {
      title: "Performance",
      url: "/performance",
      icon: <ChartNoAxesCombinedIcon />,
    },
    {
      title: "Accounts",
      url: "/accounts",
      icon: <WalletIcon />,
    },
    {
      title: "Holdings",
      url: "/holdings",
      icon: <LineChartIcon />,
    },
    {
      title: "Reports",
      url: "/reports",
      icon: <FileTextIcon />,
    },
    {
      title: "FIRE Predictor",
      url: "/fire",
      icon: <FlameIcon />,
    },
  ],
  navSecondary: [
    {
      title: "Settings",
      url: "/settings",
      icon: <Settings2Icon />,
    },
  ],
}

export function AppSidebar({ ...props }: React.ComponentProps<typeof Sidebar>) {
  return (
    <Sidebar collapsible="offcanvas" {...props}>
      <SidebarHeader>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              asChild
              className="data-[slot=sidebar-menu-button]:p-1.5!"
            >
              <a href="/dashboard">
                <TrendingUpIcon className="size-5!" />
                <span className="text-base font-semibold">Simplefolio</span>
              </a>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarHeader>
      <SidebarContent>
        <NavMain items={data.navMain} />
        <NavSecondary items={data.navSecondary} className="mt-auto" />
      </SidebarContent>
      <SidebarFooter>
        <NavUser user={data.user} />
      </SidebarFooter>
    </Sidebar>
  )
}
